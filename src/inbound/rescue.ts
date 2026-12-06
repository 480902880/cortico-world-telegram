/**
 * 代码级硬兜底：反代 API / 弱模型收到纯 TG 唤醒消息后，若完全忘记调用任何发送/结束工具，
 * 而是直接把回复正文输出到了主 session（控制台记录），则在回合自然结束时自动补发回该 TG 会话。
 *
 * 保守边界（宁可漏补，绝不误发 / 泄密）：
 * - 必须本轮只由单个 Telegram 会话（私聊或群）的唤醒事件触发；多会话混批或混入控制台/桌宠/其他 World 事件 → 不补发。
 * - 广播频道（channel）不自动补发。
 * - 本轮只要调用过任意 TG 发送/回复工具、或调用过 `console_send` / `end_turn` / 其他通道发言工具 → 不补发。
 * - 被中断（`onAbort`）、请求报错或截断（`response-incomplete`）→ 不补发。
 * - 仅捕获公开文本流（`output_text`），绝不碰 `reasoning`；剥离 `<think>` 块并拦截疑似泄漏的 `<tool_call>` / JSON / 系统标签。
 */

import type {
  EventEnvelope,
  EventStoreReader,
  IncompleteTurnContext,
  OutputTap,
  RunPhase,
  StreamEvent,
} from 'cortico/core/types.ts';

/** 只要本轮调过这些 TG 对外工具，说明模型已经自己处理了 Telegram 回复，不再触发兜底。 */
export const TG_REPLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'telegram_send_message',
  'telegram_send_media',
  'telegram_send_album',
  'telegram_send_sticker',
  'telegram_send_gif',
  'telegram_send_reaction',
  'telegram_edit_message',
  'telegram_forward_messages',
  'telegram_notify_owner',
]);

/** 明确属于「其他通道发言」或「主动安静结束」的工具。 */
const OTHER_CHANNEL_EXACT: ReadonlySet<string> = new Set([
  'end_turn',
  'console_send',
  'pet_say',
  'pet_ask',
]);

const OTHER_CHANNEL_SUFFIX_RE = /(?:_(?:send|say|reply|ask|speak|post|broadcast)(?:_[a-z0-9_]+)?|_(?:msg|message))$/i;

/** 判断一个工具名是否属于非 Telegram 通道的对外发言 / 主动结束工具。 */
export function isOtherChannelSpeakTool(name: string): boolean {
  const clean = name.trim();
  if (!clean) return false;
  if (OTHER_CHANNEL_EXACT.has(clean)) return true;
  if (clean.startsWith('telegram_')) return false;
  return OTHER_CHANNEL_SUFFIX_RE.test(clean);
}

/** 缓存上限（字符）：防异常无限流把内存撑爆。 */
const MAX_BUFFER_CHARS = 16_000;
/** 单次自动补发允许的最大字符数（超过多半是异常倾倒日志，宁可不发）。 */
const MAX_RESCUE_CHARS = 8_000;

/** 明显属于工具调用泄漏、协议标记或系统控制行的文本特征。 */
const LEAKED_MARKUP_RE = /<\/?(?:tool_call|function_calls|function_call|invoke|parameter|antml:)\b|<\|(?:tool_call|im_start|im_end|eot_id|end_of_turn)\|>|\bcall:telegram_[a-z0-9_]+\b/i;
const SYSTEM_PREFIX_RE = /^\[(?:system|failed|denied|needs approval|turn ended|sent|已发送|console\||TG\s*(?:私聊|群|频道)|自动代发回\s*TG)/i;
const BARE_CALL_RE = /^(?:telegram_[a-z0-9_]+|console_send|pet_say|pet_ask|end_turn)\s*\([\s\S]*\)\s*;?$/i;

/**
 * 清洗并校验待兜底补发的模型纯文本。
 * 通过则返回可直接发送到 Telegram 的干净文本；疑似思考残留、协议泄漏、空串或超长则返回 null。
 */
export function sanitizeRescueText(raw: string): string | null {
  if (!raw) return null;

  // 1) 剥离成对的 <think>...</think> / <thinking>...</thinking> 思考块
  let cleaned = raw.replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, '');

  // 2) 若还残留未闭合的 <think> / </think>，说明推理标签损坏或截断，宁可不发
  if (/<\/?(?:think|thinking)\b/i.test(cleaned)) return null;

  cleaned = cleaned.trim();
  if (!cleaned) return null;
  if (cleaned.length > MAX_RESCUE_CHARS) return null;

  // 3) 拦截常见反代/弱模型把工具调用当正文吐出来的泄漏文本
  if (LEAKED_MARKUP_RE.test(cleaned)) return null;
  if (SYSTEM_PREFIX_RE.test(cleaned)) return null;
  if (BARE_CALL_RE.test(cleaned)) return null;

  // 4) 拦截整段纯 JSON 对象形式的工具参数（如 {"to":"5064811594","text":"..."} 或 {"name":...}）
  if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
    try {
      const parsed = JSON.parse(cleaned);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const keys = Object.keys(parsed as Record<string, unknown>);
        const looksLikeToolPayload = keys.some((k) =>
          ['to', 'chat', 'chat_id', 'tool', 'name', 'arguments', 'function', 'tool_name', 'parameters'].includes(k),
        );
        if (looksLikeToolPayload) return null;
      }
    } catch {
      // 不是合法 JSON，按普通文本放行
    }
  }

  return cleaned;
}

export interface AutoRescueTarget {
  chatId: number;
  chatKind: 'user' | 'group';
  topicId?: number;
  replyToId?: number;
  /** 触发该目标的 TG 事件最高游标（用于审计与防回溯）。 */
  maxCursor: number;
}

export interface RescueCandidate {
  chatId: number;
  chatKind: 'user' | 'group';
  topicId?: number;
  replyToId?: number;
  text: string;
}

/** 仅允许作为自动补发来源的本 World 事件类型（排除静默归档与普通自发记录）。 */
const WAKE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'telegram.message',
  'telegram.edit',
  'telegram.reaction',
]);

/** 从单条 TG 事件中提取补发目标；非私聊/群聊、或缺少 chat_id 返回 null。 */
function targetFromEvent(e: EventEnvelope): AutoRescueTarget | null {
  if (!WAKE_EVENT_TYPES.has(e.type)) return null;
  if (e.contextDelivery === 'archive-only') return null;
  const meta = e.meta;
  if (!meta || typeof meta !== 'object') return null;
  const chatId = Number(meta.chat_id);
  if (!Number.isFinite(chatId) || chatId === 0) return null;

  const rawKind = meta.chat_kind;
  let chatKind: 'user' | 'group' | 'channel';
  if (rawKind === 'user' || rawKind === 'group' || rawKind === 'channel') {
    chatKind = rawKind;
  } else {
    // 兼容历史事件未带 chat_kind：正数视为私聊，负数视为群（绝不对频道盲发）
    chatKind = chatId > 0 ? 'user' : 'group';
  }
  if (chatKind === 'channel') return null;

  const topicRaw = Number(meta.topic_id);
  const topicId = Number.isFinite(topicRaw) && topicRaw > 0 ? Math.floor(topicRaw) : undefined;
  const msgIdRaw = Number(meta.message_id);
  const replyToId = Number.isFinite(msgIdRaw) && msgIdRaw > 0 ? Math.floor(msgIdRaw) : undefined;
  return {
    chatId,
    chatKind,
    ...(topicId ? { topicId } : {}),
    ...(replyToId ? { replyToId } : {}),
    maxCursor: Number.isFinite(e.cursor) ? e.cursor : 0,
  };
}

/** 从 EventStoreReader 区间中检查是否混入了非本 World 的唤醒型事件（无法校验 store 时按 fail-closed 视为存在污染）。 */
function hasOtherWorldWakeEvent(
  store: Partial<EventStoreReader> | null | undefined,
  worldId: string,
  fromCursor: number,
  toCursor: number,
): boolean {
  if (!store || typeof store.range !== 'function') return true;
  if (toCursor < fromCursor) return false;
  try {
    const events = store.range({ fromCursor, toCursor });
    for (const e of events) {
      if (!e || e.source === worldId) continue;
      // 静默归档（archive-only / deliver:false）不会唤醒模型，不算污染
      if (e.contextDelivery === 'archive-only') continue;
      return true;
    }
  } catch {
    // store 不可读时按保守策略视为未知污染，不盲目补发
    return true;
  }
  return false;
}

function readLatest(store: Partial<EventStoreReader> | null | undefined): number {
  if (!store || typeof store.latestCursor !== 'function') return 0;
  try {
    const n = Number(store.latestCursor());
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * 单 World 实例对应的「漏调工具纯文本自动补发」状态机。
 * 由 `TelegramWorld` 分别在 `onEventsSettled` / `onRunPhase` / `outputTap` / `onTurnEnded` 驱动。
 */
export class AutoRescueTracker {
  /** 已结算到上一个完成回合的游标高水位（绝不吞掉流式生成期间新排队的下轮事件）。 */
  private settledCursor = 0;
  /** 本回合已安全确认归属本轮的最高游标（只由已结算 TG 事件或非 TG 首轮推进，绝不越过未投递队列）。 */
  private turnSettledCursor = 0;
  /** 本回合已扫描过其他 World 污染的最大游标（用于轮间增量复核）。 */
  private turnCheckedHighWater = 0;
  /** 宿主是否调用过 onRunPhase（用于兼容不推 RunPhase 的精简宿主/测试桩）。 */
  private sawRunPhase = false;

  /** 本回合锁定的纯 TG 目标；null 表示本轮无 TG 唤醒目标。 */
  private target: AutoRescueTarget | null = null;
  /** 本轮混入了多个不同 TG 会话/话题，或混入了非 TG 唤醒事件 → 禁止补发。 */
  private blocked = false;
  /** 本轮已调用过 TG 对外工具（通过 outputTap 或 World 自身工具执行双重记账）。 */
  private handledByTg = false;
  /** 本轮已调用过其他通道发言工具或 `end_turn`。 */
  private handledElsewhere = false;

  /** 当前这一轮（single LLM round）的流式观测态。 */
  private roundText = '';
  private sawDeltaThisRound = false;
  private roundHasToolCall = false;
  private roundAborted = false;
  private roundEndedNormally = false;

  constructor(private readonly worldId: string) {}

  /** 启动、交接或停机时同步基线游标并清空一切暂态。 */
  reset(latestCursor = 0): void {
    if (Number.isFinite(latestCursor) && latestCursor > this.settledCursor) {
      this.settledCursor = latestCursor;
    }
    this.clearTurnState();
  }

  /** 启动时把水位对齐到已有事件库尾部，避免历史事件干扰首轮。 */
  syncCursor(latestCursor: number): void {
    if (Number.isFinite(latestCursor) && latestCursor > this.settledCursor) {
      this.settledCursor = latestCursor;
      this.turnSettledCursor = latestCursor;
      this.turnCheckedHighWater = latestCursor;
    }
  }

  /** World 自身执行了任意 TG 对外发送/回复工具时调用，防止双发。 */
  markTgReplied(): void {
    this.handledByTg = true;
  }

  /**
   * 本 World 事件真正写入主 session 时触发。
   * 同步检查：1) 是否全来自同一个 TG `(chatId, topicId)`；2) 同一批里是否混入了其他 World 事件。
   */
  onEventsSettled(
    events: readonly EventEnvelope[],
    outcome: 'delivered' | 'discarded',
    store?: Partial<EventStoreReader> | null,
  ): void {
    const maxEventCursor = events.reduce(
      (max, e) => (Number.isFinite(e.cursor) && e.cursor > max ? e.cursor : max),
      0,
    );
    if (outcome !== 'delivered') {
      // 被操作员清空队列丢弃：只推进到本次被丢弃事件的最高游标，绝不越过可能仍在排队的其他 World 事件
      if (maxEventCursor > this.settledCursor) this.settledCursor = maxEventCursor;
      return;
    }
    if (!events.length) return;

    const latest = readLatest(store);
    const scanUpper = Math.max(latest, maxEventCursor);
    const scanFrom = Math.max(1, this.settledCursor + 1);
    if (hasOtherWorldWakeEvent(store, this.worldId, scanFrom, scanUpper)) {
      this.blocked = true;
    }
    if (scanUpper > this.turnCheckedHighWater) {
      this.turnCheckedHighWater = scanUpper;
    }
    // 仅安全推进到本 World 实际结清的事件游标，绝不把尚未投递的新游标吞进下一轮盲区
    if (maxEventCursor > this.turnSettledCursor) {
      this.turnSettledCursor = maxEventCursor;
    }

    for (const e of events) {
      if (e.contextDelivery === 'archive-only') continue;
      // 收到 telegram.self（echo 模式）或其他非预期事件时不盲目覆盖目标，直接置为保守禁止
      if (!WAKE_EVENT_TYPES.has(e.type)) {
        this.blocked = true;
        continue;
      }
      const next = targetFromEvent(e);
      if (!next) {
        this.blocked = true;
        continue;
      }
      if (!this.target) {
        this.target = next;
      } else if (this.target.chatId !== next.chatId || (this.target.topicId ?? 0) !== (next.topicId ?? 0)) {
        // 同一轮混入了多个不同 TG 会话或话题，绝不替模型猜发给谁
        this.blocked = true;
      } else {
        // 同一会话同一话题的多条消息：更新为最新的 replyToId 与 maxCursor
        this.target = {
          ...this.target,
          ...(next.replyToId ? { replyToId: next.replyToId } : {}),
          maxCursor: Math.max(this.target.maxCursor, next.maxCursor),
        };
      }
    }
  }

  /**
   * 跟踪 Cortico 主循环阶段变化，精准捕捉「轮间新投递的控制台/其他 World 事件」并维护游标高水位。
   */
  onRunPhase(phase: RunPhase, store?: Partial<EventStoreReader> | null): void {
    if (!phase || typeof phase.state !== 'string') return;
    this.sawRunPhase = true;
    if (phase.state === 'handoff') {
      this.reset(readLatest(store));
      return;
    }
    if (phase.state === 'model') {
      this.beginRound();
      const latest = readLatest(store);
      const round = Number(phase.round ?? 1);
      if (this.target && !this.blocked) {
        // 每一轮（含 round=1 与后续轮次）都增量复核是否有其他 World 唤醒事件新落库
        const scanFrom = Math.max(1, this.turnCheckedHighWater + 1);
        if (latest >= scanFrom && hasOtherWorldWakeEvent(store, this.worldId, scanFrom, latest)) {
          this.blocked = true;
        }
        if (latest > this.turnCheckedHighWater) {
          this.turnCheckedHighWater = latest;
        }
      } else if (!this.target && round === 1) {
        // 纯非 TG 回合仅在首轮投递刚完成时推进水位；后续轮次绝不吞掉工具执行期间新排队的下轮事件
        if (latest > this.turnSettledCursor) {
          this.turnSettledCursor = latest;
        }
      }
    }
  }

  private beginRound(): void {
    this.roundText = '';
    this.sawDeltaThisRound = false;
    this.roundHasToolCall = false;
    this.roundAborted = false;
    this.roundEndedNormally = false;
  }

  /** 构造传给 Cortico 主 session 的 OutputTap 接收器。 */
  createTap(): OutputTap {
    return {
      onEvent: (event: StreamEvent) => this.handleStreamEvent(event),
      // 我们只在 onTurnEnded 后才可能补发，流式生成期间未产生外部输出，绝不干扰 preempt 语义
      externalizes: () => false,
      onRoundEnd: () => {
        this.roundEndedNormally = true;
      },
      onAbort: () => {
        this.roundAborted = true;
        this.roundText = '';
        this.sawDeltaThisRound = false;
      },
    };
  }

  private handleStreamEvent(event: StreamEvent): void {
    if (!event || typeof event.type !== 'string') return;

    if (event.type === 'response.created') {
      this.beginRound();
      return;
    }

    // 兼容少数反代不发 response.created：上一轮已正常结束又收到新流事件时自动开启新轮缓存
    if (this.roundEndedNormally) {
      this.beginRound();
    }

    if (event.type === 'response.output_text.delta') {
      if (typeof event.delta === 'string' && event.delta.length > 0 && !this.roundAborted) {
        this.sawDeltaThisRound = true;
        if (this.roundText.length < MAX_BUFFER_CHARS) {
          this.roundText += event.delta.slice(0, MAX_BUFFER_CHARS - this.roundText.length);
        }
      }
      return;
    }

    if (event.type === 'response.output_text.done') {
      // 兼容少数反代不发 delta 只发 done 的流式实现，同时避免与 delta 叠加翻倍
      if (!this.sawDeltaThisRound && typeof event.text === 'string' && !this.roundAborted) {
        this.roundText = event.text.slice(0, MAX_BUFFER_CHARS);
      }
      return;
    }

    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      const item = event.item;
      if (!item || typeof item !== 'object') return;
      if (item.type === 'function_call') {
        this.roundHasToolCall = true;
        const name = typeof item.name === 'string' ? item.name.trim() : '';
        if (TG_REPLY_TOOL_NAMES.has(name)) {
          this.handledByTg = true;
        } else if (isOtherChannelSpeakTool(name)) {
          this.handledElsewhere = true;
        }
        return;
      }
      // 兜底：部分适配器仅在 output_item.done 的 message.content 里给最终文本
      if (
        event.type === 'response.output_item.done'
        && item.type === 'message'
        && !this.sawDeltaThisRound
        && !this.roundText
        && !this.roundAborted
        && Array.isArray(item.content)
      ) {
        const joined = item.content
          .filter((part) => part?.type === 'output_text' && typeof part.text === 'string')
          .map((part) => part.text as string)
          .join('');
        if (joined) this.roundText = joined.slice(0, MAX_BUFFER_CHARS);
      }
      return;
    }

    if (event.type === 'response.failed' || event.type === 'error') {
      this.roundAborted = true;
      this.roundText = '';
    }
  }

  /**
   * 回合结束：综合判定是否需要自动补发；无论是否命中，均清空本回合暂态并推进已结算游标。
   */
  onTurnEnded(context?: IncompleteTurnContext, store?: Partial<EventStoreReader> | null): RescueCandidate | null {
    const candidate = this.evaluateCandidate(context);
    if (this.turnSettledCursor > this.settledCursor) {
      this.settledCursor = this.turnSettledCursor;
    } else if (!this.sawRunPhase && !this.target) {
      // 兼容不推 onRunPhase 的精简宿主：无 TG 目标的回合结束时推进游标，避免上轮其他事件串进下一轮
      const latest = readLatest(store);
      if (latest > this.settledCursor) this.settledCursor = latest;
    }
    this.clearTurnState();
    return candidate;
  }

  private evaluateCandidate(context?: IncompleteTurnContext): RescueCandidate | null {
    if (context?.kind === 'response-incomplete') return null;
    if (!this.target || this.blocked) return null;
    if (this.handledByTg || this.handledElsewhere) return null;
    if (this.roundAborted || this.roundHasToolCall || !this.roundEndedNormally) return null;

    const text = sanitizeRescueText(this.roundText);
    if (!text) return null;

    return {
      chatId: this.target.chatId,
      chatKind: this.target.chatKind,
      ...(this.target.topicId ? { topicId: this.target.topicId } : {}),
      ...(this.target.replyToId ? { replyToId: this.target.replyToId } : {}),
      text,
    };
  }

  private clearTurnState(): void {
    this.turnSettledCursor = this.settledCursor;
    this.turnCheckedHighWater = this.settledCursor;
    this.target = null;
    this.blocked = false;
    this.handledByTg = false;
    this.handledElsewhere = false;
    this.roundText = '';
    this.sawDeltaThisRound = false;
    this.roundHasToolCall = false;
    this.roundAborted = false;
    this.roundEndedNormally = false;
  }
}

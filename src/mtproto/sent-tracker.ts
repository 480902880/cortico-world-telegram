/**
 * 自身消息识别（PLAN §13.4）。
 *
 * 问题：`messages.sendMessage` 的 `updateNewMessage` 可能**先于** RPC 返回到达。
 * 若只在「发送成功后」记 id，那一刻集合还是空的，自己发的消息会被误判成
 * 「你在 Desktop/手机上发的」。
 *
 * 现实约束（探针实测，docs/LIB-COMPAT.md）：现代 layer 的 `message` **没有 `random_id`**，
 * 所以不能从消息对象反查。唯一可靠通道是独立的 `updateMessageID{ id, random_id }`。
 *
 * 三层判定，按可靠性排序：
 *   1. 预登记：发送前把 randomId 放进 pending；收到 updateMessageID 即把 id 标为「本客户端所发」。
 *   2. 隔离队列：`out` 消息先压 2 秒，等 updateMessageID 认领；等到 = 我方，等不到 = 别人的。
 *   3. 时间窗：2 秒后仍无认领，若该会话近 60 秒内有本客户端的发送记录，判为我方（只记录，不回环）。
 *
 * 纯逻辑、无 IO、无时钟依赖（now 由调用方传入），可完整离线单测。
 */

/** 一条消息的判定输入。只放判定需要的字段，避免把领域类型拖进来。 */
export interface ClassifyInput {
  chatId: number;
  messageId: number;
  /** Telegram 的 `message.out`。 */
  out: boolean;
}

export type OwnVerdict =
  /** 本客户端发出 */
  | 'ours'
  /** 账号自己发出，但来自 Desktop/手机 */
  | 'self'
  /** 别人发出 */
  | 'incoming'
  /** out 消息但还没等到 updateMessageID，先压着别下结论 */
  | 'hold';

export interface Verdict {
  verdict: OwnVerdict;
  /** hold 时给出一个 token，认领/超时后用 `resolve()` 取最终结果。 */
  token?: number;
}

interface PendingSend {
  chatId: number;
  at: number;
  prevLastSendAt?: number;
}

interface Held {
  token: number;
  input: ClassifyInput;
  at: number;
}

const HOLD_MS = 2000;
const WINDOW_MS = 60_000;
const PENDING_TTL_MS = 120_000;
const MAX_SENT_IDS = 5000;

export class SentTracker {
  private readonly pending = new Map<string, PendingSend>();
  /** `${chatId}:${messageId}`（未知会话时 `*:${messageId}`），按插入顺序有上限，防内存泄漏与跨群撞号。 */
  private readonly sentIds = new Set<string>();
  /** chatId → 最近一次本客户端在该会话发送的毫秒时间。 */
  private readonly lastSendAt = new Map<number, number>();
  private readonly held = new Map<number, Held>();
  private nextToken = 1;

  constructor(
    private readonly holdMs = HOLD_MS,
    private readonly windowMs = WINDOW_MS,
  ) {}

  /** 发送前调用（**必须在 invoke 之前**）。 */
  registerSend(randomId: bigint, chatId: number, now = Date.now()): void {
    const prevLastSendAt = this.lastSendAt.get(chatId);
    this.pending.set(randomId.toString(), { chatId, at: now, ...(prevLastSendAt !== undefined ? { prevLastSendAt } : {}) });
    this.lastSendAt.set(chatId, now);
  }

  /** 发送 RPC 失败时回滚预登记，恢复之前的 lastSendAt（不误抹掉更早成功的发送时间戳）。 */
  cancelSend(randomId: bigint): void {
    const key = randomId.toString();
    const job = this.pending.get(key);
    if (!job) return;
    this.pending.delete(key);
    if (this.lastSendAt.get(job.chatId) === job.at) {
      if (job.prevLastSendAt !== undefined) this.lastSendAt.set(job.chatId, job.prevLastSendAt);
      else this.lastSendAt.delete(job.chatId);
    }
  }

  /**
   * 已知 (randomId, chatId, messageId) 完成一次发送：清理 pending 并只按精确 `${chatId}:${messageId}` 记账，
   * 绝不写入跨群通配 `*:${messageId}`（避免 updateMessageID 先到达删掉 pending 后二次调用污染 sentIds）。
   */
  completeSend(randomId: bigint, chatId: number, messageId: number, now = Date.now()): number | null {
    this.pending.delete(randomId.toString());
    if (messageId <= 0) return null;
    this.recordSentId(chatId, messageId, now);
    for (const [token, h] of this.held) {
      if (h.input.messageId === messageId && h.input.chatId === chatId) {
        this.held.delete(token);
        this.tokens.set(token, 'ours');
        return messageId;
      }
    }
    return null;
  }

  /** 已知发送成功拿到 (chatId, messageId) 时补记，覆盖不走 updateMessageID 的发送路径（如相册）。 */
  recordSentId(chatId: number, messageId: number, now = Date.now()): void {
    if (messageId <= 0) return;
    this.addSentKey(`${chatId}:${messageId}`);
    this.lastSendAt.set(chatId, Math.max(this.lastSendAt.get(chatId) ?? 0, now));
  }

  private addSentKey(key: string): void {
    this.sentIds.add(key);
    while (this.sentIds.size > MAX_SENT_IDS) {
      const oldest = this.sentIds.values().next().value;
      if (oldest === undefined) break;
      this.sentIds.delete(oldest);
    }
  }

  /**
   * `updateMessageID` 到达：把 messageId 记为本客户端所发，并尝试认领隔离队列里的同 id 消息。
   * 返回被认领的消息 id（没有则 null）。
   */
  onMessageId(randomId: bigint, messageId: number): number | null {
    const key = randomId.toString();
    const job = this.pending.get(key);
    this.pending.delete(key);
    if (job) {
      this.lastSendAt.set(job.chatId, Math.max(this.lastSendAt.get(job.chatId) ?? 0, Date.now()));
      this.addSentKey(`${job.chatId}:${messageId}`);
    } else {
      this.addSentKey(`*:${messageId}`);
    }
    for (const [token, h] of this.held) {
      if (h.input.messageId === messageId && (!job || h.input.chatId === job.chatId)) {
        this.held.delete(token);
        this.tokens.set(token, 'ours');
        return messageId;
      }
    }
    return null;
  }

  /** hold 的最终结果，按 token 取。 */
  private readonly tokens = new Map<number, OwnVerdict>();

  /** 判定一条消息。 */
  classify(input: ClassifyInput, now = Date.now()): Verdict {
    this.sweep(now);
    // 非 out 消息永远是别人发来的（绝不能因跨群 messageId 撞号误判为我方）
    if (!input.out) return { verdict: 'incoming' };
    if (this.sentIds.has(`${input.chatId}:${input.messageId}`) || this.sentIds.has(`*:${input.messageId}`)) {
      return { verdict: 'ours' };
    }

    // out 消息：先看这个会话里有没有我方正在等认领的发送
    if (this.hasPendingFor(input.chatId)) {
      const token = this.nextToken++;
      this.held.set(token, { token, input, at: now });
      this.tokens.set(token, 'hold');
      return { verdict: 'hold', token };
    }

    const last = this.lastSendAt.get(input.chatId) ?? 0;
    if (now - last <= this.windowMs) return { verdict: 'ours' };
    return { verdict: 'self' };
  }

  /** 取 hold 的最终判定（超时后按时间窗结算）。 */
  /** 取 hold 的最终判定（超时后按时间窗结算）。 */
  resolve(token: number, now = Date.now()): Exclude<OwnVerdict, 'hold'> {
    const settled = this.tokens.get(token);
    if (settled === 'ours') {
      this.tokens.delete(token);
      return 'ours';
    }
    const h = this.held.get(token);
    if (!h) {
      this.tokens.delete(token);
      return 'self';
    }
    this.held.delete(token);
    this.tokens.delete(token);
    const last = this.lastSendAt.get(h.input.chatId) ?? 0;
    return now - last <= this.windowMs ? 'ours' : 'self';
  }

  /** 清理过期的隔离项与预登记（不改变最终判定，只防泄漏）。 */
  sweep(now = Date.now()): void {
    for (const [k, v] of this.pending) {
      if (now - v.at > PENDING_TTL_MS) this.pending.delete(k);
    }
    for (const [token, h] of this.held) {
      if (now - h.at > this.holdMs) {
        this.held.delete(token);
        const last = this.lastSendAt.get(h.input.chatId) ?? 0;
        this.tokens.set(token, now - last <= this.windowMs ? 'ours' : 'self');
      }
    }
    // 只保留最近 30 分钟的发送时间戳，避免无限增长
    for (const [chatId, at] of this.lastSendAt) {
      if (now - at > 30 * 60_000) this.lastSendAt.delete(chatId);
    }
  }

  /** 诊断用：面板/日志里看隔离队列与预登记的积压。 */
  stats(): { pending: number; held: number; sentIds: number } {
    return { pending: this.pending.size, held: this.held.size, sentIds: this.sentIds.size };
  }

  private hasPendingFor(chatId: number): boolean {
    for (const p of this.pending.values()) if (p.chatId === chatId) return true;
    return false;
  }

  reset(): void {
    this.pending.clear();
    this.sentIds.clear();
    this.lastSendAt.clear();
    this.held.clear();
    this.tokens.clear();
  }
}

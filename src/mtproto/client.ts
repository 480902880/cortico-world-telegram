/**
 * `MtprotoPort` 的实现（P0 子集）。
 *
 * 唯一允许 `new Api.X(...)` 的地方之一（另一个是后续的 impl/ 分片）。
 * 业务层只看到 `port.ts` 的领域类型。
 *
 * P0 实现：连接监督、登录 RPC、`me`、更新桥（消息 + updateMessageID）、`history`、`sendText`。
 * 其余方法按阶段抛 `UnsupportedError`，绝不返回假成功。
 */

import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { tmpdir } from 'node:os';

import { isViewableImage, sniffImageMime } from '../media/image.ts';
import { PEER_FLOOD_PAUSE_MS, classifyFatal, extractRpcErrorText, peerFloodAllows } from './errors.ts';
import { ensureVoiceOgg } from '../media/voice.ts';
import { FLOOD_RETRY_MAX_SECONDS, RateLimiter, floodWaitSeconds } from './ratelimit.ts';
import { parseReactionUpdate } from './reactions.ts';
import { reactionSummary } from './message-reactions.ts';
import { Api, NewMessageEvent, StringSession, TelegramClient, forumTopics, networkExports, utilsApi } from './lib.ts';
import { buildAutoProxyTransport, clearSystemProxyCache } from './proxy.ts';
import { SentTracker } from './sent-tracker.ts';
import { TELEGRAM_MAX_TEXT, parseMentionLinks, prepareTelegramChunks, type MentionSpan } from './text.ts';
import type { Credentials } from './credentials.ts';
import {
  UnsupportedError,
  type AccountInfo,
  type ChatActionKind,
  type ChatInfo,
  type ChatKind,
  type ChatRef,
  type PeerCandidate,
  type ConnectionState,
  type DialogEntry,
  type DownloadResult,
  type HistoryOptions,
  type FolderInfo,
  type MediaInfo,
  type MemberInfo,
  type Msg,
  type MtprotoPort,
  type GifResult,
  type ReactionEntry,
  type SendFileOptions,
  type SendTextOptions,
  type SentRef,
  type StickerSetInfo,
  type StickerSetRef,
  type StickerInfo,
  type SyncQuality,
  type TopicInfo,
  type UpdateHandlers,
  type UserInfo,
} from './port.ts';

export interface ClientLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
}

const NOOP_LOG: ClientLogger = { info() {}, warn() {}, error() {}, debug() {} };

export interface MtprotoClientOptions {
  credentials: Credentials;
  /** 已保存的 StringSession 串；null = 新登录。 */
  session: string | null;
  transport?: { useWSS?: boolean; proxy?: string };
  appVersion?: string;
  /** 语音条转码用的 ffmpeg（默认走 PATH）。 */
  ffmpegPath?: string;
  /** 下载与转码产物的落地目录。 */
  mediaDir?: string;
  log?: ClientLogger;
  /** 发送限流：每会话最短间隔 + 每分钟全局上限。 */
  rateLimit?: { perChatMs?: number; globalPerMinute?: number };
  /** 断线后重新连上时回调（World 用它做消息级补课）。 */
  onReconnect?: () => void;
  /** 会话被其他设备终止时回调（World 据此停机提示重登）。 */
  onRevoked?: (detail: string) => void;
}

/** 63 位密码学随机正整数 long，作为 MTProto random_id。 */
function randomLong(): bigint {
  return randomBytes(8).readBigInt64LE(0) & 0x7fffffffffffffffn;
}

const MAX_TEXT_CHUNKS = 15;
const TELEGRAM_MAX_CAPTION = 1024;
const MAX_THUMB_BYTES = 2 * 1024 * 1024;

/** 临时目录（没配 mediaDir 时的下载落点）。 */
function temporaryDir(): string {
  return tmpdir();
}

function nowMs(): number {
  return Date.now();
}

export class MtprotoClient implements MtprotoPort {
  private client: any = null;
  private conn: ConnectionState = { status: 'offline', since: nowMs() };
  private handlers: UpdateHandlers | null = null;
  private readonly tracker = new SentTracker();
  private readonly limiter: RateLimiter;
  private everOnline = false;
  private readonly log: ClientLogger;
  private readonly lifecycleDisposers: Array<() => void> = [];
  private readonly updateDisposers: Array<() => void> = [];
  private teardownPromise: Promise<void> | null = null;
  private readonly holdTimers = new Set<ReturnType<typeof setTimeout>>();
  /** randomId → 等待 messageId 的 resolver（发送返回值里没带 id 时用）。 */
  private readonly idWaiters = new Map<string, (id: number) => void>();
  /** 已知会话类型缓存（用于区分 PeerChannel 是超级群还是广播频道）。 */
  private readonly chatKindCache = new Map<number, ChatKind>();
  /** 已知用户/发送者显示名缓存（补全入站消息、引用与表情反应的 senderName/userName）。 */
  private readonly userNameCache = new Map<number, string>();
  /** 非频道会话的 messageId → ChatRef 索引（供无 peer 字段的 UpdateDeleteMessages 反查会话）。 */
  private readonly msgChatMap = new Map<number, ChatRef>();
  /** 当前使用的 StringSession（登出/失效重登时会置空，避免复用到启动时的旧 session）。 */
  private sessionString: string | null;
  private revoked = false;
  /** 自己的账号 id / 用户名（登录后填，判定 @ 用）。 */
  private selfId = 0;
  private selfUsername?: string;

  constructor(private readonly opts: MtprotoClientOptions) {
    this.log = opts.log ?? NOOP_LOG;
    this.limiter = new RateLimiter(opts.rateLimit ?? {});
    this.sessionString = opts.session;
  }

  private rememberChatKind(id: number, kind: ChatKind): void {
    if (!Number.isFinite(id) || id === 0) return;
    this.chatKindCache.set(id, kind);
    while (this.chatKindCache.size > 2000) {
      const oldest = this.chatKindCache.keys().next().value;
      if (oldest === undefined) break;
      this.chatKindCache.delete(oldest);
    }
  }

  /** 查询已知会话类型缓存（用于避免把 -100… 超级群误判成频道）。 */
  knownChatKind(chatId: number): ChatKind | undefined {
    return this.chatKindCache.get(chatId);
  }

  private rememberUserName(id: number | undefined, name: string | undefined): void {
    if (!id || !Number.isFinite(id)) return;
    const clean = (name ?? '').trim();
    if (!clean) return;
    this.userNameCache.set(id, clean);
    while (this.userNameCache.size > 2000) {
      const oldest = this.userNameCache.keys().next().value;
      if (oldest === undefined) break;
      this.userNameCache.delete(oldest);
    }
  }

  private rememberEntityName(entity: any): string | undefined {
    if (!entity || typeof entity !== 'object') return undefined;
    const name = entityDisplayName(entity);
    if (!name) return undefined;
    const rawId = Number(entity.id ?? 0);
    if (Number.isFinite(rawId) && rawId > 0) {
      // User / Chat / Channel 的裸 ID 属于不同命名空间，按各自归一化 ID 存放，避免群/频道名覆盖同号用户
      if (entity.className === 'Channel') this.rememberUserName(markChannelId(rawId), name);
      else if (entity.className === 'Chat') this.rememberUserName(-rawId, name);
      else this.rememberUserName(rawId, name);
    }
    return name;
  }

  private rememberMsgChat(messageId: number, chat: ChatRef): void {
    if (!Number.isFinite(messageId) || messageId <= 0) return;
    // 频道/超级群的删除更新自带 channelId；私聊和基础群没有 peer 字段，且它们的 messageId 在账号内全局唯一
    if (isChannelId(chat.id)) return;
    this.msgChatMap.set(messageId, { id: chat.id, kind: chat.kind });
    while (this.msgChatMap.size > 3000) {
      const oldest = this.msgChatMap.keys().next().value;
      if (oldest === undefined) break;
      this.msgChatMap.delete(oldest);
    }
  }

  private enrichMsg(raw: any, base: Msg, senderEntity?: any, chatEntity?: any): Msg {
    const chatKind = this.resolveChatKind(raw, base.chatId, base.chatKind, chatEntity);
    let senderName = base.senderName
      ?? this.rememberEntityName(senderEntity)
      ?? this.rememberEntityName(raw?.sender)
      ?? this.rememberEntityName(raw?._sender);
    if (!senderName && chatKind === 'user' && !base.out && chatEntity) {
      senderName = this.rememberEntityName(chatEntity);
    }
    if (!senderName && base.senderId !== undefined) {
      senderName = this.userNameCache.get(base.senderId);
    }
    if (!senderName && chatKind === 'user' && !base.out) {
      senderName = this.userNameCache.get(base.chatId);
    }
    if (senderName && base.senderId !== undefined) {
      this.rememberUserName(base.senderId, senderName);
    }
    this.rememberMsgChat(base.id, { id: base.chatId, kind: chatKind });
    // 统一在 enrichMsg 计算 mentionsMe，确保实时消息、编辑消息与断线补课 history() 行为一致
    const mentionsMe = base.mentionsMe !== undefined
      ? base.mentionsMe
      : (chatKind !== 'user' && this.selfId > 0 ? mentionsUser(raw, this.selfId, this.selfUsername) : undefined);
    if (chatKind === base.chatKind && senderName === base.senderName && mentionsMe === base.mentionsMe) return base;
    return {
      ...base,
      chatKind,
      ...(senderName ? { senderName } : {}),
      ...(mentionsMe !== undefined ? { mentionsMe } : {}),
    };
  }

  /** 结合 chatKindCache 与实体属性修正 PeerChannel（区分超级群与广播频道）。 */
  private resolveChatKind(raw: any, peerId: number, fallback: ChatKind, entity?: any): ChatKind {
    const chat = entity ?? raw?.chat;
    if (chat?.className === 'Channel') {
      const kind: ChatKind = chat.megagroup === true ? 'group' : 'channel';
      this.rememberChatKind(peerId, kind);
      return kind;
    }
    const cached = this.chatKindCache.get(peerId);
    if (cached) return cached;
    if (fallback === 'channel' && raw && typeof raw === 'object') {
      if (raw.post === true) return 'channel';
      // 超级群普通消息不带 post=true 且有发言人（fromId / senderId）
      if (raw.fromId || raw.senderId !== undefined) return 'group';
    }
    return fallback;
  }

  // ── 连接 ──────────────────────────────────────────────

  state(): ConnectionState {
    return { ...this.conn };
  }

  private setState(status: ConnectionState['status'], detail?: string): void {
    if (this.conn.status === status && this.conn.detail === detail) return;
    this.conn = { status, since: nowMs(), ...(detail ? { detail } : {}) };
    this.log.info('连接状态变化', { status, detail });
  }

  private ensureClient(): any {
    if (this.client) return this.client;
    const { credentials, transport } = this.opts;
    const autoTransport = buildAutoProxyTransport(networkExports(), {
      explicitProxy: transport?.proxy,
      log: this.log,
    });
    const client = new TelegramClient(
      new StringSession(this.sessionString ?? ''),
      credentials.apiId,
      credentials.apiHash,
      {
        connectionRetries: 5,
        autoReconnect: true,
        // 统一由 client.guard() 按 FLOOD_RETRY_MAX_SECONDS 控制等待策略，避免 teleproto 与 guard 双重睡眠
        floodSleepThreshold: 0,
        useWSS: transport?.useWSS ?? true,
        deviceModel: 'Coopanion Telegram World',
        systemVersion: process.platform === 'win32' ? 'Windows' : process.platform,
        appVersion: this.opts.appVersion ?? '0.2.0',
        langCode: 'zh',
        systemLangCode: 'zh-CN',
        transport: autoTransport,
      },
    );
    this.client = client;
    this.bindClientLifecycle(client);
    // 登出/失效后原地重新登录时，自动把上层注册过的更新处理器重新挂到新 client 上
    if (this.handlers) {
      this.bindUpdateHandlers(client);
    }
    return this.client;
  }

  private bindClientLifecycle(client: any): void {
    const sub = (method: string, fn: () => void): void => {
      if (typeof client[method] !== 'function') return;
      try {
        const unsub = client[method](fn);
        if (typeof unsub === 'function') this.lifecycleDisposers.push(unsub);
      } catch {
        // 忽略：旧版/mock client 可能不支持生命周期钩子
      }
    };
    sub('onDisconnect', () => {
      if (this.client !== client || this.revoked) return;
      if (this.conn.status === 'online') this.setState('reconnecting');
    });
    sub('onReconnecting', () => {
      if (this.client !== client || this.revoked) return;
      this.setState('reconnecting');
    });
    sub('onReconnect', () => {
      if (this.client !== client || this.revoked) return;
      this.setState('online');
      this.everOnline = true;
      try {
        this.opts.onReconnect?.();
      } catch (error) {
        this.log.warn('onReconnect 回调失败', { reason: error instanceof Error ? error.message : String(error) });
      }
    });
    // 后台更新循环（闲置无 RPC 时）遇到会话吊销也立刻感知
    if (typeof client.updates?.catch === 'function') {
      try {
        client.updates.catch((err: unknown) => {
          if (this.client !== client || this.revoked) return;
          if (this.isRevokedError(err)) {
            this.markRevoked(extractRpcErrorText(err));
          }
        });
      } catch {
        // 忽略
      }
    }
  }

  private async teardownClient(keepHandlers: boolean): Promise<void> {
    for (const dispose of this.lifecycleDisposers.splice(0)) {
      try {
        dispose();
      } catch {
        // 忽略
      }
    }
    for (const dispose of this.updateDisposers.splice(0)) {
      try {
        dispose();
      } catch {
        // 忽略：句柄可能已随连接释放
      }
    }
    for (const timer of this.holdTimers) clearTimeout(timer);
    this.holdTimers.clear();
    for (const resolve of this.idWaiters.values()) {
      try {
        resolve(0);
      } catch {
        // 忽略
      }
    }
    this.idWaiters.clear();
    if (!keepHandlers) this.handlers = null;

    // 必须在 await destroy() 之前同步清空旧会话缓存，避免重登并发时旧 teardown 反手抹掉新连接状态
    this.dialogsCache = undefined;
    this.gifCache.clear();
    this.userNameCache.clear();
    this.msgChatMap.clear();
    this.chatKindCache.clear();
    this.selfId = 0;
    this.selfUsername = undefined;
    this.everOnline = false;

    const current = this.client;
    this.client = null;
    if (current) {
      const destroying = (async () => {
        try {
          if (typeof current.destroy === 'function') await current.destroy();
          else await current.disconnect?.();
        } catch {
          // 断开失败不影响本地状态
        }
      })();
      this.teardownPromise = destroying;
      try {
        await destroying;
      } finally {
        if (this.teardownPromise === destroying) this.teardownPromise = null;
      }
    }
  }

  /** 重新登录前清空失效/旧 session 状态，允许原地重登而无需重启整个 World。 */
  async prepareLogin(): Promise<void> {
    if (this.teardownPromise) await this.teardownPromise;
    this.revoked = false;
    this.sessionString = null;
    this.tracker.reset();
    await this.teardownClient(true);
    this.setState('offline');
  }

  async connect(): Promise<void> {
    if (this.teardownPromise) await this.teardownPromise;
    if (this.revoked) throw new Error('会话已被其他设备终止，请重新登录');
    // 每次主动建连前清掉系统代理短缓存，确保刚开关系统代理就能立刻生效
    clearSystemProxyCache();
    const client = this.ensureClient();
    const wasOnline = this.conn.status === 'online';
    this.setState('connecting');
    try {
      await client.connect();
      this.setState('online');
      // 之前连上过、这次是重新连上 → 通知 World 做消息级补课
      if (this.everOnline && !wasOnline) {
        try {
          this.opts.onReconnect?.();
        } catch (error) {
          this.log.warn('onReconnect 回调失败', { reason: error instanceof Error ? error.message : String(error) });
        }
      }
      this.everOnline = true;
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      // 连不上 DC 时给一句能照做的话：已自动探测系统代理，多半是代理软件没开或端口不可用
      const friendly = /timed out|ETIMEDOUT|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ECONNRESET|TLS|HTTP proxy|SOCKS/i.test(raw)
        ? `连不上 Telegram 服务器（${raw.slice(0, 120)}）。插件会自动读取系统代理与环境变量，请确认代理软件已运行并开启「系统代理」（或 TUN 模式）后重试。`
        : raw;
      this.setState('error', friendly);
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    await this.teardownClient(false);
    this.setState('offline');
  }

  syncQuality(): SyncQuality {
    // 增量恢复（updates.getDifference）由库内部的 UpdateManager 负责，我们不抢 pts（PLAN §13.3）。
    // 库没有稳定的公开状态可读，这里如实报告「未知」，面板显示为「库内部处理」。
    return { authoritative: false };
  }

  /** 把「会话失效」类错误统一转成停机 + 回调，避免上层无限重试。 */
  private isRevokedError(error: unknown): boolean {
    const info = classifyFatal(error);
    return info !== null && info.stop === true;
  }

  private markRevoked(detail: string): void {
    if (this.revoked) return;
    this.revoked = true;
    this.sessionString = null;
    const info = classifyFatal(detail);
    this.setState(info?.kind === 'banned' ? 'banned' : 'revoked', info?.human ?? detail);
    this.tracker.reset();
    // 立即销毁底层 client，停止后台自动重连风暴；保留 handlers 以便用户原地重新登录
    void this.teardownClient(true);
    this.opts.onRevoked?.(info?.human ?? detail);
  }

  /**
   * RPC 统一出口：会话失效 → 停机；`FLOOD_WAIT_X` → 短限流等一次再重试。
   *
   * 重试是安全的：发送用的是同一个 random_id（Telegram 按 random_id 去重），
   * 其他操作本身幂等。超过 60 秒的限流**不硬等**，直接如实报错。
   */
  /** PEER_FLOOD 罚站到期时间（毫秒）；0 = 没被罚。 */
  private peerFloodUntil = 0;

  /** 被 PEER_FLOOD 罚站到什么时候（面板/工具用来解释为什么发不出去）。 */
  peerFloodedUntil(): number {
    return this.peerFloodUntil > Date.now() ? this.peerFloodUntil : 0;
  }

  private handleRpcError(error: unknown): never | void {
    const message = extractRpcErrorText(error);
    if (this.isRevokedError(error)) {
      this.markRevoked(message);
      throw error;
    }
    const flood = classifyFatal(error);
    if (flood?.kind === 'peer-flood') {
      this.peerFloodUntil = Date.now() + PEER_FLOOD_PAUSE_MS;
      this.log.warn('遇到 PEER_FLOOD，暂停主动联系陌生人 24 小时', { until: this.peerFloodUntil });
      throw new Error(`[limited] ${flood.human}`);
    }
  }

  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      this.handleRpcError(error);
      const wait = floodWaitSeconds(error);
      if (wait === null) throw error;
      if (wait > FLOOD_RETRY_MAX_SECONDS) {
        throw new Error(`被 Telegram 限流 ${wait} 秒（超过 ${FLOOD_RETRY_MAX_SECONDS} 秒不自动等待），请稍后再试`);
      }
      this.log.warn('遇到 FloodWait，等一次再重试', { seconds: wait });
      await new Promise((resolve) => setTimeout(resolve, (wait + 1) * 1000));
      try {
        return await fn();
      } catch (retryError) {
        this.handleRpcError(retryError);
        throw retryError;
      }
    }
  }

  // ── 账号 / 登录 ───────────────────────────────────────

  async me(): Promise<AccountInfo> {
    const client = this.ensureClient();
    const user = await this.guard(() => client.getMe());
    const info = toAccount(user);
    // 记住自己是谁：群里判断 @ 及展示名称用
    if (info.id > 0) this.selfId = info.id;
    if (info.username) this.selfUsername = info.username;
    this.rememberUserName(
      info.id,
      [info.firstName, info.lastName].filter(Boolean).join(' ').trim() || info.username,
    );
    return info;
  }

  async sendCode(phone: string): Promise<{ codeHash: string; viaApp: boolean }> {
    const client = this.ensureClient();
    if (!this.conn || this.conn.status !== 'online') await this.connect();
    const sent = await this.guard<{ phoneCodeHash: string; isCodeViaApp?: boolean }>(() =>
      client.sendCode({ apiId: this.opts.credentials.apiId, apiHash: this.opts.credentials.apiHash }, phone),
    );
    const { phoneCodeHash, isCodeViaApp } = sent;
    return { codeHash: String(phoneCodeHash), viaApp: !!isCodeViaApp };
  }

  async signIn(phone: string, codeHash: string, code: string): Promise<'ok' | 'password-needed'> {
    const client = this.ensureClient();
    try {
      await this.guard(() =>
        client.invoke(new Api.auth.SignIn({ phoneNumber: phone, phoneCodeHash: codeHash, phoneCode: code })),
      );
      this.setState('online');
      return 'ok';
    } catch (error) {
      const m = extractRpcErrorText(error).toUpperCase();
      if (m.includes('SESSION_PASSWORD_NEEDED')) return 'password-needed';
      throw error;
    }
  }

  async checkPassword(password: string): Promise<void> {
    const client = this.ensureClient();
    // teleproto 的 signInWithPassword(apiCredentials, authParams) 必须传两个参数
    await this.guard(() =>
      client.signInWithPassword(
        { apiId: this.opts.credentials.apiId, apiHash: this.opts.credentials.apiHash },
        {
          password: async () => password,
          onError: (e: Error) => {
            throw e;
          },
        },
      ),
    );
    this.setState('online');
  }

  saveSession(): string {
    const session = this.client?.session;
    const saved = typeof session?.save === 'function' ? String(session.save()) : '';
    if (saved) this.sessionString = saved;
    return saved;
  }

  /**
   * 只注销本连接这一条授权。
   * **绝不** `auth.resetAuthorizations` / `account.resetAuthorization`——那会踢掉 Desktop 和手机。
   */
  async logOut(): Promise<void> {
    if (this.client) {
      try {
        await this.client.invoke(new Api.auth.LogOut());
      } catch (error) {
        this.log.warn('auth.logOut 未成功', { reason: error instanceof Error ? error.message : String(error) });
      }
    }
    this.revoked = false;
    this.sessionString = null;
    this.tracker.reset();
    // 保留已注册的 handlers，允许用户不重启直接原地重新登录
    await this.teardownClient(true);
    this.setState('offline');
  }

  // ── 更新桥 ────────────────────────────────────────────

  private bindUpdateHandlers(client: any): void {
    // 清理旧的更新处理器（不动 lifecycleDisposers），防止重复注册导致消息双倍投递
    for (const dispose of this.updateDisposers.splice(0)) {
      try {
        dispose();
      } catch {
        // 忽略
      }
    }
    const onMessage = (event: any): void => this.handleIncoming(event);
    client.addEventHandler(onMessage, new NewMessageEvent({}));
    this.updateDisposers.push(() => client.removeEventHandler?.(onMessage, new NewMessageEvent({})));

    const onRaw = (update: any): void => {
      if (update?.className === 'UpdateMessageID') {
        const randomId = toBigInt(update.randomId);
        const id = Number(update.id) || 0;
        if (id > 0) this.handleMessageId(randomId, id);
        return;
      }
      // 反应变化：单独一类 update，不在这里接就永远看不见
      if (update?.className === 'UpdateMessageReactions' || update?.className === 'UpdateBotMessageReaction') {
        this.handleReactionUpdate(update);
        return;
      }
      // 编辑：对方改了内容，走的是 UpdateEditMessage，不是新消息
      if (update?.className === 'UpdateEditMessage' || update?.className === 'UpdateEditChannelMessage') {
        try {
          const rawMsg = update.message;
          const edited = this.enrichMsg(rawMsg, toMsg(rawMsg, this.userNameCache));
          const finalMsg: Msg = { ...edited, edited: true };
          this.handlers?.onEditMessage?.(finalMsg);
        } catch (error) {
          this.log.debug('编辑消息解析失败（忽略）', { reason: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      // 删除 / 撤回：只给 id 列表，正文拿不回来
      if (update?.className === 'UpdateDeleteMessages' || update?.className === 'UpdateDeleteChannelMessages') {
        try {
          const ids = (Array.isArray(update.messages) ? update.messages : [])
            .map((value: unknown) => Number(value))
            .filter((value: number) => Number.isFinite(value) && value > 0);
          if (!ids.length) return;
          // 必须构造真正的 Api.PeerChannel（带 SUBCLASS_OF_ID），否则 utilsApi.getPeerId 会抛错丢弃所有超级群/频道撤回
          const peer = update.peer
            ?? (update.channelId !== undefined ? new Api.PeerChannel({ channelId: update.channelId }) : undefined);
          if (peer) {
            const { id, kind } = peerIdOf({ peerId: peer });
            if (!id) return;
            const resolvedKind = this.resolveChatKind(undefined, id, kind);
            this.handlers?.onDelete?.({ id, kind: resolvedKind }, ids);
            return;
          }
          // 私聊与基础群的 UpdateDeleteMessages 在 MTProto 协议中不带 peer：通过近期消息索引反查所属会话
          const byChat = new Map<number, { chat: ChatRef; ids: number[] }>();
          for (const msgId of ids) {
            const chat = this.msgChatMap.get(msgId);
            if (!chat) continue;
            const bucket = byChat.get(chat.id);
            if (bucket) bucket.ids.push(msgId);
            else byChat.set(chat.id, { chat, ids: [msgId] });
          }
          for (const entry of byChat.values()) {
            this.handlers?.onDelete?.(entry.chat, entry.ids);
          }
        } catch (error) {
          this.log.debug('删除更新解析失败（忽略）', { reason: error instanceof Error ? error.message : String(error) });
        }
      }
    };
    // 不传事件构造器 = 订阅全部原始更新。
    // 探针实测：teleproto 的 events.Raw 构造函数要求 params，`new Raw()` 会直接抛
    // `Cannot read properties of undefined (reading 'func')`，所以这里用官方文档里的无参形式。
    client.addEventHandler(onRaw);
    this.updateDisposers.push(() => client.removeEventHandler?.(onRaw));
  }

  onUpdates(handlers: UpdateHandlers): () => void {
    const hadClient = Boolean(this.client);
    this.handlers = handlers;
    const client = this.ensureClient();
    // 若 client 此前已存在，则需立即挂上句柄；若是本次 ensureClient 新建的，ensureClient 内部已挂过
    if (hadClient) {
      this.bindUpdateHandlers(client);
    }

    return () => {
      this.handlers = null;
      for (const dispose of this.updateDisposers.splice(0)) {
        try {
          dispose();
        } catch {
          // 忽略
        }
      }
    };
  }

  private handleMessageId(randomId: bigint, messageId: number): void {
    const claimed = this.tracker.onMessageId(randomId, messageId);
    const waiter = this.idWaiters.get(randomId.toString());
    if (waiter) {
      this.idWaiters.delete(randomId.toString());
      waiter(messageId);
    }
    this.log.debug('收到 updateMessageID', { messageId, claimed });
  }

  /** 解析反应变化并转给上层；解析不出来就静默丢掉，不能影响消息处理。 */
  private handleReactionUpdate(update: any): void {
    const handler = this.handlers?.onReaction;
    if (!handler) return;
    const parsed = parseReactionUpdate(update, (peer) => {
      const base = peerIdOf({ peerId: peer });
      return { id: base.id, kind: this.resolveChatKind(undefined, base.id, base.kind) };
    });
    if (!parsed) {
      this.log.debug('反应更新解析不出来（忽略）', { className: String(update?.className ?? '') });
      return;
    }
    if (!parsed.userName && parsed.userId) {
      const cached = this.userNameCache.get(parsed.userId);
      if (cached) parsed.userName = cached;
    }
    handler(parsed);
  }
  private handleIncoming(event: any): void {
    const raw = event?.message;
    if (!raw) return;
    let msg: Msg;
    try {
      const parsed = toMsg(raw, this.userNameCache);
      msg = this.enrichMsg(raw, parsed, event?.sender, event?.chat);
    } catch (error) {
      this.log.warn('消息解析失败', { reason: error instanceof Error ? error.message : String(error) });
      return;
    }
    // 没命中缓存时异步预热发送者名字（teleproto 的 getSender 在 raw/event.message 上，不在 event 本身），不阻塞当前消息顺序
    const senderGetter = typeof raw?.getSender === 'function'
      ? () => raw.getSender()
      : typeof event?.getSender === 'function'
        ? () => event.getSender()
        : null;
    if (!msg.senderName && msg.senderId && senderGetter) {
      void Promise.resolve(senderGetter())
        .then((sender: any) => this.rememberEntityName(sender))
        .catch(() => undefined);
    }

    const verdict = this.tracker.classify({ chatId: msg.chatId, messageId: msg.id, out: msg.out });
    if (verdict.verdict === 'hold') {
      const token = verdict.token!;
      const timer = setTimeout(() => {
        this.holdTimers.delete(timer);
        // resolve 只会给 ours / self，不会给 hold
        this.emit(this.tracker.resolve(token), msg);
      }, 2100);
      timer.unref?.();
      this.holdTimers.add(timer);
      return;
    }
    this.emit(verdict.verdict, msg);
  }

  private emit(verdict: 'ours' | 'self' | 'incoming', msg: Msg): void {
    const handlers = this.handlers;
    if (!handlers) return;
    const withFlag: Msg = verdict === 'ours' ? { ...msg, viaClient: true } : msg;
    handlers.onMessage(withFlag);
  }

  // ── 读 ────────────────────────────────────────────────

  async history(chat: ChatRef, opts: HistoryOptions = {}): Promise<Msg[]> {
    const client = this.ensureClient();
    const limit = Math.max(1, Math.min(opts.topicId ? 100 : 900, opts.limit ?? 30));
    const entity = await this.guard(() => client.getInputEntity(chat.id));

    // 论坛话题要用 getReplies 读（普通 getHistory 会混进别的会话）
    if (opts.topicId) {
      const result = (await this.guard(() =>
        client.invoke(
          new Api.messages.GetReplies({
            peer: entity,
            msgId: opts.topicId!,
            offsetId: opts.beforeId ?? 0,
            offsetDate: 0,
            addOffset: 0,
            limit,
            maxId: 0,
            minId: 0,
            hash: 0,
          }),
        ),
      )) as any;
      for (const user of result?.users ?? []) this.rememberEntityName(user);
      for (const ch of result?.chats ?? []) this.rememberEntityName(ch);
      const out: Msg[] = [];
      for (const raw of result?.messages ?? []) {
        try {
          out.push(this.enrichMsg(raw, toMsg(raw, this.userNameCache)));
        } catch {
          // 服务消息跳过
        }
      }
      return out;
    }

    const messages = await this.guard(() =>
      client.getMessages(entity, {
        limit,
        ...(opts.beforeId ? { offsetId: opts.beforeId } : {}),
      }),
    );
    const list: Msg[] = [];
    for (const raw of (messages ?? []) as any[]) {
      try {
        list.push(this.enrichMsg(raw, toMsg(raw, this.userNameCache)));
      } catch {
        // 单条解析失败不影响整批
      }
    }
    return list;
  }

  // ── 写 ────────────────────────────────────────────────

  /** 把解析出来的 MentionSpan 转为 MTProto 原生 InputMessageEntityMentionName；解析失败则降级纯文本名字。 */
  private async resolveMentionEntities(client: any, mentions: readonly MentionSpan[]): Promise<any[]> {
    if (!mentions.length) return [];
    const entities: any[] = [];
    for (const span of mentions) {
      try {
        const inputPeer = await this.guard(() => client.getInputEntity(span.userId));
        const inputUser = toInputUser(inputPeer);
        if (!inputUser) continue;
        entities.push(new Api.InputMessageEntityMentionName({
          offset: span.offset,
          length: span.length,
          userId: inputUser,
        }));
      } catch (error) {
        if (this.revoked) throw error;
        this.log.debug('解析 @提及 用户实体失败，降级为纯文本显示名', {
          userId: span.userId,
          reason: extractRpcErrorText(error),
        });
      }
    }
    return entities;
  }

  async sendText(chat: ChatRef, text: string, opts: SendTextOptions = {}): Promise<SentRef> {
    const client = this.ensureClient();
    const chunks = prepareTelegramChunks(text);
    if (!chunks.length) throw new Error('消息正文为空');
    if (chunks.length > MAX_TEXT_CHUNKS) {
      throw new Error(`消息过长（需拆成 ${chunks.length} 段，上限 ${MAX_TEXT_CHUNKS} 段），请精简后再发`);
    }

    const peer = await this.guard(() => client.getInputEntity(chat.id));
    const sentIds: number[] = [];
    let lastRandomId = 0n;

    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      // 先解析提及实体，再占限流和预登记 SentTracker，避免实体查询期间拉长隔离队列
      const entities = await this.resolveMentionEntities(client, chunk.mentions);
      await this.limiter.acquire(chat.id);
      const randomId = randomLong();
      lastRandomId = randomId;
      const randomKey = randomId.toString();
      // 关键：注册必须在 invoke 之前（PLAN §13.4）
      this.tracker.registerSend(randomId, chat.id);

      let arrivedId = 0;
      let resolveWaiter: ((id: number) => void) = () => {};
      const idPromise = new Promise<number>((resolve) => {
        resolveWaiter = resolve;
        this.idWaiters.set(randomKey, (id: number) => {
          arrivedId = id;
          resolve(id);
        });
      });

      // 首段带 reply_to + topic，后续分段保留 topic 确保都在同一话题里
      const replyTo = buildReplyTo(i === 0 ? opts.replyToId : undefined, opts.topicId);

      let result: any;
      try {
        result = await this.guard(() =>
          client.invoke(
            new Api.messages.SendMessage({
              peer,
              message: chunk.text,
              randomId,
              noWebpage: opts.linkPreview === false,
              silent: !!opts.silent,
              ...(replyTo ? { replyTo } : {}),
              ...(entities.length ? { entities } : {}),
            }),
          ),
        );
      } catch (error) {
        this.idWaiters.delete(randomKey);
        resolveWaiter(0);
        this.tracker.cancelSend(randomId);
        if (sentIds.length > 0) {
          const reason = extractRpcErrorText(error);
          throw new Error(`第 ${i + 1}/${chunks.length} 段发送失败（前 ${sentIds.length} 段已发出：${sentIds.map((id) => `#${id}`).join(' ')}）：${reason}`);
        }
        throw error;
      }

      const fromResult = extractMessageId(result);
      if (fromResult > 0) {
        this.idWaiters.delete(randomKey);
        resolveWaiter(fromResult);
        this.tracker.completeSend(randomId, chat.id, fromResult);
      }

      let messageId = fromResult || arrivedId;
      if (messageId <= 0) {
        // 超时计时从 invoke 返回后才起算，避免 FloodWait 期间提前过期
        const timer = setTimeout(() => {
          if (this.idWaiters.delete(randomKey)) resolveWaiter(0);
        }, 1500);
        timer.unref?.();
        messageId = await idPromise;
        clearTimeout(timer);
      }
      if (messageId <= 0) {
        this.log.warn('发送成功但没拿到 message id', { chatId: chat.id, chunk: i + 1, total: chunks.length });
      } else {
        sentIds.push(messageId);
        this.rememberMsgChat(messageId, chat);
      }
    }

    return {
      chatId: chat.id,
      messageId: sentIds[sentIds.length - 1] ?? 0,
      ...(sentIds.length > 1 ? { messageIds: sentIds } : {}),
      randomId: lastRandomId,
      date: Math.floor(nowMs() / 1000),
    };
  }

  // ── 未实现（按阶段填）──────────────────────────────────

  async dialogs(limit = 100): Promise<DialogEntry[]> {
    const client = this.ensureClient();
    const capped = Math.max(1, Math.min(300, limit));
    const list = (await this.guard(() => client.getDialogs({ limit: capped }))) as any[];
    const out: DialogEntry[] = [];
    for (const dialog of list ?? []) {
      const entity = dialog?.entity;
      if (!entity) continue;
      const mapped = mapEntity(entity);
      if (!mapped) continue;
      this.rememberChatKind(mapped.id, mapped.kind);
      if (mapped.kind === 'user') this.rememberUserName(mapped.id, mapped.title);
      const last = dialog.message;
      out.push({
        chat: { id: mapped.id, kind: mapped.kind, title: mapped.title },
        ...(mapped.username ? { username: mapped.username } : {}),
        lastMessageId: Number(last?.id ?? 0),
        lastDate: Number(dialog.date ?? last?.date ?? 0),
        unread: Number(dialog.unreadCount ?? 0),
        ...(mapped.bot ? { bot: true } : {}),
      });
    }
    // 避免小 limit（例如环境变量每分钟刷 20 条）覆盖掉按名搜索所需的 120 条缓存
    const now = Date.now();
    if (!this.dialogsCache || now - this.dialogsCache.at >= 120_000 || out.length >= this.dialogsCache.list.length) {
      this.dialogsCache = { at: now, list: out };
    }
    return out;
  }

  /** 会话列表带 2 分钟缓存——按名字解析时会被反复读，不能每次都打网络。 */
  private dialogsCache?: { at: number; list: DialogEntry[] };

  private async dialogsCached(): Promise<DialogEntry[]> {
    const cache = this.dialogsCache;
    if (cache && Date.now() - cache.at < 120_000) return cache.list;
    try {
      return await this.dialogs(120);
    } catch {
      return cache?.list ?? [];
    }
  }

  async getMessage(chat: ChatRef, messageId: number): Promise<Msg | null> {
    const client = this.ensureClient();
    const entity = await this.guard(() => client.getInputEntity(chat.id));
    const list = (await this.guard(() => client.getMessages(entity, { ids: [messageId] }))) as any[];
    const raw = list?.[0];
    if (!raw) return null;
    return this.enrichMsg(raw, toMsg(raw, this.userNameCache));
  }

  async chatInfo(chat: ChatRef): Promise<ChatInfo> {
    const client = this.ensureClient();
    const entity = (await this.guard(() => client.getEntity(chat.id))) as any;
    const base = mapEntity(entity);
    if (!base) throw new Error(`拿不到会话 ${chat.id} 的资料`);
    const info: ChatInfo = { id: base.id, kind: base.kind, title: base.title };
    this.rememberChatKind(base.id, base.kind);
    if (base.username) info.username = base.username;

    // 详情（简介/人数/是否论坛）能拿就拿，拿不到不算失败——权限不足是常态
    try {
      if (entity?.className === 'Channel') {
        const input = new Api.InputChannel({ channelId: entity.id, accessHash: entity.accessHash });
        const full = (await this.guard(() => client.invoke(new Api.channels.GetFullChannel({ channel: input })))) as any;
        const chatFull = full?.fullChat;
        if (chatFull?.about) info.about = String(chatFull.about);
        if (chatFull?.participantsCount) info.membersCount = Number(chatFull.participantsCount);
        if (chatFull?.forum) info.isForum = true;
      } else if (entity?.className === 'Chat') {
        const full = (await this.guard(() => client.invoke(new Api.messages.GetFullChat({ chatId: entity.id })))) as any;
        const chatFull = full?.fullChat;
        if (chatFull?.about) info.about = String(chatFull.about);
        if (chatFull?.participantsCount) info.membersCount = Number(chatFull.participantsCount);
      } else if (entity?.className === 'User') {
        const input = new Api.InputUser({ userId: entity.id, accessHash: entity.accessHash });
        const full = (await this.guard(() => client.invoke(new Api.users.GetFullUser({ id: input })))) as any;
        if (full?.fullUser?.about) info.about = String(full.fullUser.about);
      }
    } catch (error) {
      this.log.debug('会话详情不全（权限或隐私限制）', { chatId: chat.id, reason: String(error) });
    }
    return info;
  }

  async search(chat: ChatRef, query: string, limit = 20): Promise<Msg[]> {
    const client = this.ensureClient();
    const q = query.trim();
    if (!q) throw new Error('搜索关键词为空');
    const peer = await this.guard(() => client.getInputEntity(chat.id));
    const result = (await this.guard(() =>
      client.invoke(
        new Api.messages.Search({
          peer,
          q,
          filter: new Api.InputMessagesFilterEmpty(),
          minDate: 0,
          maxDate: 0,
          offsetId: 0,
          addOffset: 0,
          limit: Math.max(1, Math.min(100, limit)),
          maxId: 0,
          minId: 0,
          hash: 0,
        }),
      ),
    )) as any;
    for (const user of result?.users ?? []) this.rememberEntityName(user);
    for (const ch of result?.chats ?? []) this.rememberEntityName(ch);
    const out: Msg[] = [];
    for (const raw of result?.messages ?? []) {
      try {
        out.push(this.enrichMsg(raw, toMsg(raw, this.userNameCache)));
      } catch {
        // 服务消息等跳过
      }
    }
    return out;
  }

  /**
   * 按名字/用户名/id/链接搜会话。
   * 顺序：本地会话缓存 → @username 精确解析 → contacts.Search。
   * 返回候选（可能多个），由调用方决定是否唯一。
   */
  async searchPeers(query: string): Promise<PeerCandidate[]> {
    const raw = query.trim();
    if (!raw) return [];
    const needle = raw.toLowerCase().replace(/^@/, '');
    const found = new Map<number, PeerCandidate>();
    const push = (candidate: PeerCandidate | null): void => {
      if (candidate && !found.has(candidate.id)) found.set(candidate.id, candidate);
    };

    for (const dialog of await this.dialogsCached()) {
      const title = (dialog.chat.title ?? '').toLowerCase();
      const username = (dialog.username ?? '').toLowerCase();
      if (title.includes(needle) || username === needle || String(dialog.chat.id) === raw) {
        push({
          id: dialog.chat.id,
          kind: dialog.chat.kind,
          title: dialog.chat.title ?? String(dialog.chat.id),
          ...(dialog.username ? { username: dialog.username } : {}),
        });
      }
    }
    // 缓存的标题命中已经够用时就不打网络（省钱也省 FloodWait）
    if (found.size > 0) return [...found.values()].slice(0, 20);

    const uname = usernameFrom(raw);
    if (uname) {
      const resolved = await this.tryResolveUsername(uname);
      if (resolved) push(resolved);
    }

    const client = this.ensureClient();
    try {
      const res = (await this.guard(() => client.invoke(new Api.contacts.Search({ q: raw, limit: 20 })))) as any;
      for (const user of res?.users ?? []) {
        const mapped = mapEntity(user);
        if (mapped) {
          this.rememberChatKind(mapped.id, mapped.kind);
          this.rememberUserName(mapped.id, mapped.title);
        }
        push(mapped);
      }
      for (const chat of res?.chats ?? []) {
        const mapped = mapEntity(chat);
        if (mapped) this.rememberChatKind(mapped.id, mapped.kind);
        push(mapped);
      }
    } catch (error) {
      this.log.debug('contacts.Search 失败', { reason: String(error) });
    }
    return [...found.values()].slice(0, 20);
  }

  async resolveUsername(raw: string): Promise<PeerCandidate | null> {
    const uname = usernameFrom(raw);
    if (!uname) return null;
    return this.tryResolveUsername(uname);
  }

  private async tryResolveUsername(username: string): Promise<PeerCandidate | null> {
    const client = this.ensureClient();
    try {
      const res = (await this.guard(() => client.invoke(new Api.contacts.ResolveUsername({ username })))) as any;
      const peerId = res?.peer?.channelId ?? res?.peer?.chatId ?? res?.peer?.userId;
      const peerNum = peerId !== undefined ? Number(peerId) : 0;
      const entity = (peerNum > 0
        ? [...(res?.chats ?? []), ...(res?.users ?? [])].find((e: any) => Number(e?.id ?? 0) === peerNum)
        : undefined) ?? res?.chats?.[0] ?? res?.users?.[0];
      const mapped = entity ? mapEntity(entity) : null;
      if (mapped) {
        this.rememberChatKind(mapped.id, mapped.kind);
        if (mapped.kind === 'user') this.rememberUserName(mapped.id, mapped.title);
      }
      return mapped;
    } catch (error) {
      this.log.debug('ResolveUsername 失败', { username, reason: extractRpcErrorText(error) });
      return null;
    }
  }


  /** 论坛话题列表。非论坛群会返回空数组（不是错误——调用方据此说"这不是论坛群"）。 */
  async topics(chat: ChatRef): Promise<TopicInfo[]> {
    const client = this.ensureClient();
    const forum = forumTopics();
    if (!forum) throw new UnsupportedError('P5', '论坛话题（当前 MTProto 库缺 channels/messages.GetForumTopics）');
    // teleproto 新 layer 的 messages.GetForumTopics 参数名为 peer，老 layer 的 channels.GetForumTopics 为 channel
    const targetParam = forum.ns === 'messages'
      ? { peer: await this.guard(() => client.getInputEntity(chat.id)) }
      : { channel: await this.inputChannel(chat.id) };
    let result: any;
    try {
      result = (await this.guard(() =>
        client.invoke(
          new forum.get({
            ...targetParam,
            offsetDate: 0,
            offsetId: 0,
            offsetTopic: 0,
            limit: 100,
            hash: 0,
          }),
        ),
      )) as any;
    } catch (error) {
      if (extractRpcErrorText(error).toUpperCase().includes('CHANNEL_FORUM_MISSING')) return [];
      throw error;
    }

    const out: TopicInfo[] = [];
    for (const topic of result?.topics ?? []) {
      if (topic?.className !== 'ForumTopic') continue; // 跳过 ForumTopicDeleted
      out.push({
        id: Number(topic.id),
        title: String(topic.title ?? ''),
        closed: topic.closed === true,
        pinned: topic.pinned === true,
      });
    }
    return out;
  }

  /** 群成员 / 频道订阅者。基础群和超级群都走库的 getParticipants。 */
  async participants(
    chat: ChatRef,
    opts: { limit?: number; offset?: number; adminsOnly?: boolean; query?: string } = {},
  ): Promise<MemberInfo[]> {
    const client = this.ensureClient();
    const entity = await this.guard(() => client.getEntity(chat.id));
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const query = (opts.query ?? '').trim();
    const filter = query
      ? new Api.ChannelParticipantsSearch({ q: query })
      : opts.adminsOnly
        ? new Api.ChannelParticipantsAdmins()
        : new Api.ChannelParticipantsRecent();

    const users = (await this.guard(() =>
      client.getParticipants(entity, {
        limit,
        ...(opts.offset ? { offset: opts.offset } : {}),
        ...(query ? { search: query } : {}),
        filter,
      }),
    )) as any[];

    const out: MemberInfo[] = [];
    for (const user of users ?? []) {
      const mapped = toMember(user);
      if (mapped) {
        if (opts.adminsOnly && !mapped.admin) continue;
        this.rememberUserName(mapped.id, mapped.name);
        out.push(mapped);
      }
    }
    return out;
  }


  async editText(chat: ChatRef, messageId: number, text: string): Promise<void> {
    const client = this.ensureClient();
    const parsed = parseMentionLinks(text);
    const body = parsed.text.trim();
    if (!body) throw new Error('新正文为空');
    if (body.length > TELEGRAM_MAX_TEXT) {
      throw new Error(`编辑后正文超过 Telegram 上限 ${TELEGRAM_MAX_TEXT} 字（当前 ${body.length} 字）`);
    }
    const leadAll = parsed.text.length - parsed.text.trimStart().length;
    const endAll = leadAll + body.length;
    const mentions = parsed.mentions
      .filter((m) => m.offset >= leadAll && m.offset + m.length <= endAll)
      .map((m) => ({ ...m, offset: m.offset - leadAll }));
    const entities = await this.resolveMentionEntities(client, mentions);
    const peer = await this.guard(() => client.getInputEntity(chat.id));
    await this.guard(() =>
      client.invoke(new Api.messages.EditMessage({
        peer,
        id: messageId,
        message: body,
        ...(entities.length ? { entities } : {}),
      })),
    );
  }

  /** 返回删除条数。`revoke` 对自己消息表示双方都删。 */
  async deleteMessages(chat: ChatRef, ids: number[], revoke: boolean): Promise<number> {
    const client = this.ensureClient();
    const list = ids.filter((id) => Number.isFinite(id) && id > 0);
    if (!list.length) throw new Error('没有有效的 message id');
    if (isChannelId(chat.id)) {
      const input = await this.inputChannel(chat.id);
      await this.guard(() => client.invoke(new Api.channels.DeleteMessages({ channel: input, id: list })));
    } else {
      await this.guard(() => client.invoke(new Api.messages.DeleteMessages({ id: list, revoke })));
    }
    return list.length;
  }

  async forward(from: ChatRef, ids: number[], to: ChatRef): Promise<SentRef[]> {
    const client = this.ensureClient();
    const list = ids.filter((id) => Number.isFinite(id) && id > 0);
    if (!list.length) throw new Error('没有有效的 message id');
    await this.limiter.acquire(to.id);
    const fromPeer = await this.guard(() => client.getInputEntity(from.id));
    const toPeer = await this.guard(() => client.getInputEntity(to.id));
    // 预先生成 randomId 并在 invoke 前登记 SentTracker，避免重试重发以及 updateNewMessage 早于 RPC 返回被误判
    const randomIds = list.map(() => randomLong());
    for (const rid of randomIds) this.tracker.registerSend(rid, to.id);
    let result: any;
    try {
      result = (await this.guard(() =>
        client.invoke(
          new Api.messages.ForwardMessages({
            fromPeer,
            id: list,
            toPeer,
            randomId: randomIds,
          }),
        ),
      )) as any;
    } catch (error) {
      for (const rid of randomIds) this.tracker.cancelSend(rid);
      throw error;
    }

    const out: SentRef[] = [];
    for (const update of result?.updates ?? []) {
      const message = update?.message;
      const cls = update?.className;
      if ((cls === 'UpdateNewMessage' || cls === 'UpdateNewChannelMessage') && message?.id) {
        const msgId = Number(message.id);
        this.tracker.recordSentId(to.id, msgId);
        this.rememberMsgChat(msgId, to);
        out.push({
          chatId: to.id,
          messageId: msgId,
          randomId: 0n,
          date: Number(message.date ?? Math.floor(nowMs() / 1000)),
        });
      }
    }
    for (const rid of randomIds) this.tracker.completeSend(rid, to.id, 0);
    return out;
  }

  async react(chat: ChatRef, messageId: number, emoji: string): Promise<void> {
    const client = this.ensureClient();
    const value = emoji.trim();
    if (!value) throw new Error('emoji 为空');
    const peer = await this.guard(() => client.getInputEntity(chat.id));
    await this.guard(() =>
      client.invoke(
        new Api.messages.SendReaction({
          peer,
          msgId: messageId,
          reaction: [new Api.ReactionEmoji({ emoticon: value })],
        }),
      ),
    );
  }

  /**
   * 标记已读。
   * 注意：这是**账号级**副作用，会消掉 Desktop/手机的未读红点——默认不自动调用（PLAN §12.2）。
   */
/**
   * 设置本连接的在线状态。
   * `offline: true` 只影响**这条连接**，不会把你手机/桌面踢下线。
   */
  async setOnline(online: boolean): Promise<void> {
    // 已失效或尚未建立连接时绝不通过 ensureClient 复活死连接
    if (this.revoked || !this.client) return;
    const client = this.client;
    await this.guard(() => client.invoke(new Api.account.UpdateStatus({ offline: !online })));
  }

  /** 在会话里上报当前动作（正在输入 / 正在录音 / 正在发送图片、视频、文件、贴纸）。失败不致命。 */
  async sendTyping(chat: ChatRef, action: ChatActionKind = 'typing', topicId?: number): Promise<void> {
    const client = this.ensureClient();
    const peer = await this.guard(() => client.getInputEntity(chat.id));
    await this.guard(() => client.invoke(new Api.messages.SetTyping({
      peer,
      action: buildChatAction(action),
      ...(topicId && topicId > 0 ? { topMsgId: topicId } : {}),
    })));
  }
  async markRead(chat: ChatRef, upToId: number): Promise<void> {
    const client = this.ensureClient();
    if (isChannelId(chat.id)) {
      const input = await this.inputChannel(chat.id);
      await this.guard(() => client.invoke(new Api.channels.ReadHistory({ channel: input, maxId: upToId })));
      return;
    }
    const peer = await this.guard(() => client.getInputEntity(chat.id));
    await this.guard(() => client.invoke(new Api.messages.ReadHistory({ peer, maxId: upToId })));
  }

  /** supergroup / channel 的 id 是 -100 前缀；这类操作要用 channels.* 而不是 messages.*。 */
  private async inputChannel(chatId: number): Promise<any> {
    const client = this.ensureClient();
    const entity = (await this.guard(() => client.getEntity(chatId))) as any;
    return new Api.InputChannel({ channelId: entity.id, accessHash: entity.accessHash });
  }

  async download(chat: ChatRef, messageId: number, destDir: string): Promise<DownloadResult> {
    const client = this.ensureClient();
    const entity = await this.guard(() => client.getInputEntity(chat.id));
    const list = (await this.guard(() => client.getMessages(entity, { ids: [messageId] }))) as any[];
    const msg = list?.[0];
    if (!msg) throw new Error(`找不到消息 #${messageId}`);
    const info = mediaOf(msg);
    if (!info) throw new Error(`消息 #${messageId} 没有媒体`);

    const dir = join(destDir, String(chat.id));
    mkdirSync(dir, { recursive: true });
    let path = join(dir, mediaFileName(info, messageId));

    const started = Date.now();
    // 下载重试：网络类错误再试两次（1s / 2s）；文件引用过期之类直接放弃
    let lastError: unknown;
    let downloaded = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.guard(() => client.downloadMedia(msg, { outputFile: path }));
        downloaded = true;
        break;
      } catch (error) {
        lastError = error;
        const reason = extractRpcErrorText(error);
        if (attempt === 2 || !shouldRetryDownload(reason)) break;
        this.log.warn('下载失败，重试', { chatId: chat.id, messageId, attempt: attempt + 1, reason });
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
    if (!downloaded && lastError) throw lastError;
    let bytes = existsSync(path) ? statSync(path).size : 0;
    if (bytes === 0) throw new Error('下载完成但文件是空的（可能已过期或被限制）');
    this.log.debug('媒体已下载', { chatId: chat.id, messageId, bytes, ms: Date.now() - started });

    // Telegram 的 photo 消息**不带 MIME**（`mediaOf` 只返回 kind），所以 `mediaFileName`
    // 算不出扩展名、`download` 也交不出 mime，下游会因为 `!!mime` 为 false 而不附预览。
    // 这里落盘后用魔术字节补判：补上 mime，并顺手把扩展名补齐。
    // 另外 document 的 mimeType 可能是 application/octet-stream 之类的占位值，所以
    // 「有 mime 但不是可视图格式」时也要嗅探一次，嗅出图片就以嗅探结果为准。
    let mime = info.mime;
    if (!mime || !isViewableImage(mime)) {
      try {
        // 只读前 12 字节嗅探魔术头，避免把几百 MB–2 GB 视频/压缩包整文件同步读进内存
        const buf = Buffer.alloc(12);
        const fd = openSync(path, 'r');
        let n = 0;
        try {
          n = readSync(fd, buf, 0, 12, 0);
        } finally {
          closeSync(fd);
        }
        const head = new Uint8Array(buf.subarray(0, n));
        const sniffed = sniffImageMime(head);
        if (sniffed) {
          mime = sniffed;
          const ext = extForMime(sniffed);
          if (ext && !path.toLowerCase().endsWith(`.${ext}`)) {
            const renamed = `${path}.${ext}`;
            if (!existsSync(renamed)) {
              renameSync(path, renamed);
              path = renamed;
              bytes = statSync(path).size;
            }
          }
        }
      } catch {
        // 嗅探失败就保持原样：文件已经落盘，不能因为认不出格式就把「已下载」变成失败
      }
    }

    return { path, bytes, ...(mime ? { mime } : {}) };
  }

  /**
   * 取图片字节，给**事件**附带用（模型一进上下文就能看图，不必先调工具）。
   * 不是图片 / 超上限 / 下载失败都返回 null——调用方照常投递文本。
   */
  async fetchImage(
    chat: ChatRef,
    messageId: number,
    maxBytes: number,
  ): Promise<{ bytes: Uint8Array; mime: string; name: string } | null> {
    const destDir = this.opts.mediaDir ?? join(temporaryDir(), 'telegram');
    const result = await this.download(chat, messageId, destDir);
    if (result.bytes > maxBytes) {
      this.log.debug('图片超过上限，不附带', { bytes: result.bytes, maxBytes });
      safeUnlink(result.path);
      return null;
    }
    const bytes = new Uint8Array(readFileSync(result.path));
    // photo 消息没有 MIME，靠魔术字节认；认不出来就当不是图片
    const mime = isViewableImage(result.mime) ? result.mime! : sniffImageMime(bytes);
    if (!isViewableImage(mime)) return null;
    return { bytes, mime: mime!, name: basename(result.path) };
  }

  /**
   * 取语音/音频字节（仅在当前模型支持音频输入时调用，让多模态模型直接听懂语音条）。
   * 不是音频 / 超上限 / 下载失败都返回 null——调用方照常投递文本。
   */
  async fetchAudio(
    chat: ChatRef,
    messageId: number,
    maxBytes: number,
  ): Promise<{ bytes: Uint8Array; mime: string; name: string } | null> {
    const destDir = this.opts.mediaDir ?? join(temporaryDir(), 'telegram');
    const result = await this.download(chat, messageId, destDir);
    if (result.bytes > maxBytes) {
      this.log.debug('音频超过上限，不附带', { bytes: result.bytes, maxBytes });
      safeUnlink(result.path);
      return null;
    }
    const mime = inferAudioMime(result.mime, result.path);
    if (!mime) return null;
    const bytes = new Uint8Array(readFileSync(result.path));
    return { bytes, mime, name: basename(result.path) };
  }

  /**
   * 取缩略图（视频首帧 / 文件预览）。
   * 必须先检查媒体上确实有可下载的缩略图（排除 PhotoPathSize/PhotoSizeEmpty 及超限项），
   * 防止 teleproto 在无缩略图文档（如 2GB 压缩包）上静默退回整文件下载到内存引发 OOM。
   */
  async fetchThumbnail(
    chat: ChatRef,
    messageId: number,
  ): Promise<{ bytes: Uint8Array; mime: string; name: string } | null> {
    const client = this.ensureClient();
    const entity = await this.guard(() => client.getInputEntity(chat.id));
    const list = (await this.guard(() => client.getMessages(entity, { ids: [messageId] }))) as any[];
    const msg = list?.[0];
    if (!msg?.media) return null;
    const pickedThumb = pickSafeThumb(msg.media);
    if (!pickedThumb) return null;
    try {
      // 传字符串 thumb.type 而非 TL 对象：teleproto 的 getThumb() 未判断 PhotoSizeProgressive 实例，传字符串可稳定匹配全部缩略图类且绝不退回整文件下载
      const buffer = (await this.guard(() => client.downloadMedia(msg, { thumb: pickedThumb.type }))) as unknown as Uint8Array | undefined;
      if (!buffer || buffer.length === 0 || buffer.length > MAX_THUMB_BYTES) return null;
      const bytes = new Uint8Array(buffer);
      const mime = sniffImageMime(bytes) ?? 'image/jpeg';
      return { bytes, mime, name: `thumb-${messageId}.jpg` };
    } catch (error) {
      this.log.debug('缩略图取不到', { messageId, reason: extractRpcErrorText(error) });
      return null;
    }
  }

  /** 一次发多张图（相册）。Telegram 上限 10 个。 */
  async sendAlbum(
    chat: ChatRef,
    filePaths: string[],
    caption?: string,
    opts: { replyToId?: number; topicId?: number } = {},
  ): Promise<SentRef[]> {
    const client = this.ensureClient();
    const paths = filePaths.map((p) => p.trim()).filter(Boolean);
    if (paths.length < 2) throw new Error('相册至少要有两个文件（单张请用 send_media）');
    if (paths.length > 10) throw new Error('Telegram 相册最多 10 个');
    for (const path of paths) {
      if (!existsSync(path)) throw new Error(`文件不存在：${path}`);
    }
    const cleanCaption = caption?.trim() ?? '';
    if (cleanCaption.length > TELEGRAM_MAX_CAPTION) {
      throw new Error(`相册说明文字超过 Telegram 上限 ${TELEGRAM_MAX_CAPTION} 字（当前 ${cleanCaption.length} 字）`);
    }

    await this.limiter.acquire(chat.id);
    const peer = await this.guard(() => client.getInputEntity(chat.id));
    const replyTo = buildReplyTo(opts.replyToId, opts.topicId);
    const guardRandomId = randomLong();
    this.tracker.registerSend(guardRandomId, chat.id);
    let result: any;
    try {
      result = (await client.sendFile(peer, {
        file: paths,
        ...(cleanCaption ? { caption: cleanCaption } : {}),
        parseMode: false,
        ...(replyTo ? { replyTo } : {}),
        supportsStreaming: true,
      })) as any;
    } catch (error) {
      this.tracker.cancelSend(guardRandomId);
      this.handleRpcError(error);
      throw error;
    }

    const items = Array.isArray(result) ? result : [result];
    const out: SentRef[] = [];
    for (const item of items) {
      const id = Number(item?.id ?? 0);
      if (id > 0) {
        this.tracker.recordSentId(chat.id, id);
        this.rememberMsgChat(id, chat);
        out.push({ chatId: chat.id, messageId: id, randomId: 0n, date: Math.floor(nowMs() / 1000) });
      }
    }
    this.tracker.completeSend(guardRandomId, chat.id, 0);
    return out;
  }

  async sendFile(chat: ChatRef, filePath: string, opts: SendFileOptions = {}): Promise<SentRef> {
    const client = this.ensureClient();
    if (!existsSync(filePath)) throw new Error(`文件不存在：${filePath}`);

    const parsedCaption = opts.caption ? parseMentionLinks(opts.caption) : null;
    const cleanCaption = parsedCaption ? parsedCaption.text.trim() : '';
    if (cleanCaption.length > TELEGRAM_MAX_CAPTION) {
      throw new Error(`媒体说明文字超过 Telegram 上限 ${TELEGRAM_MAX_CAPTION} 字（当前 ${cleanCaption.length} 字）`);
    }

    // 语音条：Telegram 只认 ogg/opus。别的格式先转码，转不了就如实报错（不假装已发语音）。
    let sendPath = filePath;
    let convertedTempPath: string | null = null;
    if (opts.asVoice) {
      const converted = await ensureVoiceOgg(filePath, {
        ...(this.opts.ffmpegPath ? { ffmpegPath: this.opts.ffmpegPath } : {}),
        ...(this.opts.mediaDir ? { outDir: this.opts.mediaDir } : {}),
      });
      sendPath = converted.path;
      if (converted.converted) {
        convertedTempPath = converted.path;
        this.log.debug('音频已转码为语音条', { from: filePath, to: sendPath });
      }
    }

    try {
      const size = statSync(sendPath).size;
      if (size <= 0) throw new Error('文件是空的');
      if (size > 2 * 1024 * 1024 * 1024) throw new Error('超过 Telegram 单文件上限 2GB');

      let formattingEntities: any[] | undefined;
      if (parsedCaption && cleanCaption && parsedCaption.mentions.length) {
        const leadAll = parsedCaption.text.length - parsedCaption.text.trimStart().length;
        const endAll = leadAll + cleanCaption.length;
        const shifted = parsedCaption.mentions
          .filter((m) => m.offset >= leadAll && m.offset + m.length <= endAll)
          .map((m) => ({ ...m, offset: m.offset - leadAll }));
        const resolved = await this.resolveMentionEntities(client, shifted);
        if (resolved.length) formattingEntities = resolved;
      }

      await this.limiter.acquire(chat.id);
      const peer = await this.guard(() => client.getInputEntity(chat.id));
      const randomId = randomLong();
      this.tracker.registerSend(randomId, chat.id);

      const replyTo = buildReplyTo(opts.replyToId, opts.topicId);
      let result: any;
      try {
        result = await client.sendFile(peer, {
          file: sendPath,
          ...(cleanCaption ? { caption: cleanCaption } : {}),
          parseMode: false,
          ...(formattingEntities ? { formattingEntities } : {}),
          ...(opts.asVoice ? { voiceNote: true } : {}),
          ...(opts.forceDocument ? { forceDocument: true } : {}),
          ...(replyTo ? { replyTo } : {}),
          supportsStreaming: true,
        });
      } catch (error) {
        this.tracker.cancelSend(randomId);
        this.handleRpcError(error);
        throw error;
      }
      const messageId = Number((result as any)?.id ?? 0);
      this.tracker.completeSend(randomId, chat.id, messageId);
      if (messageId > 0) this.rememberMsgChat(messageId, chat);
      return { chatId: chat.id, messageId, randomId, date: Math.floor(nowMs() / 1000) };
    } finally {
      // 发送完成后清理临时转码出的语音 .ogg 文件，避免长期堆积
      if (convertedTempPath) safeUnlink(convertedTempPath);
    }
  }

  // ── 表情包（sticker）──────────────────────────────────

  async searchStickerSets(query: string): Promise<StickerSetRef[]> {
    const client = this.ensureClient();
    const q = query.trim();
    if (!q) throw new Error('搜索关键词为空（可以用文字，也可以直接给一个 emoji）');
    const result = (await this.guard(() =>
      client.invoke(new Api.messages.SearchStickerSets({ q, hash: 0 })),
    )) as any;
    const out: StickerSetRef[] = [];
    for (const covered of result?.sets ?? []) {
      const set = covered?.set;
      if (!set?.shortName) continue;
      out.push({
        shortName: String(set.shortName),
        title: String(set.title ?? set.shortName),
        count: Number(set.count ?? 0),
      });
    }
    return out;
  }

  async stickerSet(shortName: string): Promise<StickerSetInfo> {
    const client = this.ensureClient();
    const name = shortName.trim().replace(/^https?:\/\/t\.me\/addstickers\//i, '');
    if (!name) throw new Error('贴纸包短名为空');
    const result = (await this.guard(() =>
      client.invoke(
        new Api.messages.GetStickerSet({
          stickerset: new Api.InputStickerSetShortName({ shortName: name }),
          hash: 0,
        }),
      ),
    )) as any;

    const emojiByDoc = new Map<string, string>();
    for (const pack of result?.packs ?? []) {
      for (const docId of pack?.documents ?? []) {
        emojiByDoc.set(String(docId), String(pack?.emoticon ?? ''));
      }
    }

    const stickers: StickerInfo[] = [];
    for (const doc of result?.documents ?? []) {
      const info = toStickerInfo(doc, emojiByDoc.get(String(doc?.id)));
      if (info) stickers.push(info);
    }
    const set = result?.set;
    return {
      shortName: name,
      title: String(set?.title ?? name),
      count: Number(set?.count ?? stickers.length),
      stickers,
    };
  }

  async sendSticker(chat: ChatRef, sticker: StickerInfo, replyToId?: number, topicId?: number): Promise<SentRef> {
    const client = this.ensureClient();
    await this.limiter.acquire(chat.id);
    const peer = await this.guard(() => client.getInputEntity(chat.id));
    const randomId = randomLong();
    this.tracker.registerSend(randomId, chat.id);
    const replyTo = buildReplyTo(replyToId, topicId);

    let result: any;
    try {
      result = await this.guard(() =>
        client.invoke(
          new Api.messages.SendMedia({
            peer,
            media: new Api.InputMediaDocument({ id: inputDocumentOf(sticker) }),
            message: '',
            randomId,
            ...(replyTo ? { replyTo } : {}),
          }),
        ),
      );
    } catch (error) {
      this.tracker.cancelSend(randomId);
      throw error;
    }
    const messageId = extractMessageId(result);
    this.tracker.completeSend(randomId, chat.id, messageId);
    if (messageId > 0) this.rememberMsgChat(messageId, chat);
    return { chatId: chat.id, messageId, randomId, date: Math.floor(nowMs() / 1000) };
  }

  /**
   * 本地表情文件当表情发。
   *
   * 关键在 `attributes`：带上 `DocumentAttributeSticker` 才会被 Telegram 当表情渲染；
   * 视频表情（webm）还要补 `DocumentAttributeVideo(nosound, 512x512)`。
   * 没带属性的话，同样一个 png 只会显示成图片。
   */
  async sendLocalSticker(
    chat: ChatRef,
    filePath: string,
    opts: { emoji?: string; replyToId?: number; topicId?: number } = {},
  ): Promise<SentRef> {
    const client = this.ensureClient();
    if (!existsSync(filePath)) throw new Error(`文件不存在：${filePath}`);
    const ext = extname(filePath).toLowerCase();
    if (!['.png', '.webp', '.tgs', '.webm'].includes(ext)) {
      throw new Error(`本地表情只支持 png / webp / tgs / webm（收到 ${ext || '无扩展名'}）`);
    }

    await this.limiter.acquire(chat.id);
    const peer = await this.guard(() => client.getInputEntity(chat.id));
    const randomId = randomLong();
    this.tracker.registerSend(randomId, chat.id);

    const attributes: any[] = [
      new Api.DocumentAttributeSticker({
        alt: (opts.emoji ?? '').trim(),
        stickerset: new Api.InputStickerSetEmpty(),
      }),
    ];
    if (ext === '.webm') {
      attributes.push(new Api.DocumentAttributeVideo({
        w: 512,
        h: 512,
        duration: 3,
        nosound: true,
        roundMessage: false,
        supportsStreaming: false,
      }));
    }

    const replyTo = buildReplyTo(opts.replyToId, opts.topicId);
    let result: any;
    try {
      result = await this.guard(() =>
        client.sendFile(peer, {
          file: filePath,
          forceDocument: true,
          mimeType: ext === '.webm' ? 'video/webm' : ext === '.tgs' ? 'application/x-tgsticker' : ext === '.webp' ? 'image/webp' : 'image/png',
          attributes,
          supportsStreaming: true,
          ...(replyTo ? { replyTo } : {}),
        }),
      );
    } catch (error) {
      this.tracker.cancelSend(randomId);
      throw error;
    }
    const messageId = Number((result as any)?.id ?? 0);
    this.tracker.completeSend(randomId, chat.id, messageId);
    if (messageId > 0) this.rememberMsgChat(messageId, chat);
    return { chatId: chat.id, messageId, randomId, date: Math.floor(nowMs() / 1000) };
  }

  async faveSticker(sticker: StickerInfo, unfave = false): Promise<void> {
    const client = this.ensureClient();
    await this.guard(() =>
      client.invoke(new Api.messages.FaveSticker({ id: inputDocumentOf(sticker), unfave })),
    );
  }

  /** 已收藏的贴纸。emoji 从 `packs` 里反查（`GetFavedStickers` 的 pack 结构与 stickerSet 一样）。 */
  async favedStickers(): Promise<StickerInfo[]> {
    const client = this.ensureClient();
    const result = (await this.guard(() => client.invoke(new Api.messages.GetFavedStickers({ hash: 0 })))) as any;
    const emojiByDoc = new Map<string, string>();
    for (const pack of result?.packs ?? []) {
      for (const docId of pack?.documents ?? []) {
        emojiByDoc.set(String(docId), String(pack?.emoticon ?? ''));
      }
    }
    const out: StickerInfo[] = [];
    for (const doc of result?.stickers ?? []) {
      const info = toStickerInfo(doc, emojiByDoc.get(String(doc?.id)));
      if (info) out.push(info);
    }
    return out;
  }

  async installStickerSet(shortName: string, archived = false): Promise<void> {
    const client = this.ensureClient();
    const name = shortName.trim();
    if (!name) throw new Error('贴纸包短名为空');
    await this.guard(() =>
      client.invoke(
        new Api.messages.InstallStickerSet({
          stickerset: new Api.InputStickerSetShortName({ shortName: name }),
          archived,
        }),
      ),
    );
  }

  async uninstallStickerSet(shortName: string): Promise<void> {
    const client = this.ensureClient();
    const name = shortName.trim();
    if (!name) throw new Error('贴纸包短名为空');
    await this.guard(() =>
      client.invoke(
        new Api.messages.UninstallStickerSet({
          stickerset: new Api.InputStickerSetShortName({ shortName: name }),
        }),
      ),
    );
  }

  // ── GIF 搜索（@gif 内联机器人）────────────────────────

  private readonly gifCache = new Map<string, { at: number; results: any[] }>();

  /** 走内联机器人 @gif 搜。这就是 Telegram 客户端那个「搜索」面板的后端。 */
  private async inlineGifResults(query: string): Promise<any[]> {
    const client = this.ensureClient();
    const q = query.trim();
    if (!q) throw new Error('GIF 搜索关键词为空');
    const cached = this.gifCache.get(q);
    if (cached && Date.now() - cached.at < 120_000) return cached.results;

    const bot = await this.guard(() => client.getInputEntity('gif'));
    // peer 是必填的「在哪个会话里搜」，用 Saved Messages
    const peer = await this.guard(() => client.getInputEntity('me'));
    const result = (await this.guard(() =>
      client.invoke(new Api.messages.GetInlineBotResults({ bot, peer, query: q, offset: '' })),
    )) as any;

    const usable = ((result?.results ?? []) as any[]).filter((item) => !!item?.document);
    const now = Date.now();
    for (const [key, val] of this.gifCache) {
      if (now - val.at >= 120_000) this.gifCache.delete(key);
    }
    this.gifCache.set(q, { at: now, results: usable });
    while (this.gifCache.size > 50) {
      const oldest = this.gifCache.keys().next().value;
      if (oldest === undefined) break;
      this.gifCache.delete(oldest);
    }
    return usable;
  }

  async searchGifs(query: string): Promise<GifResult[]> {
    const results = await this.inlineGifResults(query);
    return results.map((item, index) => {
      const doc = item.document;
      const video = (doc?.attributes ?? []).find((a: any) => a?.className === 'DocumentAttributeVideo');
      const image = (doc?.attributes ?? []).find((a: any) => a?.className === 'DocumentAttributeImageSize');
      const title = String(item.title ?? item.description ?? '').trim();
      return {
        index,
        title: title || `GIF #${index}`,
        mime: String(doc?.mimeType ?? ''),
        size: Number(doc?.size ?? 0),
        ...(video?.w ? { width: Number(video.w), height: Number(video.h) } : {}),
        ...(!video?.w && image?.w ? { width: Number(image.w), height: Number(image.h) } : {}),
      };
    });
  }

  async sendGif(
    chat: ChatRef,
    query: string,
    index = 0,
    opts: { replyToId?: number; topicId?: number } = {},
  ): Promise<SentRef & { title?: string }> {
    const client = this.ensureClient();
    const results = await this.inlineGifResults(query);
    if (!results.length) throw new Error(`「${query}」没有搜到 GIF`);
    const at = index >= 0 && index < results.length ? index : 0;
    const picked = results[at]!;
    const doc = picked.document;

    await this.limiter.acquire(chat.id);
    const peer = await this.guard(() => client.getInputEntity(chat.id));
    const randomId = randomLong();
    this.tracker.registerSend(randomId, chat.id);
    const replyTo = buildReplyTo(opts.replyToId, opts.topicId);

    let result: any;
    try {
      result = await this.guard(() =>
        client.invoke(
          new Api.messages.SendMedia({
            peer,
            media: new Api.InputMediaDocument({
              id: new Api.InputDocument({
                id: doc.id,
                accessHash: doc.accessHash,
                fileReference: doc.fileReference,
              }),
            }),
            message: '',
            randomId,
            ...(replyTo ? { replyTo } : {}),
          }),
        ),
      );
    } catch (error) {
      this.tracker.cancelSend(randomId);
      throw error;
    }
    const messageId = extractMessageId(result);
    this.tracker.completeSend(randomId, chat.id, messageId);
    if (messageId > 0) this.rememberMsgChat(messageId, chat);
    const title = String(picked.title ?? '').trim();
    return {
      chatId: chat.id,
      messageId,
      randomId,
      date: Math.floor(nowMs() / 1000),
      ...(title ? { title } : {}),
    };
  }

  async installedStickerSets(): Promise<StickerSetRef[]> {
    const client = this.ensureClient();
    const result = (await this.guard(() => client.invoke(new Api.messages.GetAllStickers({ hash: 0 })))) as any;
    const out: StickerSetRef[] = [];
    for (const set of result?.sets ?? []) {
      if (!set?.shortName) continue;
      out.push({
        shortName: String(set.shortName),
        title: String(set.title ?? set.shortName),
        count: Number(set.count ?? 0),
      });
    }
    return out;
  }

  async contacts(): Promise<UserInfo[]> {
    const client = this.ensureClient();
    const result = (await this.guard(() => client.invoke(new Api.contacts.GetContacts({ hash: 0 })))) as any;
    const out: UserInfo[] = [];
    for (const user of result?.users ?? []) {
      const mapped = toUserInfo(user);
      if (mapped) {
        this.rememberUserName(
          mapped.id,
          [mapped.firstName, mapped.lastName].filter(Boolean).join(' ').trim() || mapped.username,
        );
        out.push(mapped);
      }
    }
    return out;
  }

  async userInfo(user: ChatRef): Promise<UserInfo> {
    const client = this.ensureClient();
    const entity = (await this.guard(() => client.getEntity(user.id))) as any;
    const base = toUserInfo(entity);
    if (!base) throw new Error(`拿不到用户 ${user.id} 的资料`);
    this.rememberUserName(
      base.id,
      [base.firstName, base.lastName].filter(Boolean).join(' ').trim() || base.username,
    );

    // 详情能拿就拿，拿不到不影响基础信息
    try {
      const input = new Api.InputUser({ userId: entity.id, accessHash: entity.accessHash });
      const full = (await this.guard(() => client.invoke(new Api.users.GetFullUser({ id: input })))) as any;
      const fullUser = full?.fullUser;
      if (fullUser?.about) base.bio = String(fullUser.about);
      if (fullUser?.commonChatsCount !== undefined) base.commonChatsCount = Number(fullUser.commonChatsCount);
    } catch (error) {
      this.log.debug('用户详情不全（隐私限制）', { userId: user.id, reason: String(error) });
    }
    return base;
  }

  async commonChats(user: ChatRef, limit = 20): Promise<ChatRef[]> {
    const client = this.ensureClient();
    const entity = (await this.guard(() => client.getEntity(user.id))) as any;
    const input = new Api.InputUser({ userId: entity.id, accessHash: entity.accessHash });
    const result = (await this.guard(() =>
      client.invoke(new Api.messages.GetCommonChats({ userId: input, maxId: 0, limit: Math.max(1, Math.min(100, limit)) })),
    )) as any;
    const out: ChatRef[] = [];
    for (const chat of result?.chats ?? []) {
      const mapped = mapEntity(chat);
      if (mapped) out.push({ id: mapped.id, kind: mapped.kind, title: mapped.title });
    }
    return out;
  }

  async addContact(user: ChatRef, opts: { firstName: string; lastName?: string; phone?: string }): Promise<void> {
    const client = this.ensureClient();
    const entity = (await this.guard(() => client.getEntity(user.id))) as any;
    const input = new Api.InputUser({ userId: entity.id, accessHash: entity.accessHash });
    await this.guard(() =>
      client.invoke(
        new Api.contacts.AddContact({
          id: input,
          firstName: opts.firstName.trim() || String(entity.firstName ?? ''),
          lastName: (opts.lastName ?? String(entity.lastName ?? '')).trim(),
          phone: (opts.phone ?? '').trim(),
          addPhonePrivacyException: false,
        }),
      ),
    );
  }

  async deleteContact(user: ChatRef): Promise<void> {
    const client = this.ensureClient();
    const entity = (await this.guard(() => client.getEntity(user.id))) as any;
    const input = new Api.InputUser({ userId: entity.id, accessHash: entity.accessHash });
    await this.guard(() => client.invoke(new Api.contacts.DeleteContacts({ id: [input] })));
  }

  // ── 日常操作：置顶 / 归档 / 收藏 / 反应 / 文件夹 ─────

  async pinMessage(chat: ChatRef, messageId: number, pin = true): Promise<void> {
    const client = this.ensureClient();
    const peer = await this.guard(() => client.getInputEntity(chat.id));
    await this.guard(() =>
      client.invoke(
        new Api.messages.UpdatePinnedMessage({
          peer,
          id: messageId,
          silent: true,
          ...(pin ? {} : { unpin: true }),
        }),
      ),
    );
  }

  async archiveChat(chat: ChatRef, archive = true): Promise<void> {
    const client = this.ensureClient();
    const peer = await this.guard(() => client.getInputEntity(chat.id));
    await this.guard(() =>
      client.invoke(
        new Api.folders.EditPeerFolders({
          folderPeers: [new Api.InputFolderPeer({ peer, folderId: archive ? 1 : 0 })],
        }),
      ),
    );
  }

  /** 转存收藏夹：转发到 Saved Messages。 */
  async saveMessage(chat: ChatRef, messageId: number): Promise<SentRef> {
    const client = this.ensureClient();
    const fromPeer = await this.guard(() => client.getInputEntity(chat.id));
    const toPeer = await this.guard(() => client.getInputEntity('me'));
    const randomId = randomLong();
    const targetChatId = this.selfId > 0 ? this.selfId : chat.id;
    this.tracker.registerSend(randomId, targetChatId);
    let result: any;
    try {
      result = (await this.guard(() =>
        client.invoke(
          new Api.messages.ForwardMessages({
            fromPeer,
            id: [messageId],
            randomId: [randomId],
            toPeer,
          }),
        ),
      )) as any;
    } catch (error) {
      this.tracker.cancelSend(randomId);
      throw error;
    }

    const first = result?.updates?.find?.((item: any) => item?.className === 'UpdateNewMessage')?.message;
    const messageIdOut = Number(first?.id ?? 0);
    this.tracker.completeSend(randomId, targetChatId, messageIdOut);
    return { chatId: targetChatId, messageId: messageIdOut, randomId, date: Math.floor(nowMs() / 1000) };
  }

  async messageReactions(chat: ChatRef, messageId: number): Promise<ReactionEntry[]> {
    const client = this.ensureClient();
    const peer = await this.guard(() => client.getInputEntity(chat.id));
    const result = (await this.guard(() =>
      client.invoke(
        new Api.messages.GetMessageReactionsList({ peer, id: messageId, offset: '', limit: 100 }),
      ),
    )) as any;

    const names = new Map<number, string>();
    for (const user of result?.users ?? []) {
      const id = Number(user?.id ?? 0);
      if (!id) continue;
      const name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim()
        || (user.username ? String(user.username) : String(id));
      names.set(id, name);
      this.rememberUserName(id, name);
    }

    const out: ReactionEntry[] = [];
    for (const item of result?.reactions ?? []) {
      const reaction = item?.reaction;
      const emoji = String(reaction?.emoticon ?? reaction?.documentId ?? '').trim();
      if (!emoji) continue;
      const peerId = item?.peerId;
      const userId = Number(peerId?.userId ?? 0);
      out.push({
        emoji,
        userId,
        ...(names.get(userId) ? { name: names.get(userId)! } : {}),
      });
    }
    return out;
  }

  async folders(): Promise<FolderInfo[]> {
    const client = this.ensureClient();
    const result = (await this.guard(() => client.invoke(new Api.messages.GetDialogFilters()))) as any;
    const out: FolderInfo[] = [];
    const list = Array.isArray(result) ? result : result?.filters ?? [];
    for (const filter of list) {
      const id = Number(filter?.id ?? 0);
      if (!id) continue; // DialogFilterDefault 没有 id
      const title = String(filter?.title?.text ?? filter?.title ?? '').trim();
      out.push({ id, title: title || `文件夹 ${id}` });
    }
    return out;
  }

  async blockUser(user: ChatRef): Promise<void> {
    const client = this.ensureClient();
    const peer = await this.guard(() => client.getInputEntity(user.id));
    await this.guard(() => client.invoke(new Api.contacts.Block({ id: peer })));
  }

  async unblockUser(user: ChatRef): Promise<void> {
    const client = this.ensureClient();
    const peer = await this.guard(() => client.getInputEntity(user.id));
    await this.guard(() => client.invoke(new Api.contacts.Unblock({ id: peer })));
  }

  async blockedUsers(limit = 100): Promise<UserInfo[]> {
    const client = this.ensureClient();
    const result = (await this.guard(() =>
      client.invoke(new Api.contacts.GetBlocked({ offset: 0, limit: Math.max(1, Math.min(500, limit)) })),
    )) as any;
    const out: UserInfo[] = [];
    for (const user of result?.users ?? []) {
      const mapped = toUserInfo(user);
      if (mapped) out.push(mapped);
    }
    return out;
  }

  /**
   * 静音 / 取消静音。
   * Telegram 用 `muteUntil`（unix 秒）表达：0 = 取消，2^31-1 = 永久。
   */
  async muteChat(chat: ChatRef, minutes: number): Promise<number> {
    const client = this.ensureClient();
    const peer = await this.guard(() => client.getInputEntity(chat.id));
    const muteUntil = muteUntilOf(minutes);
    await this.guard(() =>
      client.invoke(
        new Api.account.UpdateNotifySettings({
          peer: new Api.InputNotifyPeer({ peer }),
          settings: new Api.InputPeerNotifySettings({ muteUntil }),
        }),
      ),
    );
    return muteUntil;
  }
}

// ---------------------------------------------------------------------------
// TL 对象 → 领域类型（只在这里做，业务层不接触 Api.*）
// ---------------------------------------------------------------------------

function toBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  const anyValue = value as { toString?: () => string } | null;
  try {
    return BigInt(anyValue?.toString?.() ?? '0');
  } catch {
    return 0n;
  }
}

function toAccount(user: any): AccountInfo {
  return {
    id: Number(user?.id ?? 0),
    ...(user?.username ? { username: String(user.username) } : {}),
    ...(user?.firstName ? { firstName: String(user.firstName) } : {}),
    ...(user?.lastName ? { lastName: String(user.lastName) } : {}),
  };
}

/** 从 `messages.sendMessage` 的返回里挖出 message id。 */
export function extractMessageId(result: any): number {
  if (!result) return 0;
  if (result.className === 'UpdateShortSentMessage') return Number(result.id) || 0;
  if (Array.isArray(result.updates)) {
    for (const update of result.updates) {
      if (update?.className === 'UpdateMessageID') return Number(update.id) || 0;
      const cls = update?.className;
      if ((cls === 'UpdateNewMessage' || cls === 'UpdateNewChannelMessage') && update.message?.out) {
        return Number(update.message.id) || 0;
      }
    }
  }
  return 0;
}

/** 把 peer 归一化成有符号 chat id（channel/supergroup = -100xxxx，group = -xxx）。 */
export function peerIdOf(raw: any): { id: number; kind: Msg['chatKind'] } {
  const peer = raw?.peerId;
  const className = String(peer?.className ?? '');
  let id = 0;
  try {
    const normalized = utilsApi?.getPeerId?.(peer);
    if (normalized !== undefined && normalized !== null) id = Number(normalized);
  } catch {
    id = 0;
  }
  if (!Number.isFinite(id) || id === 0) {
    if (raw?.chatId !== undefined) id = Number(raw.chatId);
    else if (raw?.senderId !== undefined) id = Number(raw.senderId);
  }
  let kind: Msg['chatKind'];
  if (className === 'PeerUser') {
    kind = 'user';
  } else if (className === 'PeerChat') {
    kind = 'group';
  } else if (className === 'PeerChannel') {
    // 超级群与广播频道都用 PeerChannel：优先看附带实体 megagroup，其次看消息标志（频道帖 post=true，超级群消息有发言人且 post!=true）
    if (raw?.chat?.className === 'Channel') {
      kind = raw.chat.megagroup === true ? 'group' : 'channel';
    } else if (raw?.post === true) {
      kind = 'channel';
    } else if (raw?.fromId || raw?.senderId !== undefined) {
      kind = 'group';
    } else {
      kind = 'channel';
    }
  } else {
    kind = id < 0 ? 'group' : 'user';
  }
  return { id, kind };
}

const RESERVED_TME_ROUTES = new Set([
  'joinchat', 'addstickers', 'addemoji', 'addtheme', 'addlist', 'proxy', 'socks',
  'share', 'iv', 'c', 's', 'nft', 'giftcode', 'boost', 'confirmphone', 'contact',
]);

/** 从 `@name` / `t.me/name` / `https://t.me/name` / `tg://resolve?domain=name` 里取用户名。 */
export function usernameFrom(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  const direct = /^@([a-zA-Z][\w\d_]{2,})$/.exec(value);
  if (direct?.[1]) return direct[1];
  const link = /(?:t\.me|telegram\.me|telegram\.dog)\/([a-zA-Z][\w\d_]{2,})/i.exec(value);
  if (link?.[1] && !RESERVED_TME_ROUTES.has(link[1].toLowerCase())) return link[1];
  const tg = /[?&]domain=([a-zA-Z][\w\d_]{2,})/i.exec(value);
  if (tg?.[1] && !RESERVED_TME_ROUTES.has(tg[1].toLowerCase())) return tg[1];
  return null;
}

/** 按 teleproto Utils.getPeerId 规则拼接 `-100` 频道/超级群标记 ID（兼容 9 位老频道与 10+ 位新频道）。 */
export function markChannelId(rawId: number): number {
  return Number(`-100${Math.abs(Math.trunc(rawId))}`);
}

/** -100 前缀（且后面非 0 开头）= supergroup 或 channel，与 teleproto Utils.resolveId 对齐。 */
export function isChannelId(id: number): boolean {
  return /^-100[^0]\d*$/.test(String(id));
}

/** TL Document → 贴纸引用。id/accessHash 是 BigInteger，统一转 native bigint；fileReference 统一 Buffer 化。 */
export function toStickerInfo(doc: any, emoji?: string): StickerInfo | null {
  if (!doc?.id) return null;
  try {
    return {
      id: BigInt(String(doc.id)),
      accessHash: BigInt(String(doc.accessHash ?? 0)),
      fileReference: doc.fileReference ? Buffer.from(doc.fileReference) : Buffer.alloc(0),
      ...(emoji ? { emoji } : {}),
      mime: String(doc.mimeType ?? ''),
    };
  } catch {
    return null;
  }
}

/** 发送/收藏时需要 InputDocument（teleproto 序列化 bytes 字段要求 Buffer）。 */
export function inputDocumentOf(sticker: StickerInfo): any {
  return new Api.InputDocument({
    id: sticker.id,
    accessHash: sticker.accessHash,
    fileReference: Buffer.isBuffer(sticker.fileReference)
      ? sticker.fileReference
      : Buffer.from(sticker.fileReference ?? []),
  });
}

/**
 * 从包里挑一个贴纸：优先按 emoji 精确匹配，其次按序号（0 起）。
 * 序号越界时退回第一个——但会在回执里说明，不假装用户要的就是这个。
 */
export function pickSticker(
  stickers: readonly StickerInfo[],
  opts: { index?: number; emoji?: string } = {},
): { sticker: StickerInfo; note?: string } | null {
  if (!stickers.length) return null;
  const emoji = (opts.emoji ?? '').trim();
  if (emoji) {
    const matched = stickers.filter((s) => s.emoji === emoji);
    if (matched.length) return { sticker: matched[0]! };
  }
  const index = Number.isFinite(opts.index) ? Number(opts.index) : 0;
  if (index >= 0 && index < stickers.length) return { sticker: stickers[index]! };
  return {
    sticker: stickers[0]!,
    note: `序号 ${index} 超出范围（共 ${stickers.length} 个），已改用第 1 个`,
  };
}

/** 静音分钟数 → Telegram 的 `muteUntil`（unix 秒）。0=取消，-1=永久。 */
export function muteUntilOf(minutes: number, now = Date.now()): number {
  if (!Number.isFinite(minutes) || minutes === 0) return 0;
  if (minutes < 0) return 2147483647; // 2^31-1 = forever
  return Math.floor(now / 1000) + Math.round(minutes * 60);
}

/**
 * 下载失败要不要重试。
 *
 * 网络抖动、超时、连接被重置 → 值得再试一次；
 * 文件引用过期、消息不存在、私有频道 → 重试一百次也没用，直接报错。
 */
export function shouldRetryDownload(message: string): boolean {
  const m = (message || '').toUpperCase();
  if (/FILE_REFERENCE_(EXPIRED|INVALID)|MESSAGE_ID_INVALID|MEDIA_EMPTY|CHANNEL_PRIVATE|USER_BANNED/.test(m)) {
    return false;
  }
  return /TIMEOUT|TIMED OUT|CONNECTION|NETWORK|ECONNRESET|EPIPE|RPC_CALL_FAIL|INTERNAL|FLOOD_WAIT|DOWNLOAD/.test(m);
}

/** `"a.jpg, b.jpg"` / 换行 / 数组 → 去重后的路径列表（最多 10 个，Telegram 相册上限）。 */
export function albumPaths(input: unknown): string[] {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(/[\n,;]+/);
  const out: string[] = [];
  for (const item of raw) {
    const value = String(item ?? '').trim().replace(/^["']|["']$/g, '');
    if (!value || out.includes(value)) continue;
    out.push(value);
  }
  return out.slice(0, 10);
}

/**
 * 把用户/模型给的东西规整成 Telegram 能接受的贴纸包短名。
 *
 * 短名只能是 `[A-Za-z0-9_]`——中文标题、显示名、群名都不是短名，硬发会得到
 * `STICKERSET_INVALID`。这里提前拦下来，并说清楚怎么拿到真短名。
 */
export function normalizeStickerShortName(raw: string): { ok: true; shortName: string } | { ok: false; reason: string } {
  const text = (raw ?? '').trim();
  if (!text) return { ok: false, reason: '短名为空' };

  const fromLink = /addstickers\/([A-Za-z0-9_]+)/i.exec(text)?.[1];
  const value = (fromLink ?? text.replace(/^@/, '')).trim();
  if (!value) return { ok: false, reason: `没从「${text}」里解析出短名` };

  if (!/^[A-Za-z0-9_]+$/.test(value)) {
    return {
      ok: false,
      reason: `「${text}」不是短名：Telegram 短名只能是英文字母/数字/下划线（例：HotCherry）。`
        + '中文标题和搜索词都不行——先用 telegram_search_stickers 搜到括号里的短名，'
        + '或直接粘 t.me/addstickers/… 链接。',
    };
  }
  return { ok: true, shortName: value };
}

/** TL User → UserInfo。没有 id 的返回 null。 */
export function toUserInfo(user: any): UserInfo | null {
  const id = Number(user?.id ?? 0);
  if (!Number.isFinite(id) || id === 0) return null;
  return {
    id,
    ...(user?.username ? { username: String(user.username) } : {}),
    ...(user?.firstName ? { firstName: String(user.firstName) } : {}),
    ...(user?.lastName ? { lastName: String(user.lastName) } : {}),
    ...(user?.phone ? { phone: String(user.phone) } : {}),
    ...(user?.bot ? { bot: true } : {}),
  };
}

/** 群成员：把 GramJS 挂在 user 上的 `participant` 也读出来判管理员。 */
export function toMember(user: any): MemberInfo | null {
  const id = Number(user?.id ?? 0);
  if (!Number.isFinite(id) || id === 0) return null;
  const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim()
    || (user?.username ? String(user.username) : '')
    || String(id);
  const participantClass = String(user?.participant?.className ?? '');
  return {
    id,
    name,
    ...(user?.username ? { username: String(user.username) } : {}),
    ...(user?.bot ? { bot: true } : {}),
    ...(/Admin|Creator/i.test(participantClass) ? { admin: true } : {}),
  };
}

/** TL 实体（User / Chat / Channel）→ 归一化会话。id 规则与 messages 里保持一致。 */
export function mapEntity(entity: any): { id: number; kind: ChatKind; title: string; username?: string; bot?: boolean } | null {
  const cls = String(entity?.className ?? '');
  const rawId = Number(entity?.id ?? 0);
  if (!Number.isFinite(rawId) || rawId === 0) return null;

  if (cls === 'User') {
    const name = [entity.firstName, entity.lastName].filter(Boolean).join(' ').trim()
      || (entity.username ? String(entity.username) : '')
      || String(rawId);
    return {
      id: rawId,
      kind: 'user',
      title: entity.self ? `${name}（我自己）` : name,
      ...(entity.username ? { username: String(entity.username) } : {}),
      ...(entity.bot ? { bot: true } : {}),
    };
  }
  if (cls === 'Chat') {
    // 老式群：id 取负
    return { id: -rawId, kind: 'group', title: String(entity.title ?? rawId) };
  }
  if (cls === 'Channel') {
    // 超级群与广播频道都用 -100 字符串前缀（与 teleproto Utils.getPeerId 严格一致，兼容 9 位老频道）
    return {
      id: markChannelId(rawId),
      kind: entity.megagroup ? 'group' : 'channel',
      title: String(entity.title ?? rawId),
      ...(entity.username ? { username: String(entity.username) } : {}),
    };
  }
  return null;
}

/** 媒体落盘用的文件名：`tg-<消息id>-<kind>.<ext>`，只保留安全字符。 */
export function mediaFileName(info: MediaInfo, messageId: number): string {
  const ext = info.mime ? extForMime(info.mime) : '';
  const base = `tg-${messageId}-${info.kind}`.replace(/[^\w.-]+/g, '_');
  return ext ? `${base}.${ext}` : base;
}

export function extForMime(mime: string): string {
  const m = mime.toLowerCase();
  // 有些客户端会把 JPEG 写成 image/jpg，光看 'jpeg' 会漏掉
  if (m.includes('jpeg') || m.endsWith('/jpg')) return 'jpg';
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  if (m.includes('audio/mp4') || m.includes('m4a')) return 'm4a';
  if (m.includes('mp4')) return 'mp4';
  if (m.includes('webm')) return 'webm';
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('opus')) return 'opus';
  if (m.includes('wav')) return 'wav';
  if (m.includes('flac')) return 'flac';
  if (m.includes('aac')) return 'aac';
  if (m.includes('mpeg')) return 'mp3';
  if (m.includes('audio')) return 'audio';
  if (m.includes('pdf')) return 'pdf';
  if (m.includes('zip')) return 'zip';
  if (m.includes('text')) return 'txt';
  return '';
}

/** 人类可读的体积，回执里用。 */
export function humanBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, '')} ${units[unit]}`;
}
function mediaOf(raw: any): MediaInfo | undefined {
  const media = raw?.media;
  if (!media) return undefined;
  const className = String(media.className ?? '');
  if (className === 'MessageMediaPhoto') return { kind: 'photo' };
  if (className === 'MessageMediaWebPage' || className === 'MessageMediaEmpty') return undefined;

  // 非文件的几种：投票、联系人、位置、网页预览——都带上可读的正文，别只给个 other
  if (className === 'MessageMediaPoll') {
    const question = media.poll?.question;
    const text = typeof question === 'string' ? question : String(question?.text ?? '');
    return { kind: 'other', fileName: text ? '投票：' + text : '投票' };
  }
  if (className === 'MessageMediaContact') {
    const name = [media.firstName, media.lastName].filter(Boolean).join(' ').trim();
    const phone = media.phoneNumber ? String(media.phoneNumber) : '';
    return { kind: 'other', fileName: '联系人：' + (name || phone || '未知') };
  }
  if (className === 'MessageMediaGeo' || className === 'MessageMediaGeoLive') {
    const lat = media.geo?.lat;
    const lng = media.geo?.long;
    const coords = lat !== undefined && lng !== undefined ? Number(lat).toFixed(4) + ',' + Number(lng).toFixed(4) : '';
    return { kind: 'other', fileName: '位置：' + coords };
  }
  if (className !== 'MessageMediaDocument') return { kind: 'other' };

  const doc = media.document;
  const attrs: any[] = Array.isArray(doc?.attributes) ? doc.attributes : [];
  const has = (name: string): any => attrs.find((a) => a?.className === name);
  const video = has('DocumentAttributeVideo');
  const audio = has('DocumentAttributeAudio');
  const sticker = has('DocumentAttributeSticker');
  const animated = has('DocumentAttributeAnimated');
  const fileNameAttr = has('DocumentAttributeFilename');

  const kind: MediaInfo['kind'] = sticker
    ? 'sticker'
    : animated
      ? 'gif'
      : video
        ? 'video'
        : audio
          ? audio.voice
            ? 'voice'
            : 'audio'
          : 'document';

  // 音频/视频/语音的秒数：语音条和歌都要能看出多长
  const durationSec = audio?.duration !== undefined
    ? Number(audio.duration)
    : video?.duration !== undefined
      ? Math.round(Number(video.duration))
      : undefined;
  const emoji = sticker?.alt ? String(sticker.alt) : undefined;
  const performerTitle = [audio?.performer, audio?.title].filter(Boolean).join(' - ');

  return {
    kind,
    ...(doc?.mimeType ? { mime: String(doc.mimeType) } : {}),
    ...(doc?.size !== undefined ? { size: Number(doc.size) } : {}),
    ...(fileNameAttr?.fileName ? { fileName: String(fileNameAttr.fileName) } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(video?.w !== undefined ? { width: Number(video.w) } : {}),
    ...(video?.h !== undefined ? { height: Number(video.h) } : {}),
    ...(emoji ? { emoji } : {}),
    ...(performerTitle ? { title: performerTitle } : {}),
  };
}

/** 转发来源的可读名字（拿不到就不给）。 */
export function forwardedFrom(raw: any): string | undefined {
  const fwd = raw?.fwdFrom;
  if (!fwd) return undefined;
  const fromName = fwd.fromName;
  if (fromName) {
    const title = typeof fromName === 'string' ? fromName : String(fromName?.title ?? fromName?.firstName ?? '');
    if (title) return title;
  }
  if (fwd.fromId) {
    const id = Number(fwd.fromId.userId ?? fwd.fromId.channelId ?? fwd.fromId.chatId ?? 0);
    if (id) return '#' + id;
  }
  return undefined;
}

/** 这条消息是否 @ 了某个用户（按 entity 判定；文本 @用户名 作兜底）。 */
export function mentionsUser(raw: any, selfId: number, selfUsername?: string): boolean {
  const entities = raw?.entities ?? [];
  for (const entity of entities) {
    const cls = String(entity?.className ?? '');
    if (cls === 'MessageEntityMentionName' || cls === 'InputMessageEntityMentionName') {
      const uid = Number(entity?.userId ?? 0);
      if (uid > 0 && uid === selfId) return true;
    }
  }
  // 兜底：文本里出现 @本账号用户名（部分客户端不带 entity）；用词边界避免 @alice 误命中 @alice_bot / a@alice.com
  if (selfUsername) {
    const escaped = selfUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^\\w.])@${escaped}(?=$|[^\\w])`, 'i');
    if (re.test(String(raw?.message ?? ''))) return true;
  }
  return false;
}

/** 构造 MTProto InputReplyToMessage（发到话题但不引用具体消息时 replyToMsgId 等于 topicId）。 */
function buildReplyTo(replyToId?: number, topicId?: number): any | undefined {
  const replyId = replyToId && Number.isFinite(replyToId) && replyToId > 0 ? Math.floor(replyToId) : undefined;
  const topId = topicId && Number.isFinite(topicId) && topicId > 0 ? Math.floor(topicId) : undefined;
  if (!replyId && !topId) return undefined;
  return new Api.InputReplyToMessage({
    replyToMsgId: replyId ?? topId!,
    ...(topId ? { topMsgId: topId } : {}),
  });
}

/** 根据发送类型构造对应的 Telegram 输入状态动作。 */
function buildChatAction(action: ChatActionKind = 'typing'): any {
  switch (action) {
    case 'record_voice':
      return new Api.SendMessageRecordAudioAction();
    case 'upload_photo':
      return new Api.SendMessageUploadPhotoAction({ progress: 0 });
    case 'upload_video':
      return new Api.SendMessageUploadVideoAction({ progress: 0 });
    case 'upload_document':
      return new Api.SendMessageUploadDocumentAction({ progress: 0 });
    case 'choose_sticker':
      return new Api.SendMessageChooseStickerAction();
    case 'typing':
    default:
      return new Api.SendMessageTypingAction();
  }
}

/** 把 getInputEntity 返回的 InputPeerUser 转为 InputMessageEntityMentionName 要求的 InputUser（绝不放行 InputUserEmpty）。 */
function toInputUser(inputPeer: any): any | null {
  if (!inputPeer || typeof inputPeer !== 'object') return null;
  try {
    const converted = utilsApi?.getInputUser?.(inputPeer);
    if (converted && converted.className !== 'InputUserEmpty') return converted;
  } catch {
    // 走下方字段兜底
  }
  if (inputPeer.className === 'InputUser' || inputPeer.className === 'InputUserSelf') return inputPeer;
  if (inputPeer.className === 'InputPeerSelf') return new Api.InputUserSelf();
  if (inputPeer.className === 'InputPeerUser' && inputPeer.userId !== undefined && inputPeer.accessHash !== undefined) {
    return new Api.InputUser({ userId: inputPeer.userId, accessHash: inputPeer.accessHash });
  }
  return null;
}

function safeUnlink(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // 忽略
  }
}

/**
 * 从 MessageMedia 中挑选一个安全可下载的缩略图条目。
 * 排除 PhotoPathSize（矢量轮廓）与 PhotoSizeEmpty，并校验尺寸不超过 MAX_THUMB_BYTES；
 * 没有可用缩略图返回 null，彻底杜绝 teleproto 退回整文件下载到内存引发 OOM。
 */
export function pickSafeThumb(media: any): any | null {
  const candidates: any[] = [];
  if (media?.className === 'MessageMediaDocument' && Array.isArray(media.document?.thumbs)) {
    candidates.push(...media.document.thumbs);
  } else if (media?.className === 'MessageMediaPhoto' && Array.isArray(media.photo?.sizes)) {
    candidates.push(...media.photo.sizes);
  } else {
    return null;
  }
  const usable = candidates.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    const cls = String(item.className ?? '');
    if (cls === 'PhotoSizeEmpty' || cls === 'PhotoPathSize' || cls === 'VideoSize') return false;
    const size = Number(item.size ?? (Array.isArray(item.sizes) ? item.sizes[item.sizes.length - 1] : 0) ?? 0);
    if (Number.isFinite(size) && size > MAX_THUMB_BYTES) return false;
    return typeof item.type === 'string' && item.type.length > 0;
  });
  if (!usable.length) return null;
  // 优先选带清晰预览的非 PhotoStrippedSize，其次任意可用缩略图
  return usable.find((item) => item.className !== 'PhotoStrippedSize') ?? usable[0]!;
}

/** 从 User / Chat / Channel 实体提取可读显示名。 */
function entityDisplayName(entity: any): string | undefined {
  if (!entity || typeof entity !== 'object') return undefined;
  const full = [entity.firstName, entity.lastName].filter(Boolean).join(' ').trim();
  if (full) return full;
  if (typeof entity.title === 'string' && entity.title.trim()) return entity.title.trim();
  if (typeof entity.username === 'string' && entity.username.trim()) return entity.username.trim();
  return undefined;
}

const AUDIO_EXT_MIME: Record<string, string> = {
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.weba': 'audio/webm',
};

/** 判断并补全音频 MIME（Telegram 语音条默认 audio/ogg）。 */
function inferAudioMime(mime?: string, filePath?: string): string | null {
  const clean = (mime ?? '').trim().toLowerCase().split(';')[0] ?? '';
  if (clean.startsWith('audio/')) {
    return clean === 'audio/opus' ? 'audio/ogg' : clean;
  }
  if (filePath) {
    const byExt = AUDIO_EXT_MIME[extname(filePath).toLowerCase()];
    if (byExt) return byExt;
  }
  return null;
}

export function toMsg(raw: any, names?: ReadonlyMap<number, string>): Msg {
  const { id, kind } = peerIdOf(raw);
  const messageId = Number(raw?.id ?? 0);
  if (!Number.isFinite(messageId) || messageId <= 0) throw new Error('消息缺少 id');
  const replyTo = raw?.replyTo;
  // Telegram TL 的 MessageReplyHeader 中 forumTopic 是 boolean，顶层发在话题里的消息把话题 id 放在 replyToMsgId 且无 replyToTopId；
  // 区分「仅归属话题」与「真正引用某条消息」，避免把每条论坛话题消息都误当成引用回复。
  const isForum = replyTo?.forumTopic === true;
  const topId = replyTo?.replyToTopId ? Number(replyTo.replyToTopId) : undefined;
  const rawReplyId = replyTo?.replyToMsgId ? Number(replyTo.replyToMsgId) : undefined;
  const topicId = topId ?? (replyTo?.forumTopicId ? Number(replyTo.forumTopicId) : undefined) ?? (isForum ? rawReplyId : undefined);
  const replyToId = isForum && !topId ? undefined : rawReplyId;
  const media = mediaOf(raw);
  const senderId = raw?.senderId !== undefined ? Number(raw.senderId) : undefined;
  const senderName = entityDisplayName(raw?.sender ?? raw?._sender)
    ?? (senderId !== undefined ? names?.get(senderId) : undefined);
  return {
    chatId: id,
    chatKind: kind,
    id: messageId,
    date: Number(raw?.date ?? 0),
    text: String(raw?.message ?? ''),
    ...(senderId !== undefined ? { senderId } : {}),
    ...(senderName ? { senderName } : {}),
    out: raw?.out === true,
    ...(replyToId ? { replyToId } : {}),
    ...(topicId ? { topicId } : {}),
    ...(media ? { media } : {}),
    ...(raw?.editDate ? { edited: true } : {}),
    ...(forwardedFrom(raw) ? { forwardedFrom: forwardedFrom(raw) } : {}),
    ...(reactionSummary(raw) ? { reactions: reactionSummary(raw) } : {}),
  };
}

/**
 * Telegram World 主体。
 *
 * 职责边界：
 *  - 把 MTProto 更新变成 Coopanion 事件（`telegram.message` / `telegram.self`）
 *  - 把 Agent 的工具调用转给 `MtprotoPort` 实现
 *  - 管住生命周期：单连接、双开锁、会话失效即停
 * 不碰人格、记忆、模型——那些都在 Core 与 Persona 里。
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  EventEnvelope,
  IncompleteTurnContext,
  Logger,
  OutputTap,
  RunPhase,
  StoragePart,
  ToolDef,
  World,
  WorldHost,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import type { WorldContext } from 'cortico/world.ts';

import { Approvals, classifyOwnerReply, parseApprovalCommand, renderApprovals, type ApprovalRequest, type GuardPolicy, type OwnerReply, type RiskKind } from './approval.ts';
import { enabledIds, telegramConfigGroup, telegramDefaults, type TelegramConfigSection } from './config.ts';
import { AuthMachine } from './mtproto/auth.ts';
import { MtprotoClient } from './mtproto/client.ts';
import { credentialFingerprint, describeCredentials, resolveCredentials, type Credentials } from './mtproto/credentials.ts';
import { ensureLib, libInfo, libLoadError, libReady, LIB_MISSING_HINT } from './mtproto/lib.ts';
import { GAP_CHECK_INTERVAL_MS, selectFreshMessages } from './inbound/catchup.ts';
import { formatQuoteMark } from './inbound/quote.ts';
import { formatFlags, formatMedia, formatReactions } from './inbound/render.ts';
import { AutoRescueTracker, type RescueCandidate } from './inbound/rescue.ts';
import { DEFAULT_GROUP_TRIGGER, shouldWakeForGroup, type GroupTriggerMode } from './inbound/trigger.ts';
import { DepsInstaller, probeDeps, resolvePackageRoot } from './deps.ts';
import { NotifyGate } from './owner.ts';
import { AuditLog } from './audit.ts';
import { hardenFilesAcl } from './mtproto/acl.ts';
import { peerFloodAllows } from './mtproto/errors.ts';
import { actionForLocalSticker, decidePolicy, type ActionKind, type FilePolicy, type Verdict } from './policy.ts';
import { applyBehaviorPatch, behaviorFields, behaviorValues } from './settings.ts';
import { StickerTagStore, describeTag } from './stickers/tags.ts';

/** 模型真正能「看」的图片格式（tgs / webm 看不了）。 */
const VIEWABLE_STICKER = /\.(png|jpe?g|webp|gif)$/i;
import { cacheStats, clearMediaDir, humanSize, pruneMediaDir } from './media/cache.ts';
import { composeMergedMeta, composeMergedText, shouldBuffer, shouldFlush } from './inbound/merge.ts';
import type { MergePolicy } from './inbound/merge.ts';
import { isChannelId, normalizeStickerShortName, pickSticker } from './mtproto/client.ts';
import { isBlobHandle, resolveLocalFile, storeBlob } from './media/source.ts';
import { ffmpegAvailable, isAudioFilePath } from './media/voice.ts';
import type { AuthStatus, ChatActionKind, ChatRef, ConnectionState, Msg, ReactionUpdate, SentRef } from './mtproto/port.ts';
import { InstanceLock, SessionStore, StateStore } from './mtproto/session-store.ts';
import {
  KIND_HINT,
  isLocalStickerUsable,
  localStickerForm,
  stickerMime,
  KIND_LABEL,
  RESOURCE_KINDS,
  ResourceIndex,
  describeResource,
  inspectAll,
  isPathInside,
  kindOfFile,
  realPathPrefix,
  resolveForSend,
  resolveWithinRoots,
  type SendPathPolicy,
  scanRecent,
  type ResourceDirs,
  type ResourceFile,
  type ResourceKind,
} from './resources.ts';
import { checkResourceDir, dirSizeHint } from './resources-guard.ts';
import { TELEGRAM_TOOL_DECLS, createTools, selectActiveTools, withAudit, type OpOutcome } from './tools.ts';
import { createPanel, type PanelDeps, type PanelStatus } from './webui/server.ts';

const ENV_PROMPT_PATH = fileURLToPath(new URL('./prompt/ENV_PROMPT.md', import.meta.url));

const NOOP_LOG: Logger = {
  info() {}, warn() {}, error() {}, debug() {},
  child() { return NOOP_LOG; },
};

/** 去重窗口：同一 (chatId, messageId) 在 10 分钟内只处理一次。 */
const DEDUPE_TTL_MS = 10 * 60_000;
const DEDUPE_MAX = 4096;

export class TelegramWorld implements World {
  readonly id = 'telegram';

  private host?: WorldHost;
  private log: Logger = NOOP_LOG;
  private client?: MtprotoClient;
  private auth?: AuthMachine;
  private credentials?: Credentials;
  private readonly sessionStore: SessionStore;
  private readonly stateStore: StateStore;
  private readonly lock: InstanceLock;
  private readonly seen = new Map<string, number>();
  private readonly approvals: Approvals;
  private readonly resourceIndex: ResourceIndex;
  private readonly stickerTags: StickerTagStore;
  private readonly depsInstaller: DepsInstaller;
  private readonly notifyGate = new NotifyGate();
  /** 方案 4：代码级硬兜底状态机（纯 TG 唤醒且漏调工具直接吐正文时，自动补发回原 TG 会话）。 */
  private readonly rescue = new AutoRescueTracker('telegram');
  /** S-11：审计日志（默认关，见 cfg.auditLog）。 */
  private readonly audit: AuditLog;
  /** 真正的扩展包根目录（不是 ctx.packageDir）。 */
  private readonly packageRoot: string;
  private lastError?: string;
  private needsRestart = false;
  private stopping = false;

  constructor(private readonly ctx: WorldContext<TelegramConfigSection>) {
    this.sessionStore = new SessionStore(ctx.dataDir);
    this.stateStore = new StateStore(this.sessionStore.paths);
    // 审批有效期跟随配置（分钟 → 毫秒），以前是写死 5 分钟
    this.approvals = new Approvals({ ttlMs: Math.max(1, Number(this.cfg.approvalTtlMinutes) || 5) * 60_000 });
    this.lock = new InstanceLock(this.sessionStore.paths);
    this.audit = new AuditLog(join(this.sessionStore.paths.dir, 'audit.jsonl'), this.cfg.auditLog === true);
    this.resourceIndex = new ResourceIndex(join(this.sessionStore.paths.dir, 'resources.json'));
    this.stickerTags = new StickerTagStore(ctx.dataDir);
    // 部署态 ctx.packageDir 是 botDir（不含 node_modules），从模块位置反推真实包根
    this.packageRoot = resolvePackageRoot(import.meta.url, ctx.packageDir);
    this.depsInstaller = new DepsInstaller(this.packageRoot);
  }

  /**
   * 配置读取一律走这里。
   *
   * 部署里已有的 `worlds.telegram` 段是旧版写下的（只有 gatewayUrl 那几个键），
   * 框架不会补新键——所以必须和 `defaults()` 合并，否则 `watchSelf` 是 undefined，
   * 会被误判成 echo（自己跟自己聊起来）。
   */
  private get cfg(): TelegramConfigSection {
    const base = telegramDefaults();
    const raw = (this.ctx.cfg ?? {}) as Partial<TelegramConfigSection>;
    return {
      ...base,
      ...raw,
      guard: { ...base.guard, ...(raw.guard ?? {}) },
      resources: { ...base.resources, ...(raw.resources ?? {}) },
      preferences: { ...base.preferences, ...(raw.preferences ?? {}) },
      rateLimit: { ...base.rateLimit, ...(raw.rateLimit ?? {}) },
      transport: { ...base.transport, ...(raw.transport ?? {}) },
      allowUsers: Array.isArray(raw.allowUsers) ? raw.allowUsers : [],
      allowChats: Array.isArray(raw.allowChats) ? raw.allowChats : [],
    };
  }

  // ── 生命周期 ──────────────────────────────────────────

  async start(host: WorldHost): Promise<void> {
    this.stopping = false;
    this.lastError = undefined;
    this.host = host;
    this.log = host.log.child('telegram');
    this.rescue.syncCursor(this.readLatestCursor());

    const held = this.lock.acquire();
    if (held) {
      throw new Error(
        `另一个 Coopanion 实例正在使用这条会话（pid ${held.pid}）。双开会让 Telegram 作废本连接的授权，已拒绝启动。`,
      );
    }

    try {
      // S-09：启动时顺手加固会话文件的 ACL（Windows 上 chmod 不生效）
      void this.hardenSecretFiles();

      const cfg = this.cfg;
      // 依赖是懒加载的：这里先探一次。缺依赖时不抛死——面板要能打开，
      // 用户才有地方点「一键安装依赖」。
      try {
        await ensureLib();
      } catch {
        this.lastError = LIB_MISSING_HINT;
        this.log.warn('MTProto 依赖未就绪，先停在待安装状态', { reason: libLoadError() ?? '' });
        return;
      }
      this.audit.setEnabled(cfg.auditLog === true);
      const resolved = resolveCredentials({
        apiId: cfg.apiId,
        apiHash: cfg.apiHash,
        env: (name) => this.ctx.secret(name) || process.env[name],
      });
      if (!resolved.ok) {
        throw new Error(`${resolved.error}${resolved.detail ? `：${resolved.detail}` : ''}`);
      }
      this.credentials = resolved.value;

      this.client = new MtprotoClient({
        credentials: this.credentials,
        session: this.sessionStore.read(),
        transport: cfg.transport,
        ...(cfg.ffmpegPath ? { ffmpegPath: cfg.ffmpegPath } : {}),
        mediaDir: this.sessionStore.paths.media,
        rateLimit: cfg.rateLimit,
        log: this.log,
        onReconnect: () => { void this.runCatchUp('reconnect'); },
        onRevoked: (detail) => {
          this.stopPresenceTimer();
          this.rescue.reset(this.readLatestCursor());
          this.lastError = detail;
          this.auth?.markRevoked(detail);
          this.log.warn('会话被其他设备终止，已停止重连并清除本地 session', { detail });
        },
      });
      this.auth = new AuthMachine(this.client, this.sessionStore, this.log);
      this.client.onUpdates({
        onMessage: (msg) => { void this.handleMessage(msg); },
        onReaction: (info) => { void this.handleReaction(info); },
        onEditMessage: (msg) => { void this.handleEdit(msg); },
        onDelete: (chat, ids) => { void this.handleDelete(chat, ids); },
      });

      if (this.sessionStore.present()) {
        const status = await this.auth.restore();
        if (status.step === 'revoked') this.lastError = status.detail;
        if (status.step === 'error') this.lastError = status.detail;
        this.pruneMedia(true);
        // 启动时补一次：把停机期间漏掉的消息捞回来（消息级，不是完整更新恢复）
        if (status.step === 'authorized') void this.runCatchUp('start');
      }

      this.log.info('Telegram World 已启动', {
        lib: libInfo().id,
        credential: credentialFingerprint(this.credentials),
        session: this.sessionStore.describe().masked,
        account: this.auth.status().account?.id ?? null,
      });

      // 在线状态：默认保持沉默（不调 updateStatus），开了才主动上报，并定时续命
      this.applyPresence();

      // 运行中也补课：库的 difference 恢复偶尔漏消息（尤其手机在发、桌面在收时）
      this.applyCatchUpTimer();
    } catch (error) {
      // 启动阶段任意环节抛错都要释放双开锁，避免残留锁阻塞后续重启
      this.lock.release();
      throw error;
    }
  }

  /** 运行中会话级补课的定时器（每 10 分钟一次，覆盖"在线但更新丢了"）。 */
  private gapTimer: ReturnType<typeof setInterval> | undefined;

  private applyCatchUpTimer(): void {
    if (this.gapTimer) {
      clearInterval(this.gapTimer);
      this.gapTimer = undefined;
    }
    if (!this.cfg.catchUp) return;
    this.gapTimer = setInterval(() => {
      void this.runCatchUp('gap');
    }, GAP_CHECK_INTERVAL_MS);
    this.gapTimer.unref?.();
  }

  /** 在线状态定时器（只有 onlineWhileRunning 才会启动）。 */
  private presenceTimer?: ReturnType<typeof setInterval>;

  private stopPresenceTimer(): void {
    if (this.presenceTimer) {
      clearInterval(this.presenceTimer);
      this.presenceTimer = undefined;
    }
  }

  /**
   * 按配置维持在线状态。
   * `silent`（默认）= 一次都不调 `account.updateStatus`，你的手机/桌面该怎样还怎样。
   */
  private applyPresence(): void {
    this.stopPresenceTimer();
    if (this.cfg.presence !== 'onlineWhileRunning') return;
    const beat = (): void => {
      if (this.stopping || this.auth?.status().step !== 'authorized') return;
      void this.client?.setOnline(true).catch((error: unknown) => {
        this.log.debug('上报在线状态失败（忽略）', { reason: errText(error) });
      });
    };
    beat();
    this.presenceTimer = setInterval(beat, 60_000);
    this.presenceTimer.unref?.();
  }

  /** 发送前上报状态（正在输入 / 正在录音 / 正在发送图片等）；开关关着或调用失败都不影响发送。 */
  private async showTyping(chat: ChatRef, action: ChatActionKind = 'typing', topicId?: number): Promise<void> {
    if (!this.cfg.typingIndicator) return;
    try {
      await this.client?.sendTyping(chat, action, topicId);
    } catch (error) {
      this.log.debug('发送输入状态失败（忽略）', { action, reason: errText(error) });
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.depsInstaller.stop();
    if (this.presenceTimer) {
      this.stopPresenceTimer();
      // 只把这条连接标记为离线；你手机/桌面该怎样还怎样（设 1.5s 超时避免卡住停机）
      let offlineTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.client?.setOnline(false).catch(() => undefined),
        new Promise<void>((resolve) => {
          offlineTimer = setTimeout(resolve, 1500);
          offlineTimer.unref?.();
        }),
      ]);
      if (offlineTimer) clearTimeout(offlineTimer);
    }
    if (this.gapTimer) {
      clearInterval(this.gapTimer);
      this.gapTimer = undefined;
    }
    try {
      // 先断开客户端停止新消息进入，再刷新待合并批次和状态盘，杜绝停机竞态重开定时器
      await this.client?.disconnect();
    } catch {
      // 断开失败不影响本地清理
    }
    try {
      await this.flushAllMerged();
      await this.stateStore.close();
    } catch (error) {
      this.log.warn('停机落盘失败', { reason: errText(error) });
    } finally {
      this.approvals.clear();
      this.rescue.reset(this.readLatestCursor());
      this.seen.clear();
      this.ownMessageIds.clear();
      this.quoteCache.clear();
      this.quoteOutCache.clear();
      this.botChatCache.clear();
      this.envCache = undefined;
      this.convCache = undefined;
      this.contactsCache = undefined;
      this.installedStickersCache = undefined;
      this.hasFfmpegCached = false;
      this.hasLocalStickersCached = false;
      this.host = undefined;
      this.client = undefined;
      this.auth = undefined;
      this.credentials = undefined;
      this.lock.release();
      this.log.info('Telegram World 已停止');
    }
  }

  /**
   * 关机前自检：只报告**已缓存的事实**，不在这里访问网络。
   * 关键一条——插件停机不会影响手机/Desktop 的登录。
   */
  shutdownVerification(language: Language = 'zh'): Array<{
    key: string;
    label: string;
    status: 'verified-ended' | 'still-live' | 'unknown';
    detail: string;
    manualAction: string;
  }> {
    const zh = language === 'zh' || language === 'zh-Hant' || language !== 'en';
    const auth = this.auth?.status();
    const authorized = auth?.step === 'authorized';
    const accountId = auth?.account?.id;
    const conn = this.client?.state().status ?? 'offline';
    const pending = this.approvals.list().length;
    const watch = enabledIds(this.cfg.allowUsers).size + enabledIds(this.cfg.allowChats).size;

    const checks: Array<{
      key: string;
      label: string;
      status: 'verified-ended' | 'still-live' | 'unknown';
      detail: string;
      manualAction: string;
    }> = [
      {
        key: 'telegram.session',
        label: zh ? 'Telegram 登录态' : 'Telegram session',
        // 授权是账号级的，插件停机不会结束它——如实报 still-live
        status: authorized ? 'still-live' : 'verified-ended',
        detail: authorized
          ? (zh
            ? `仍以账号 ${accountId ?? '?'} 登录；手机版和电脑版的登录是独立的，不受影响`
            : `Still signed in as ${accountId ?? '?'}; phone and Desktop sessions are independent`)
          : (zh ? '当前没有可用登录态' : 'No active session'),
        manualAction: authorized
          ? (zh ? '无需处理：插件停机不会踢掉其他设备；要彻底退出请在面板点「退出登录」' : 'Nothing to do; devices stay signed in')
          : '—',
      },
      {
        key: 'telegram.connection',
        label: zh ? 'MTProto 连接' : 'MTProto connection',
        status: conn === 'offline' ? 'verified-ended' : conn === 'online' ? 'still-live' : 'unknown',
        detail: zh ? `最后状态：${conn}` : `Last state: ${conn}`,
        manualAction: conn === 'offline' ? '—' : (zh ? '若仍显示在线，稍等几秒让库完成断开' : 'Wait a moment for the library to disconnect'),
      },
      {
        key: 'telegram.watch',
        label: zh ? '监听范围' : 'Watching',
        status: watch > 0 ? 'still-live' : 'verified-ended',
        detail: zh ? `${watch} 个会话在白名单里（停机后不再收取）` : `${watch} chats allowlisted`,
        manualAction: zh ? '—' : '—',
      },
    ];

    if (pending > 0) {
      checks.push({
        key: 'telegram.approvals',
        label: zh ? '待确认操作' : 'Pending confirmations',
        status: 'still-live',
        detail: zh ? `还有 ${pending} 个操作等待 !ok 确认，停机后作废` : `${pending} actions pending; they expire on shutdown`,
        manualAction: zh ? '在 Telegram 回 !no 取消，或等它过期' : 'Reply !no in Telegram or let them expire',
      });
    }
    return checks;
  }

  /** 读取事件库当前最新游标（精简测试桩没有 store.latestCursor 时返回 0）。 */
  private readLatestCursor(): number {
    const fn = this.host?.store?.latestCursor;
    if (typeof fn !== 'function') return 0;
    try {
      const n = Number(fn.call(this.host?.store));
      return Number.isFinite(n) && n >= 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  /** 方案 4 是否处于启用且可工作态。 */
  private isRescueActive(): boolean {
    return Boolean(this.host && !this.stopping && this.cfg.autoRescueReply !== false);
  }

  /**
   * 方案 4（代码级硬兜底）：向 Cortico 主 session 注册稳定的门控输出流旁路接收器。
   * 即使宿主在 start() 前或开关关闭时只抓取一次 outputTap()，后续热开启也能立即生效；
   * 关闭期间回调全空转且 externalizes 恒为 false，不修改主循环语义。
   */
  outputTap(): OutputTap {
    const inner = this.rescue.createTap();
    return {
      onEvent: (event) => {
        if (!this.isRescueActive()) return;
        inner.onEvent(event);
      },
      externalizes: () => false,
      onRoundEnd: () => {
        if (!this.isRescueActive()) return;
        inner.onRoundEnd?.();
      },
      onAbort: (reason) => {
        if (!this.isRescueActive()) return;
        inner.onAbort?.(reason);
      },
    };
  }

  onEventsSettled(events: readonly EventEnvelope[], outcome: 'delivered' | 'discarded'): void {
    if (!this.isRescueActive()) {
      this.rescue.reset(this.readLatestCursor());
      return;
    }
    this.rescue.onEventsSettled(events, outcome, this.host?.store);
  }

  onRunPhase(phase: RunPhase): void {
    if (!this.isRescueActive()) {
      this.rescue.reset(this.readLatestCursor());
      return;
    }
    this.rescue.onRunPhase(phase, this.host?.store);
  }

  onHandoffEnded(): void {
    this.rescue.reset(this.readLatestCursor());
  }

  onTurnEnded(context?: IncompleteTurnContext): void {
    if (!this.isRescueActive()) {
      this.rescue.reset(this.readLatestCursor());
      return;
    }
    const candidate = this.rescue.onTurnEnded(context, this.host?.store);
    if (candidate) {
      void this.executeAutoRescue(candidate);
    }
  }

  /**
   * 当模型在纯 TG 唤醒回合里漏调任何发送/结束工具、直接把回复正文写到主 session 时，
   * 在满足全部白名单与权限约束的前提下自动补发回原 Telegram 会话。
   */
  private async executeAutoRescue(candidate: RescueCandidate): Promise<void> {
    if (!this.isRescueActive()) return;
    if (!this.client || this.auth?.status().step !== 'authorized') return;

    const chat: ChatRef = { id: candidate.chatId, kind: candidate.chatKind };
    if (!this.isWatchedChat(chat)) return;

    try {
      this.assertCanReach(chat);
      const policy = await this.checkPolicy(chat, 'text');
      if (policy.verdict !== 'allow') return;
      // checkPolicy 可能触发异步 RPC，等待期间若已停机、登出或关闭开关则中止补发
      if (!this.isRescueActive() || !this.client || this.auth?.status().step !== 'authorized') return;

      const sendOpts = {
        ...(candidate.chatKind === 'group' && candidate.replyToId ? { replyToId: candidate.replyToId } : {}),
        ...(candidate.topicId ? { topicId: candidate.topicId } : {}),
      };
      const sent = await this.client.sendText(chat, candidate.text, sendOpts);
      if (this.stopping) return;
      const ids = sent.messageIds?.length ? sent.messageIds : [sent.messageId];
      for (const id of ids) this.rememberOwnId(chat.id, id);
      const maxId = ids.reduce((max, id) => (id > max ? id : max), 0);
      if (maxId > 0) this.stateStore.bump(chat.id, maxId, Date.now());

      this.log.warn('检测到模型未调用 TG 发送工具直接输出正文，已自动补发回 Telegram', {
        chatId: chat.id,
        chatKind: chat.kind,
        topicId: candidate.topicId ?? null,
        messageId: sent.messageId,
        chars: candidate.text.length,
      });

      this.audit.write({
        tool: 'telegram_auto_rescue',
        result: 'done',
        chatId: String(chat.id),
        outcome: `[auto-rescued #${sent.messageId} → ${this.chatLabel(chat)}] ${truncate(candidate.text, 120)}`,
      });

      // watchSelf='off' 时 MTProto 自发回声会被忽略，补一条静默归档让模型下轮上下文知道已代发
      if (this.cfg.watchSelf === 'off') {
        await this.push(
          {
            type: 'telegram.self',
            text: `[自动代发回 TG ${this.chatLabel(chat)}] 已将上轮漏调工具的正文补发至 Telegram（#${sent.messageId}）；后续回复请直接调用 telegram_send_message`,
            meta: {
              platform: 'telegram',
              chat_id: chat.id,
              chat_kind: chat.kind,
              message_id: sent.messageId,
              ...(candidate.topicId ? { topic_id: candidate.topicId } : {}),
              auto_rescued: true,
            },
            senderKey: `chat:${chat.id}`,
            ts: new Date().toISOString(),
          },
          { deliver: false },
        );
      }
    } catch (error) {
      const reason = errText(error);
      this.log.warn('自动补发回 Telegram 失败', { chatId: chat.id, reason });
      this.audit.write({
        tool: 'telegram_auto_rescue',
        result: 'failed',
        chatId: String(chat.id),
        outcome: reason,
      });
    }
  }

  // ── 入站 ──────────────────────────────────────────────

  private isDuplicate(msg: Msg): boolean {
    const key = `${msg.chatId}:${msg.id}`;
    const now = Date.now();
    // Map 按插入顺序保存时间戳，遇到第一条未过期即可停止扫描（均摊 O(1)）
    for (const [k, at] of this.seen) {
      if (now - at <= DEDUPE_TTL_MS) break;
      this.seen.delete(k);
    }
    if (this.seen.has(key)) return true;
    this.seen.set(key, now);
    if (this.seen.size > DEDUPE_MAX) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return false;
  }

  /** 检查某个会话是否同时开启了类型监听开关且在白名单内。 */
  private isWatchedChat(chat: ChatRef, senderId?: number): boolean {
    const cfg = this.cfg;
    if (chat.kind === 'user') {
      if (!cfg.watchPrivate) return false;
      const allow = enabledIds(cfg.allowUsers);
      return allow.has(chat.id) || (senderId !== undefined && allow.has(senderId));
    }
    if (chat.kind === 'channel') {
      if (!cfg.watchChannel) return false;
    } else if (!cfg.watchGroup) {
      return false;
    }
    return enabledIds(cfg.allowChats).has(chat.id);
  }

  /** 仅对白名单/审批人会话推进 lastSeenId，防止 10 分钟补课重放旧审批回复或自发消息。 */
  private bumpCursorIfWatched(msg: Msg): void {
    if (msg.id <= 0) return;
    if (this.isAllowlisted({ id: msg.chatId, kind: msg.chatKind }) || this.isApproverMessage(msg)) {
      this.stateStore.bump(msg.chatId, msg.id, Date.now());
    }
  }

  private async handleMessage(msg: Msg, opts: { catchUp?: boolean } = {}): Promise<void> {
    if (this.stopping) return;
    const host = this.host;
    if (!host) return;
    if (this.isDuplicate(msg)) return;

    // `!ok` / `!no` / `!list` 由真人发来，属于控制指令：不进 Agent、不唤醒模型（补课历史不触发）
    if (!msg.out) {
      if (!opts.catchUp) {
        const command = parseApprovalCommand(msg.text);
        if (command && this.isApproverMessage(msg)) {
          this.bumpCursorIfWatched(msg);
          await this.handleApprovalCommand(command, msg);
          return;
        }
        // 白话回复也算：主人在私聊里回「可以 / 不行 / 随便你」就处理待批准请求
        if (this.isApproverMessage(msg) && this.approvals.size() > 0) {
          const reply = classifyOwnerReply(msg.text);
          if (reply) {
            this.bumpCursorIfWatched(msg);
            await this.handleOwnerReply(reply, msg);
            return;
          }
        }
      }
    }

    const cfg = this.cfg;

    // 自己账号发出的：严格受监听开关与白名单约束，绝不把名单外私人聊天写进事件库或 state.json
    if (msg.viaClient || msg.out) {
      const watched = this.isWatchedChat({ id: msg.chatId, kind: msg.chatKind });
      if (!watched) return;
      this.rememberOwnId(msg.chatId, msg.id);
      this.bumpCursorIfWatched(msg);
      if (cfg.watchSelf === 'off') return;
      // 本客户端自己刚发出的消息绝不在 echo 模式下二次唤醒模型（避免无限自言自语死循环）
      if (cfg.watchSelf === 'record' || msg.viaClient) {
        await this.push(mkEvent('telegram.self', msg, this.render(msg), this.renderMeta(msg, opts)), { deliver: false });
        return;
      }
      // echo：手机/Desktop 上发的消息当外部消息投递
      const echoed = this.appendRouteHint(this.render(msg), msg.chatId, msg.topicId);
      await this.push(mkEvent('telegram.self', msg, echoed, this.renderMeta(msg, opts)), { trigger: 'flush' });
      return;
    }

    let gate = this.gate(msg);
    // 重启前很久发出、已超出持久化窗口的旧消息被回复时，若群触发关心回复则回查一次原消息是否 out=true（带缓存防 RPC 风暴）
    if (
      !gate.ok
      && gate.archiveOnly
      && msg.replyToId
      && (this.cfg.groupTrigger ?? DEFAULT_GROUP_TRIGGER) === 'mention_or_reply'
      && !this.isOwnMessageId(msg.chatId, msg.replyToId)
    ) {
      const key = `${msg.chatId}:${msg.replyToId}`;
      let isOut = this.quoteOutCache.get(key);
      if (isOut === undefined) {
        const quoted = await this.fetchQuotedMessage(msg);
        isOut = quoted?.out === true;
      }
      if (isOut) {
        this.rememberOwnId(msg.chatId, msg.replyToId);
        gate = this.gate(msg);
      }
    }
    if (!gate.ok) {
      // 白名单群未命中触发条件的消息：静默归档（不下载媒体、不唤醒模型、不加路由锚点）并推进游标
      this.bumpCursorIfWatched(msg);
      if (gate.archiveOnly) {
        await this.push(
          mkEvent('telegram.message', msg, this.render(msg), this.renderMeta(msg, opts)),
          { deliver: false },
        );
      }
      this.log.debug('消息未通过唤醒条件', { chatId: msg.chatId, archiveOnly: gate.archiveOnly, reason: gate.reason });
      return;
    }
    const blobs = await this.mediaBlobs(msg);
    await this.deliver(msg, gate.trigger, opts, blobs);
    // 自动标已读（默认关）：开了才会消掉你手机/桌面上的红点
    if (this.cfg.autoMarkRead) {
      try {
        await this.client?.markRead({ id: msg.chatId, kind: msg.chatKind }, msg.id);
      } catch (error) {
        this.log.debug('自动标已读失败（忽略）', { reason: errText(error) });
      }
    }
  }

  // ── 合并窗口 ──────────────────────────────────────────

  private readonly mergePending = new Map<string, {
    chatId: number;
    topicId?: number;
    items: Array<{ text: string; meta: Record<string, unknown>; blobs: Array<{ bytes: Uint8Array; mime: string; name: string; fallbackText: string }> }>;
    firstAt: number;
    lastAt: number;
    trigger: 'flush' | 'debounce';
    timer?: ReturnType<typeof setTimeout>;
  }>();

  private mergePolicy(): MergePolicy {
    const cfg = this.cfg;
    return {
      windowMs: Math.max(0, Number(cfg.mergeWindowMs) || 0),
      maxAgeMs: Math.max(0, Number(cfg.mergeMaxAgeMs) || 0),
      maxItems: Math.max(1, Number(cfg.mergeMaxItems) || 1),
    };
  }

  /**
   * 投递一条已通过 gate 的消息：窗口内按 (chatId, topicId) 攒批，到点合成一条事件；窗口为 0 就直投。
   * 补课（catchUp）不攒批——那是恢复，攒起来只会整段灌进上下文。
   */
  private async deliver(
    msg: Msg,
    trigger: 'flush' | 'debounce',
    opts: { catchUp?: boolean },
    blobs: Array<{ bytes: Uint8Array; mime: string; name: string; fallbackText: string }>,
  ): Promise<void> {
    const policy = this.mergePolicy();
    const quote = await this.quoteOf(msg);
    const text = this.render(msg, quote);
    const meta = this.renderMeta(msg, opts);

    if (opts.catchUp || !shouldBuffer(policy)) {
      const deliveredText = this.appendRouteHint(text, msg.chatId, msg.topicId, {
        expressive: true,
        incomingVoice: msg.media?.kind === 'voice',
      });
      await this.push(mkEvent('telegram.message', msg, deliveredText, meta), { trigger }, blobs);
      this.stateStore.bump(msg.chatId, msg.id, Date.now());
      return;
    }

    const key = `${msg.chatId}:${msg.topicId ?? 0}`;
    const now = Date.now();
    const existing = this.mergePending.get(key);
    if (existing) {
      existing.items.push({ text, meta, blobs });
      existing.lastAt = now;
      if (trigger === 'flush') existing.trigger = 'flush';
      if (existing.timer) clearTimeout(existing.timer);
      existing.timer = undefined;
      if (shouldFlush(existing.items.length, existing.firstAt, now, policy)) {
        await this.flushMerged(key);
        return;
      }
      this.armTimer(key, policy);
      return;
    }

    this.mergePending.set(key, {
      chatId: msg.chatId,
      ...(msg.topicId ? { topicId: msg.topicId } : {}),
      items: [{ text, meta, blobs }],
      firstAt: now,
      lastAt: now,
      trigger,
    });
    this.armTimer(key, policy);
  }

  private armTimer(mergeKey: string, policy: MergePolicy): void {
    const entry = this.mergePending.get(mergeKey);
    if (!entry) return;
    const now = Date.now();
    const linger = Math.max(0, policy.windowMs - (now - entry.lastAt));
    // 受 maxAgeMs 约束：绝不让单批等待时间突破上限
    const maxRemain = policy.maxAgeMs > 0 ? Math.max(0, policy.maxAgeMs - (now - entry.firstAt)) : linger;
    const delay = Math.min(linger, maxRemain);
    entry.timer = setTimeout(() => { void this.flushMerged(mergeKey); }, delay);
    entry.timer.unref?.();
  }

  /** 已知的机器人会话（探测一次后缓存，避免每次调用都打 RPC；有容量上限）。 */
  private readonly botChatCache = new Map<number, boolean>();

  /** 判断某个私聊是不是 TG 机器人账号；瞬时 RPC 失败时按保守（fail-closed）返回 true 且不写缓存。 */
  private async isBotChat(chat: ChatRef): Promise<boolean> {
    if (chat.kind !== 'user') return false;
    if (typeof chat.bot === 'boolean') return chat.bot;
    const cached = this.botChatCache.get(chat.id);
    if (cached !== undefined) return cached;
    try {
      const entity = await this.client!.userInfo(chat);
      const isBot = (entity as { bot?: boolean }).bot === true;
      this.botChatCache.set(chat.id, isBot);
      if (this.botChatCache.size > 1000) {
        const oldest = this.botChatCache.keys().next().value;
        if (oldest !== undefined) this.botChatCache.delete(oldest);
      }
      return isBot;
    } catch {
      // 瞬时查不到时不放宽文件/危险操作（也不写入缓存，下次会重新查）
      return true;
    }
  }

  /**
   * 按会话类型判权限。返回 `allow` / `ask` / `deny`。
   * 群、频道、bot 账号是受限会话；私聊真人按「文件」配置走。
   */
  private async checkPolicy(
    chat: ChatRef,
    action: ActionKind,
  ): Promise<{ verdict: Verdict; reason?: string; isBot: boolean }> {
    const isBot = await this.isBotChat(chat);
    const result = decidePolicy({
      chatKind: chat.kind,
      isBot,
      action,
      filePolicy: (this.cfg.fileByWhitelisted ?? 'ask') as FilePolicy,
    });
    return { ...result, isBot };
  }

  /** 受限会话里做文件 / 危险操作 → 直接拒绝（带一句人话）。 */
  private async assertAllowed(chat: ChatRef, action: ActionKind): Promise<void> {
    const { verdict, reason } = await this.checkPolicy(chat, action);
    if (verdict === 'deny') throw new Error(`[denied] ${reason ?? '这里不能做这个操作'}`);
  }

  /** S-09：给会话文件补 ACL——Windows 上 chmod 只管只读位，真正的权限在 ACL。 */
  private async hardenSecretFiles(): Promise<void> {
    if (process.platform !== 'win32') return;
    try {
      const results = await hardenFilesAcl([this.sessionStore.paths.session]);
      for (const item of results) {
        if (item.ok && !item.skipped) this.log.info('已加固会话文件权限', { file: item.file });
        else if (!item.ok) this.log.warn('会话文件 ACL 加固失败（不影响使用）', { file: item.file, reason: item.reason });
      }
    } catch (error) {
      this.log.warn('会话文件 ACL 加固异常（不影响使用）', { reason: errText(error) });
    }
  }

  /** 这个路径是否位于「唱歌目录」内且为真实音频文件（唱歌算表演，不算外发文件）。 */
  private isSongDirPath(path: string): boolean {
    const dir = this.resourceDirs().song;
    if (!dir) return false;
    return isAudioFilePath(path) && isPathInside(path, dir) && realPathPrefix(path) !== realPathPrefix(dir);
  }

  /** 发消息前的统一闸门：被 PEER_FLOOD 罚站时只放行白名单会话。 */
  private assertCanReach(chat: ChatRef): void {
    const allowlisted = this.isAllowlisted(chat);
    const until = this.client?.peerFloodedUntil() ?? 0;
    const check = peerFloodAllows({ until, allowlisted });
    if (!check.ok) throw new Error(`[limited] ${check.reason}`);
  }

  /** 通知收件地址：合并去重 ownerUserIds 与面板填的 ownerUserId，避免旧配置数组静默遮蔽面板改动。 */
  private ownerIds(): number[] {
    const out = new Set<number>();
    for (const id of this.cfg.ownerUserIds ?? []) {
      if (Number.isFinite(id) && id > 0) out.add(id);
    }
    const single = Number(this.cfg.ownerUserId);
    if (Number.isFinite(single) && single > 0) out.add(single);
    return [...out];
  }

  private async flushMerged(mergeKey: string): Promise<void> {
    const entry = this.mergePending.get(mergeKey);
    if (!entry) return;
    this.mergePending.delete(mergeKey);
    if (entry.timer) clearTimeout(entry.timer);

    const last = entry.items[entry.items.length - 1];
    if (!last) return;
    const body = composeMergedText(entry.items.map((item) => item.text));
    const hasIncomingVoice = entry.items.some((item) => item.meta.media_kind === 'voice');
    const text = this.appendRouteHint(body, entry.chatId, entry.topicId, {
      expressive: true,
      incomingVoice: hasIncomingVoice,
    });
    const ids = entry.items
      .map((item) => Number(item.meta.message_id ?? 0))
      .filter((id) => id > 0);
    const meta = composeMergedMeta(last.meta, ids, entry.items.length);
    const blobs = entry.items.flatMap((item) => item.blobs);
    const maxId = ids.length ? Math.max(...ids) : 0;
    const lastMsg: Msg = {
      chatId: entry.chatId,
      chatKind: (last.meta.chat_kind as Msg['chatKind']) ?? 'user',
      id: ids[ids.length - 1] ?? 0,
      date: Math.floor(entry.lastAt / 1000),
      text,
      out: false,
      ...(entry.topicId ? { topicId: entry.topicId } : {}),
    };

    if (entry.items.length > 1) {
      this.log.debug('合并投递', { chatId: entry.chatId, merged: entry.items.length, chars: text.length });
    }
    await this.push(mkEvent('telegram.message', lastMsg, text, meta), { trigger: entry.trigger }, blobs);
    if (maxId > 0) this.stateStore.bump(entry.chatId, maxId, Date.now());
  }

  /** 停机/重启前把缓冲的批次推出去，别丢消息。 */
  private async flushAllMerged(): Promise<void> {
    await Promise.all([...this.mergePending.keys()].map((key) => this.flushMerged(key)));
  }

  /** 媒体缓存清理：启动时清一次，之后每小时最多一次（清理是维护动作，不该拖慢消息）。 */
  private lastPruneAt = 0;

  private pruneMedia(force = false): void {
    const hours = this.cfg.mediaKeepHours;
    if (!Number.isFinite(hours) || hours <= 0) return;
    const now = Date.now();
    if (!force && now - this.lastPruneAt < 3_600_000) return;
    this.lastPruneAt = now;
    try {
      const result = pruneMediaDir(this.sessionStore.paths.media, hours);
      if (result.removed > 0) {
        this.log.info('清理媒体缓存', {
          removed: result.removed,
          freed: humanSize(result.bytes),
          kept: result.kept,
          keepHours: hours,
        });
      }
    } catch (error) {
      this.log.warn('清理媒体缓存失败', { reason: errText(error) });
    }
  }

  /** 手动清理（工具调用）。hours 省略时用配置；all=true 直接清空。 */
  private cleanupMedia(opts: { hours?: number; all?: boolean }): {
    removed: number;
    freedBytes: number;
    kept: number;
    remainingBytes: number;
    hours: number;
    all: boolean;
  } {
    const dir = this.sessionStore.paths.media;
    const configured = Number(this.cfg.mediaKeepHours);
    const hours = Number.isFinite(opts.hours) ? Number(opts.hours) : (Number.isFinite(configured) ? configured : 0);

    if (opts.all === true) {
      const result = clearMediaDir(dir);
      this.lastPruneAt = Date.now();
      return {
        removed: result.removed,
        freedBytes: result.bytes,
        kept: result.kept,
        remainingBytes: result.remainingBytes,
        hours: 0,
        all: true,
      };
    }
    if (!Number.isFinite(hours) || hours <= 0) {
      throw new Error('没有可用的保留时长：请给 hours（小时），或用 all=true 清空；配置里 mediaKeepHours=0 表示不自动清理');
    }
    const result = pruneMediaDir(dir, hours);
    this.lastPruneAt = Date.now();
    return {
      removed: result.removed,
      freedBytes: result.bytes,
      kept: result.kept,
      remainingBytes: result.remainingBytes,
      hours,
      all: false,
    };
  }

  // ── 本地表情标签 ──────────────────────────────────────

  private localStickerFiles(limit = 500): ResourceFile[] {
    const dir = this.resourceDirs().sticker;
    if (!dir) return [];
    return scanRecent(dir, limit).filter((file) => isLocalStickerUsable(file.path));
  }

  /** 面板用：数量 + 形态分布 + 打标签进度（可传入已扫好的文件列表，避免重复扫盘）。 */
  private stickerTagSummary(preScanned?: ResourceFile[]): {
    total: number;
    tagged: number;
    pending: number;
    byForm: { sticker: number; gif: number; photo: number };
  } {
    const files = preScanned ?? this.localStickerFiles();
    const summary = this.stickerTags.summary(files);
    const byForm = { sticker: 0, gif: 0, photo: 0 };
    for (const file of files) {
      const form = localStickerForm(file.path);
      if (form) byForm[form] += 1;
    }
    return { ...summary, byForm };
  }

  /** 下一批待打标签的表情（附图片字节，让模型看得见）。 */
  private nextUntaggedStickers(count: number): {
    items: Array<{ name: string; path: string; size: number; form: string; mime: string; bytes: Uint8Array }>;
    remaining: number;
    skipped: number;
  } {
    const files = this.localStickerFiles();
    const pending = this.stickerTags.pending(files);
    const viewable = pending.filter((file) => VIEWABLE_STICKER.test(file.path));
    let skipped = pending.length - viewable.length; // tgs/webm 模型看不了
    const want = Math.max(1, Math.min(10, count));
    const items: Array<{ name: string; path: string; size: number; form: string; mime: string; bytes: Uint8Array }> = [];
    let inspected = 0;
    for (const file of viewable) {
      if (items.length >= want) break;
      inspected += 1;
      // 超过 4 MB 的文件跳过并顺延看后面的，不卡死队列
      if (file.size > 4 * 1024 * 1024) {
        skipped += 1;
        continue;
      }
      try {
        const bytes = new Uint8Array(readFileSync(file.path));
        if (bytes.length > 4 * 1024 * 1024) {
          skipped += 1;
          continue;
        }
        items.push({
          name: file.name,
          path: file.path,
          size: file.size,
          form: localStickerForm(file.path) ?? 'sticker',
          mime: stickerMime(file.path),
          bytes,
        });
      } catch {
        skipped += 1;
      }
    }
    return { items, remaining: Math.max(0, viewable.length - inspected), skipped };
  }

  /** 当前活跃模型是否原生支持音频输入（实时探测，不加硬开关，切换模型立即生效）。 */
  private modelAcceptsAudio(): boolean {
    const facts = this.host?.modelFacts;
    if (!facts) return false;
    return facts.accepts('audio/ogg') || facts.accepts('audio/mpeg') || facts.accepts('audio/wav');
  }

  /**
   * 把图片 / 音频 / 缩略图直接挂到事件上——模型一进上下文就能"看见"或"听见"，不必先调 download_media。
   *
   * 规则：
   *  - 语音 / 音频：按当前活跃模型 `modelFacts.accepts(mime)` 自动决定——支持音频的多模态模型直接附带，
   *    不支持的模型直接跳过下载（零额外配置开关、零浪费流量）；
   *  - 照片 / 静态贴纸 / 静态 GIF：受 `autoImages` 控制，取原图（≤ maxMediaBytes）；
   *  - 动态 GIF / 视频贴纸 / 视频 / 文档：受 `autoThumbnails` 控制，只取缩略图（不下整段）。
   * 自己发的不取（那些事件是 deliver:false，浪费流量）。任何一步失败都返回空数组。
   */
  private async mediaBlobs(msg: Msg): Promise<Array<{ bytes: Uint8Array; mime: string; name: string; fallbackText: string }>> {
    if (!this.client || !this.host) return [];
    const kind = msg.media?.kind;
    if (!kind) return [];
    const chat = { id: msg.chatId, kind: msg.chatKind };
    const mime = (msg.media?.mime ?? '').toLowerCase();
    const size = msg.media?.size ?? 0;

    // 动图（video/mp4）与动态贴纸（tgs/webm）不是静态图：不要整段下载，直接按缩略图处理
    const isAnimated = (kind === 'gif' || kind === 'sticker')
      && (mime.startsWith('video/') || mime.includes('tgsticker'));

    try {
      // 语音条 / 音频：按当前模型实时能力自适应附带（支持音频的模型直听，不支持的直接跳过下载）
      if (kind === 'voice' || kind === 'audio') {
        const probeMime = normalizeAudioMime(mime) ?? (kind === 'voice' ? 'audio/ogg' : 'audio/mpeg');
        if (!this.host.modelFacts.accepts(probeMime)) return [];
        if (size > 0 && size > this.cfg.maxMediaBytes) {
          this.log.debug('入站音频体积超过上限，跳过下载', { messageId: msg.id, size, maxBytes: this.cfg.maxMediaBytes });
          return [];
        }
        const audio = await this.client.fetchAudio?.(chat, msg.id, this.cfg.maxMediaBytes);
        if (!audio) return [];
        const resolvedMime = normalizeAudioMime(audio.mime) ?? audio.mime;
        if (!this.host.modelFacts.accepts(resolvedMime)) {
          this.log.debug('模型不支持这种音频格式，只给文本', { mime: resolvedMime });
          return [];
        }
        return [{
          bytes: audio.bytes,
          mime: resolvedMime,
          name: audio.name,
          fallbackText: kind === 'voice' ? 'Telegram 语音消息' : 'Telegram 音频',
        }];
      }

      if ((kind === 'photo' || kind === 'gif' || kind === 'sticker') && !isAnimated) {
        if (!this.cfg.autoImages) return [];
        // 已知体积超上限时跳过下载，省流量和磁盘 IO
        if (size > 0 && size > this.cfg.maxMediaBytes) {
          this.log.debug('入站图片体积超过上限，跳过下载', { messageId: msg.id, size, maxBytes: this.cfg.maxMediaBytes });
          return [];
        }
        const image = await this.client.fetchImage(chat, msg.id, this.cfg.maxMediaBytes);
        if (!image) return [];
        if (!this.host.modelFacts.accepts(image.mime)) {
          this.log.debug('模型不支持这种图片格式，只给文本', { mime: image.mime });
          return [];
        }
        return [{ bytes: image.bytes, mime: image.mime, name: image.name, fallbackText: 'Telegram 图片' }];
      }

      // 视频 / 文档 / 动态 GIF / 动态贴纸：只取缩略图，让模型看一眼预览帧
      if (!this.cfg.autoThumbnails) return [];
      if (kind !== 'video' && kind !== 'document' && !isAnimated) return [];
      const thumb = await this.client.fetchThumbnail(chat, msg.id);
      if (!thumb) return [];
      if (!this.host.modelFacts.accepts(thumb.mime)) return [];
      return [{ bytes: thumb.bytes, mime: thumb.mime, name: thumb.name, fallbackText: 'Telegram 预览图' }];
    } catch (error) {
      this.log.debug('附件没法附带（下载失败或已过期）', { messageId: msg.id, reason: errText(error) });
      return [];
    } finally {
      // 媒体清理放 finally 异步节流执行，不阻塞图片/音频拉取本身
      this.pruneMedia();
    }
  }

  /** 授权判定：非白名单丢弃；白名单群未命中触发条件时标 archiveOnly=true（静默入库、不唤醒模型）。 */
  private gate(msg: Msg): { ok: true; trigger: 'flush' | 'debounce' } | { ok: false; archiveOnly: boolean; reason: string } {
    const cfg = this.cfg;
    if (msg.chatKind === 'user') {
      if (!cfg.watchPrivate) return { ok: false, archiveOnly: false, reason: 'watchPrivate=false' };
      const allow = enabledIds(cfg.allowUsers);
      if (!allow.has(msg.chatId) && !(msg.senderId !== undefined && allow.has(msg.senderId))) {
        return { ok: false, archiveOnly: false, reason: '不在 allowUsers' };
      }
      return { ok: true, trigger: 'flush' };
    }
    if (msg.chatKind === 'channel') {
      if (!cfg.watchChannel) return { ok: false, archiveOnly: false, reason: 'watchChannel=false' };
      const allow = enabledIds(cfg.allowChats);
      if (!allow.has(msg.chatId)) return { ok: false, archiveOnly: false, reason: '不在 allowChats' };
      // 频道广播帖不走群聊 @/回复 规则，开启 watchChannel 且在白名单即按 debounce 投递
      return { ok: true, trigger: 'debounce' };
    }
    if (!cfg.watchGroup) return { ok: false, archiveOnly: false, reason: 'watchGroup=false' };
    const allow = enabledIds(cfg.allowChats);
    if (!allow.has(msg.chatId)) return { ok: false, archiveOnly: false, reason: '不在 allowChats' };

    // S-04：群里不是每条都该唤醒模型——没叫它就只静默归档（保留上下文，不花 token）
    const wake = shouldWakeForGroup({
      mode: (cfg.groupTrigger ?? DEFAULT_GROUP_TRIGGER) as GroupTriggerMode,
      mentionsMe: msg.mentionsMe === true,
      repliesToMe: msg.replyToId !== undefined && this.isOwnMessageId(msg.chatId, msg.replyToId),
      senderAllowlisted: msg.senderId !== undefined && enabledIds(cfg.allowUsers).has(msg.senderId),
    });
    if (!wake) return { ok: false, archiveOnly: true, reason: '群消息没叫它（静默归档）' };
    return { ok: true, trigger: 'debounce' };
  }

  /** 自己发过的消息 id（内存 + state.json 持久化，重启后仍能识别回复我 / 对我消息加反应）。 */
  private readonly ownMessageIds = new Map<number, Set<number>>();

  private rememberOwnId(chatId: number, messageId: number): void {
    if (!Number.isFinite(messageId) || messageId <= 0) return;
    const set = this.ownMessageIds.get(chatId) ?? new Set<number>();
    set.add(messageId);
    // 只留最近的 200 条，外层上限 500 个会话，别无限长
    if (set.size > 200) {
      const first = set.values().next().value;
      if (first !== undefined) set.delete(first);
    }
    this.ownMessageIds.set(chatId, set);
    if (this.ownMessageIds.size > 500) {
      const oldestChat = this.ownMessageIds.keys().next().value;
      if (oldestChat !== undefined) this.ownMessageIds.delete(oldestChat);
    }
    this.stateStore.rememberOwnId(chatId, messageId, Date.now());
  }

  private isOwnMessageId(chatId: number, messageId: number): boolean {
    return this.ownMessageIds.get(chatId)?.has(messageId) === true
      || this.stateStore.hasOwnId(chatId, messageId);
  }

  /**
   * 有人给消息点/撤了表情反应。
   *
   * 只关心**自己发过的消息**：别人之间的互动不该唤醒模型（那会变成噪音）。
   * 满足条件就当一条轻量事件推给宿主，并唤醒模型——这样它才知道"有人对我的话有反应"。
   */
  private async handleReaction(info: ReactionUpdate): Promise<void> {
    if (this.stopping) return;
    // 只认自己发过的消息 + 已开启监听且在白名单里的会话，其它一律当噪音
    if (!this.isOwnMessageId(info.chatId, info.messageId)) return;
    if (!this.isWatchedChat({ id: info.chatId, kind: info.chatKind })) return;

    const where = info.chatKind === 'user' ? '私聊' : info.chatKind === 'group' ? '群' : '频道';
    const who = cleanInline(info.userName) || (info.userId ? `#${info.userId}` : '某人');
    const what = info.emoticons.length ? info.emoticons.join(' ') : '反应';
    const baseText = info.removed
      ? `[反应] ${who} 取消了你在${where}里 #${info.messageId} 上的反应`
      : `[反应] ${who} 给你在${where}里 #${info.messageId} 的消息加了 ${what}`;
    const text = this.appendRouteHint(baseText, info.chatId);

    this.log.info('收到表情反应', { chatId: info.chatId, messageId: info.messageId, who, what, removed: info.removed });

    await this.push(
      {
        type: 'telegram.reaction',
        text,
        meta: {
          chat_id: info.chatId,
          chat_kind: info.chatKind,
          message_id: info.messageId,
          ...(info.userId ? { sender_id: info.userId } : {}),
          emoticons: info.emoticons,
          removed: info.removed,
        },
        senderKey: `chat:${info.chatId}`,
        ts: new Date().toISOString(),
      },
      { trigger: 'flush' },
    );
  }

  /** 别人编辑了消息：模型得知道内容变了，否则会一直引用旧说法；群里未命中触发条件时静默归档。 */
  private async handleEdit(msg: Msg): Promise<void> {
    if (this.stopping) return;
    const key = `${msg.chatId}:${msg.id}`;
    this.quoteCache.delete(key);
    // 自己（含 bot 调用 telegram_edit_message）编辑的消息不唤醒模型
    if (msg.out || msg.viaClient) return;
    const gate = this.gate(msg);
    if (!gate.ok && !gate.archiveOnly) return;
    const quote = gate.ok ? await this.quoteOf(msg) : undefined;
    const body = `[编辑] ${this.render(msg, quote)}`;
    const text = gate.ok ? this.appendRouteHint(body, msg.chatId, msg.topicId) : body;
    await this.push(
      {
        type: 'telegram.edit',
        text,
        meta: this.renderMeta(msg),
        senderKey: `chat:${msg.chatId}`,
        ts: new Date().toISOString(),
      },
      gate.ok ? { trigger: gate.trigger } : { deliver: false },
    );
  }

  /** 消息被删除/撤回：正文已经拿不回来，只告诉模型哪些 id 没了；群/频道非自身消息静默归档不浪费 token。 */
  private async handleDelete(chat: ChatRef, ids: number[]): Promise<void> {
    if (this.stopping) return;
    for (const id of ids) {
      const key = `${chat.id}:${id}`;
      this.quoteCache.delete(key);
      this.quoteOutCache.delete(key);
    }
    if (!this.isWatchedChat(chat)) return;
    const list = ids.slice(0, 20).map((id) => `#${id}`).join(' ');
    const more = ids.length > 20 ? ` 等 ${ids.length} 条` : '';
    const wake = chat.kind === 'user'
      || (this.cfg.groupTrigger ?? DEFAULT_GROUP_TRIGGER) === 'all'
      || ids.some((id) => this.isOwnMessageId(chat.id, id));
    await this.push(
      {
        type: 'telegram.delete',
        text: `[删除] ${this.chatLabel(chat)} 里的消息 ${list}${more} 被删除或撤回`,
        meta: { chat_id: chat.id, chat_kind: chat.kind, message_ids: ids },
        senderKey: `chat:${chat.id}`,
        ts: new Date().toISOString(),
      },
      wake ? { trigger: 'flush' } : { deliver: false },
    );
  }

  private async push(
    event: { type: string; text: string; meta: Record<string, unknown>; senderKey: string; ts: string },
    opts: { deliver?: boolean; trigger?: 'flush' | 'debounce' | 'piggyback' },
    blobs?: Array<{ bytes: Uint8Array; mime: string; name: string; fallbackText: string }>,
  ): Promise<void> {
    const host = this.host;
    if (!host) return;
    try {
      await host.pushEvent(
        {
          type: event.type,
          ts: event.ts,
          source: this.id,
          text: event.text,
          senderKey: event.senderKey,
          meta: event.meta,
          ...(blobs && blobs.length ? { blobs } : {}),
        },
        opts,
      );
    } catch (error) {
      this.log.warn('事件投递失败', { reason: error instanceof Error ? error.message : String(error) });
    }
  }

  /** 引用正文缓存：同一条被引用多次时不重复打 RPC。 */
  private readonly quoteCache = new Map<string, string>();
  /** 被引用消息是否 out=true 的缓存（含负缓存 false，防群里多人回复同一条非我方消息打爆 getMessage RPC）。 */
  private readonly quoteOutCache = new Map<string, boolean>();

  /**
   * 取被引用那条消息的正文（截断）。
   * 拿不到就返回 undefined——宁可只显示编号，也不要编内容。
   */
  private cacheQuote(key: string, value: string, out?: boolean): void {
    this.quoteCache.set(key, value);
    while (this.quoteCache.size > 300) {
      const oldest = this.quoteCache.keys().next().value;
      if (oldest === undefined) break;
      this.quoteCache.delete(oldest);
    }
    if (out !== undefined) {
      this.quoteOutCache.set(key, out);
      while (this.quoteOutCache.size > 600) {
        const oldest = this.quoteOutCache.keys().next().value;
        if (oldest === undefined) break;
        this.quoteOutCache.delete(oldest);
      }
    }
  }

  /** 拉取被引用消息并顺手写入 quoteCache / quoteOutCache，供 gate 兜底判定 out=true 与 render 复用。 */
  private async fetchQuotedMessage(msg: Msg): Promise<Msg | null> {
    if (!msg.replyToId || !this.client) return null;
    const key = msg.chatId + ':' + msg.replyToId;
    try {
      const quoted = await this.client.getMessage({ id: msg.chatId, kind: msg.chatKind }, msg.replyToId);
      if (!quoted) {
        this.cacheQuote(key, '', false);
        return null;
      }
      const who = quoted.senderName ? cleanInline(quoted.senderName) + ': ' : '';
      const kindNote = quoted.media ? '[' + quoted.media.kind + ']' : '';
      const body = (quoted.text || kindNote).replace(/\s+/g, ' ').trim();
      const value = who + truncate(body, 120);
      this.cacheQuote(key, value, quoted.out === true);
      return quoted;
    } catch (error) {
      // 瞬时网络/RPC 错误不永久写死空缓存，下次还能重试
      this.log.debug('取引用正文失败', { chatId: msg.chatId, messageId: msg.replyToId, reason: errText(error) });
      return null;
    }
  }

  private async quoteOf(msg: Msg): Promise<string | undefined> {
    if (!msg.replyToId) return undefined;
    const key = msg.chatId + ':' + msg.replyToId;
    const cached = this.quoteCache.get(key);
    if (cached !== undefined) return cached || undefined;
    await this.fetchQuotedMessage(msg);
    const loaded = this.quoteCache.get(key);
    return loaded || undefined;
  }

  /** 方案 1：给唤醒模型的入站 TG 事件就地附加简短路由锚点，防止反代/中转站/弱模型把回复错发到控制台；普通消息附带轻量、按能力启用的贴纸/语音可选提示。 */
  private appendRouteHint(
    text: string,
    chatId: number,
    topicId?: number,
    opts: { expressive?: boolean; incomingVoice?: boolean } = {},
  ): string {
    if (this.cfg.inboundRouteHint === false) return text;
    const topicArg = topicId && topicId > 0 ? `, topic=${topicId}` : '';
    let extra = '';
    if (opts.expressive) {
      const hasStickers = this.hasLocalStickersCached
        || (this.installedStickersCache?.items.length ?? 0) > 0;
      const canSendVoice = this.hasFfmpegCached || Boolean(this.resourceDirs().voice);
      const cues: string[] = [];
      if (hasStickers) cues.push('配合 telegram_send_sticker 贴纸');
      if (canSendVoice) {
        cues.push(opts.incomingVoice
          ? '在环境支持语音生成时用语音条回对方'
          : '在环境支持语音生成时用语音条');
      }
      if (cues.length) {
        extra = `；合你人设和气氛时也可偶尔${cues.join('或')}（非必需，不强制）`;
      }
    }
    return `${text}\n（↑ 来自 Telegram，直接打字只会发在控制台对方看不到；如需回复请调用 telegram_send_message(to="${chatId}"${topicArg})${extra}，发完直接结束，不要在控制台复述）`;
  }

  private render(msg: Msg, quote?: string): string {
    const where = msg.chatKind === 'user' ? '私聊' : msg.chatKind === 'channel' ? '频道' : '群';
    const cleanName = cleanInline(msg.senderName);
    const who = cleanName
      ? (msg.chatKind !== 'user' && msg.senderId !== undefined ? `${cleanName}(#${msg.senderId})` : cleanName)
      : (msg.senderId !== undefined ? String(msg.senderId) : '未知');
    const parts: string[] = [];
    parts.push(msg.text.trim() ? msg.text : '(空)');
    const media = formatMedia(msg.media);
    if (media) parts.push(media);
    if (msg.replyToId) parts.push(formatQuoteMark(msg.replyToId, quote));
    const reactions = formatReactions(msg.reactions);
    if (reactions) parts.push(reactions);
    parts.push(...formatFlags(msg));
    return `[TG ${where} ${msg.chatId}] ${who}: ${parts.join(' ')}`;
  }

  private renderMeta(msg: Msg, opts: { catchUp?: boolean } = {}): Record<string, unknown> {
    return {
      platform: 'telegram',
      chat_id: msg.chatId,
      chat_kind: msg.chatKind,
      message_id: msg.id,
      ...(msg.senderId !== undefined ? { sender_id: msg.senderId } : {}),
      ...(msg.senderName ? { sender_name: msg.senderName } : {}),
      ...(msg.replyToId ? { reply_to: msg.replyToId } : {}),
      ...(msg.topicId ? { topic_id: msg.topicId } : {}),
      ...(msg.media ? { media_kind: msg.media.kind } : {}),
      ...(msg.viaClient ? { via_client: true } : {}),
      // 补课来的消息要能认出来：它只覆盖消息，不覆盖编辑/已读/成员变更
      ...(opts.catchUp ? { catch_up: true, recovery: 'message-history' } : {}),
    };
  }

  /**
   * 断线补课（消息级）。
   *
   * 只对白名单会话、只补 `lastSeenId` 之后、24 小时以内的消息，单次上限 200 条 / 20 个会话。
   * **不**声称是完整更新恢复——`updates.getDifference` 由库内部负责，我们补不到 other_updates。
   */
  private catchUpRunning = false;

  private async runCatchUp(reason: string): Promise<void> {
    if (this.stopping || !this.cfg.catchUp || this.catchUpRunning) return;
    if (this.auth?.status().step !== 'authorized' || !this.client) return;
    this.catchUpRunning = true;
    let delivered = 0;
    try {
      const cfg = this.cfg;
      const targets: ChatRef[] = [
        ...(cfg.watchPrivate ? [...enabledIds(cfg.allowUsers)].map((id) => ({ id, kind: 'user' as const })) : []),
        ...(cfg.watchGroup || cfg.watchChannel
          ? [...enabledIds(cfg.allowChats)].map((id) => ({
              id,
              kind: (this.client?.knownChatKind?.(id) ?? (isChannelId(id) ? 'channel' : 'group')) as ChatRef['kind'],
            }))
          : []),
      ].slice(0, 20);
      if (!targets.length) return;

      let budget = 200;
      for (const chat of targets) {
        if (this.stopping || budget <= 0) break;
        const cursor = this.stateStore.cursor(chat.id);
        let messages: Msg[] = [];
        try {
          messages = await this.client.history(chat, { limit: cursor ? 50 : 1 });
        } catch (error) {
          this.log.debug('补课：读历史失败', { chatId: chat.id, reason: errText(error) });
          continue;
        }
        // 新加入白名单、此前无游标的会话：用当前最新消息初始化游标，不把过去 24 小时的旧记录一股脑灌给模型
        if (!cursor) {
          const maxId = messages.reduce((max, item) => Math.max(max, item.id), 0);
          if (maxId > 0) this.stateStore.bump(chat.id, maxId, Date.now());
          continue;
        }
        const fresh = selectFreshMessages(messages, {
          lastSeenId: cursor.lastSeenId,
          limit: Math.min(budget, 50),
        });
        for (const msg of fresh) {
          await this.handleMessage(msg, { catchUp: true });
          budget -= 1;
          delivered += 1;
        }
      }
      if (delivered > 0) {
        this.log.info('断线补课完成（消息级，非完整更新恢复）', { delivered, reason });
      }
    } catch (error) {
      this.log.warn('断线补课失败', { reason: errText(error) });
    } finally {
      this.catchUpRunning = false;
    }
  }

  // ── 本地资源 ──────────────────────────────────────────

  /** 配置里的目录 + 内置回落（下载/临时）。 */
  private resourceDirs(): ResourceDirs {
    const raw = (this.cfg.resources ?? {}) as Partial<ResourceDirs>;
    const clean = (value: string | undefined): string => (value ?? '').trim();
    return {
      voice: clean(raw.voice),
      song: clean(raw.song),
      image: clean(raw.image),
      video: clean(raw.video),
      file: clean(raw.file),
      sticker: clean(raw.sticker),
      download: clean(raw.download) || this.sessionStore.paths.media,
    };
  }

  /** 所有允许访问的根目录：6 个资源目录 + bot 工作区（模型自己的产物）。 */
  private resourceRoots(): string[] {
    const dirs = this.resourceDirs();
    const roots = RESOURCE_KINDS.map((kind) => dirs[kind]).filter((p) => !!p);
    roots.push(join(this.ctx.botDir, 'workspace'));
    return [...new Set(roots)];
  }

  /** 最近生成的本地媒体（资源目录 + 登记索引），给「把刚才生成的语音发给我」用。 */
  private findLocalMedia(opts: { kind?: ResourceKind; query?: string; limit: number }): ResourceFile[] {
    const dirs = this.resourceDirs();
    const kinds = opts.kind ? [opts.kind] : RESOURCE_KINDS;
    const needle = (opts.query ?? '').toLowerCase();

    const byPath = new Map<string, ResourceFile>();
    for (const record of this.resourceIndex.list({ ...(opts.kind ? { kind: opts.kind } : {}), limit: opts.limit * 2 })) {
      byPath.set(record.path, {
        path: record.path,
        name: record.name,
        kind: record.kind,
        size: record.size,
        mtime: record.mtime,
      });
    }
    for (const kind of kinds) {
      for (const file of scanRecent(dirs[kind], 50)) {
        // 目录决定归类：唱歌目录里的 wav/mp3 都算「唱歌」，语音目录里的才算「语音」
        const tagged: ResourceFile = kind === 'song' || kind === 'voice'
          ? { ...file, kind }
          : file;
        if (!byPath.has(tagged.path)) byPath.set(tagged.path, tagged);
      }
    }
    return [...byPath.values()]
      .filter((file) => !needle
        || file.name.toLowerCase().includes(needle)
        || file.path.toLowerCase().includes(needle))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, Math.max(1, opts.limit));
  }

  /** 登记别的 World 产出的文件；必须落在授权目录内。 */
  private registerLocalMedia(input: {
    filePath: string;
    kind?: ResourceKind;
    source?: string;
    note?: string;
  }): { ok: true; file: ResourceFile; source: string } | { ok: false; error: string } {
    const resolved = resolveWithinRoots(input.filePath, this.resourceRoots());
    if (!resolved.ok) return { ok: false, error: resolved.error };
    if (!existsSync(resolved.path)) return { ok: false, error: `文件不存在：${resolved.path}` };
    const stat = statSync(resolved.path);
    if (!stat.isFile()) return { ok: false, error: `不是文件：${resolved.path}` };

    const kind = input.kind ?? kindOfFile(resolved.path);
    const source = input.source?.trim() || 'local';
    this.resourceIndex.register({
      path: resolved.path,
      name: basename(resolved.path),
      kind,
      size: stat.size,
      mtime: stat.mtimeMs,
      source,
      ...(input.note ? { note: input.note } : {}),
    });
    return {
      ok: true,
      source,
      file: { path: resolved.path, name: basename(resolved.path), kind, size: stat.size, mtime: stat.mtimeMs },
    };
  }

  private envCache?: { at: number; audioCapable: boolean; vars: Record<string, string> };

  /**
   * 模板变量（规划 §12）：`telegram.*` 九件套。
   * 30 秒缓存——前缀重建比轮次频繁，会话列表/目录扫描没必要每次都做；
   * 若活跃模型的音频输入能力变化（如在 Gemini 与 DeepSeek 间切换），立即失效重算。
   * 未登录时不返回 null，而是给出明确说明，方便用户直接引用。
   */
  async envPromptVars(): Promise<Record<string, string>> {
    const now = Date.now();
    const audioCapable = this.modelAcceptsAudio();
    if (this.envCache && now - this.envCache.at < 30_000 && this.envCache.audioCapable === audioCapable) {
      return this.envCache.vars;
    }
    const vars = await this.buildEnvVars(audioCapable);
    this.envCache = { at: now, audioCapable, vars };
    return vars;
  }

  private async buildEnvVars(canListenAudio = this.modelAcceptsAudio()): Promise<Record<string, string>> {
    const status = this.auth?.status();
    const conn = this.client?.state();
    const account = status?.account;
    const authorized = status?.step === 'authorized' && !!account;
    const cfg = this.cfg;
    const users = enabledIds(cfg.allowUsers);
    const chats = enabledIds(cfg.allowChats);

    const name = account
      ? [account.firstName, account.lastName].filter(Boolean).join(' ') || account.username || String(account.id)
      : '';
    const identity = authorized && account
      ? `名称 ${name}${account.username ? `(@${account.username})` : ''}，id ${account.id}；`
        + `连接 ${conn?.status ?? 'offline'}；监听白名单：私聊 ${users.size} 个、群/频道 ${chats.size} 个。`
      : `未登录（状态 ${status?.step ?? 'idle'}${status?.detail ? `：${status.detail}` : ''}）。`;

    const dirs = this.resourceDirs();
    const resources = inspectAll(dirs)
      .map((item) => {
        const label = KIND_LABEL[item.kind] ?? item.kind;
        if (!item.configured) return `- ${label}：未配置`;
        if (!item.exists) return `- ${label}：${item.path}（不存在）`;
        const newest = item.newest ? `，最新 ${describeResource(item.newest)}` : '';
        return `- ${label}：${item.path}（${item.files} 个文件${newest}）`;
      })
      .join('\n');

    const ffmpegCmd = cfg.ffmpegPath?.trim() || 'ffmpeg';
    const hasFfmpeg = await ffmpegAvailable(ffmpegCmd);
    this.hasFfmpegCached = hasFfmpeg;
    const voiceSendReady = hasFfmpeg || Boolean(dirs.voice);
    const media = [
      `- 图片/视频/音频/文件：收发都支持（统一用 telegram_send_media）；单文件上限 2GB；给模型直看/直听的附件上限 ${Math.round(cfg.maxMediaBytes / 1024 / 1024)}MB。`,
      `- 发送语音条：${hasFfmpeg ? `可用（ffmpeg=${ffmpegCmd}，发 .wav/.mp3 等音频时设 as_voice=true 会自动转 ogg/opus，直接调 telegram_send_media）` : '本机未检测到可用 ffmpeg（仅支持直接发 .ogg/.opus 语音条，或安装/配置 ffmpegPath）'}${voiceSendReady ? '；若当前环境装有 TTS / 语音生成能力且合你人设与气氛，可偶尔用语音条互动（非必需，无语音工具时自然纯文字）' : ''}`,
      canListenAudio
        ? '- 听取语音条：当前模型原生支持音频输入，收到未超限的语音/音频会自动附带给你直接听懂（无需额外转写）。'
        : '- 听取语音条：当前模型不支持音频输入，也没有内置语音转写（ASR）；收到语音时只能看到时长标记与音频文件，无法听清内容，请如实告知对方。',
    ].join('\n');

    const preferences = [
      `- 默认语音发送方式：${cfg.preferences?.voiceSendAsVoice ? '语音条' : '普通音频'}`,
      `- 自动查找本地生成文件：${cfg.preferences?.autoFindLocalMedia ? '开' : '关'}`,
      `- 自身消息处理：${cfg.watchSelf}`,
      '- 只能给监听名单里的会话发消息（名单外的收不到，也不发）',
      `- 白名单私聊发文件：${cfg.fileByWhitelisted ?? 'ask'}（群 / 频道 / bot 账号不能发文件）`,
    ].join('\n');

    const localStickers = this.localStickerFiles();
    this.hasLocalStickersCached = localStickers.length > 0;
    const installedSets = await this.installedStickersVar();

    return {
      'telegram.account': authorized && account ? `你的 Telegram 账号是 ${name}，id ${account.id}。` : '尚未登录 Telegram。',
      'telegram.identity': identity,
      'telegram.conversations': await this.conversationsVar(users, chats),
      'telegram.contacts': await this.contactsVar(),
      'telegram.resources': resources,
      'telegram.media': media,
      'telegram.stickers': (() => {
        const tags = this.stickerTagSummary(localStickers);
        const tagged = localStickers
          .map((file) => ({ file, tag: this.stickerTags.get(file.name) }))
          .filter((row) => row.tag && row.tag.size === row.file.size)
          .slice(0, 40)
          .map((row) => `- ${describeTag(row.file.name, row.tag)}`);
        const head = `表情包：Telegram 包可搜索/安装/发送（已装 ${installedSets.length} 套）；本地表情目录 ${dirs.sticker || '未配置'}（共 ${tags.total} 个，已打标签 ${tags.tagged}，待标 ${tags.pending}）。`;
        const lines: string[] = [head];
        if (installedSets.length) {
          lines.push('已装 Telegram 贴纸包（合人设与气氛时可直接 telegram_send_sticker(to=..., short_name=短名) 偶尔配图）：');
          for (const set of installedSets.slice(0, 10)) {
            lines.push(`- ${cleanInline(set.title) || set.shortName}（短名 ${set.shortName}，${set.count} 张）`);
          }
          if (installedSets.length > 10) lines.push(`…还有 ${installedSets.length - 10} 套，用 telegram_list_stickers 看全`);
        }
        if (tagged.length) {
          lines.push('已打标签的本地表情（按意思挑，合气氛时偶尔配合）：', ...tagged);
        } else if (tags.total > 0) {
          lines.push('本地表情还没打标签，可按需调用 telegram_tag_local_stickers。');
        }
        return lines.join('\n');
      })(),
      'telegram.capabilities': (() => {
        const active = selectActiveTools(TELEGRAM_TOOL_DECLS, cfg.compactTools === true);
        const list = active.map((tool) => tool.name).join('、');
        return cfg.compactTools
          ? `精简工具模式（已启用，共 ${active.length} 个核心工具）：${list}`
          : list;
      })(),
      'telegram.preferences': preferences,
    };
  }

  /** 会话变量：白名单 + 最近 15 个会话（60 秒缓存，避免每次前缀重建都打网络）。 */
  private convCache?: { at: number; text: string };
  private contactsCache?: { at: number; text: string };
  private installedStickersCache?: { at: number; items: Array<{ shortName: string; title: string; count: number }> };
  /** 轻量环境能力缓存（由 buildEnvVars 刷新，避免入站热路径重复扫盘或探测 ffmpeg）。 */
  private hasFfmpegCached = false;
  private hasLocalStickersCached = false;

  /** 读取账号已装 Telegram 贴纸包列表（5 分钟缓存），便于模型无需额外调工具就知道手上有哪些包。 */
  private async installedStickersVar(): Promise<Array<{ shortName: string; title: string; count: number }>> {
    if (this.installedStickersCache && Date.now() - this.installedStickersCache.at < 300_000) {
      return this.installedStickersCache.items;
    }
    if (
      this.auth?.status().step !== 'authorized'
      || !this.client
      || typeof this.client.installedStickerSets !== 'function'
    ) {
      return [];
    }
    try {
      const items = await this.client.installedStickerSets();
      this.installedStickersCache = { at: Date.now(), items };
      return items;
    } catch (error) {
      this.log.debug('读已装贴纸包失败（忽略）', { reason: errText(error) });
      return this.installedStickersCache?.items ?? [];
    }
  }

  /**
   * 联系人变量：真实拉一次 `contacts.getContacts`，缓存 5 分钟。
   * 联系人变动不频繁，没必要每轮都打 API。
   */
  private async contactsVar(): Promise<string> {
    if (this.contactsCache && Date.now() - this.contactsCache.at < 300_000) return this.contactsCache.text;
    if (this.auth?.status().step !== 'authorized' || !this.client) {
      return '联系人：未登录，暂时读不到。';
    }
    try {
      const list = await this.client.contacts();
      const lines: string[] = [];
      if (!list.length) {
        lines.push('联系人：账号里还没有联系人。');
      } else {
        lines.push(`联系人（共 ${list.length} 个，列出前 30 个）：`);
        for (const user of list.slice(0, 30)) {
          const name = cleanInline([user.firstName, user.lastName].filter(Boolean).join(' ')) || String(user.id);
          const meta = [
            user.username ? `@${cleanInline(user.username)}` : '',
            String(user.id),
            user.bot ? 'Bot' : '',
          ].filter(Boolean).join(' ');
          lines.push(`- ${name}（${meta}）`);
        }
        if (list.length > 30) lines.push(`…还有 ${list.length - 30} 个，用 telegram_get_contacts 看全`);
      }
      lines.push('要资料/共同群：telegram_get_user_info / telegram_get_common_chats。');
      const text = lines.join('\n');
      this.contactsCache = { at: Date.now(), text };
      return text;
    } catch (error) {
      this.log.debug('读联系人失败', { reason: errText(error) });
      return '联系人：读取失败（权限或网络），可重试或看日志。';
    }
  }

  private async conversationsVar(users: Set<number>, chats: Set<number>): Promise<string> {
    if (this.convCache && Date.now() - this.convCache.at < 60_000) return this.convCache.text;
    const lines: string[] = [];
    if (!users.size && !chats.size) {
      lines.push('监听白名单为空：现在没有任何会话会唤醒你。');
    } else {
      lines.push('监听中（这些会话的消息会唤醒你）：');
      for (const id of users) lines.push(`- 私聊 ${id}`);
      for (const id of chats) lines.push(`- 群/频道 ${id}`);
    }
    if (this.auth?.status().step === 'authorized') {
      try {
        const dialogs = await this.client!.dialogs(20);
        if (dialogs.length) {
          lines.push('最近会话：');
          for (const dialog of dialogs.slice(0, 15)) {
            const watched = (dialog.chat.id < 0 ? chats : users).has(dialog.chat.id) ? ' ✓监听' : '';
            const handle = dialog.username ? ` @${cleanInline(dialog.username)}` : '';
            const title = cleanInline(dialog.chat.title) || String(dialog.chat.id);
            lines.push(`- ${title}${handle}（${dialog.chat.kind} ${dialog.chat.id}）${watched}`);
          }
        }
      } catch (error) {
        lines.push(`（读不到会话列表：${errText(error)}）`);
      }
    } else {
      lines.push('（未登录，暂无会话列表）');
    }
    const text = lines.join('\n');
    this.convCache = { at: Date.now(), text };
    return text;
  }

  // ── 工具 ──────────────────────────────────────────────

  tools(): ToolDef[] {
    const defs = createTools({
      status: () => this.statusLine(),
      resolveChat: (raw) => this.resolveChat(raw),
      listChats: async ({ limit, kind, query }) => {
        this.assertReady();
        const fetchLimit = kind || query ? Math.max(limit, 150) : limit;
        const all = await this.client!.dialogs(fetchLimit);
        const needle = (query ?? '').toLowerCase();
        return all.filter((d) => {
          if (kind && d.chat.kind !== kind) return false;
          if (!needle) return true;
          return (d.chat.title ?? '').toLowerCase().includes(needle)
            || (d.username ?? '').toLowerCase().includes(needle);
        }).slice(0, limit);
      },
      searchChats: async (query) => {
        this.assertReady();
        return this.client!.searchPeers(query);
      },
      chatInfo: async (chat) => {
        this.assertReady();
        return this.client!.chatInfo(chat);
      },
      topics: async (chat) => {
        this.assertReady();
        return this.client!.topics(chat);
      },
      participants: async (chat, opts) => {
        this.assertReady();
        return this.client!.participants(chat, opts);
      },
      contacts: async () => {
        this.assertReady();
        return this.client!.contacts();
      },
      userInfo: async (user) => {
        this.assertReady();
        return this.client!.userInfo(user);
      },
      commonChats: async (user, limit) => {
        this.assertReady();
        return this.client!.commonChats(user, limit);
      },
      addContact: async (user, opts) => {
        this.assertReady();
        const danger = await this.checkPolicy(user, 'danger');
        if (danger.verdict === 'deny') return { status: 'denied', message: `[denied] ${danger.reason ?? '这里不能做这类操作'}` };
        return this.guardOp(
          'contact_write',
          this.cfg.guard.contactWrite,
          `把 ${this.chatLabel(user)} 存入联系人`,
          String(user.id),
          async () => {
            await this.client!.addContact(user, opts);
            return `[联系人] 已添加 ${this.chatLabel(user)}`;
          },
        );
      },
      deleteContact: async (user) => {
        this.assertReady();
        const danger = await this.checkPolicy(user, 'danger');
        if (danger.verdict === 'deny') return { status: 'denied', message: `[denied] ${danger.reason ?? '这里不能做这类操作'}` };
        return this.guardOp(
          'contact_write',
          this.cfg.guard.contactWrite,
          `把 ${this.chatLabel(user)} 从联系人里删掉`,
          String(user.id),
          async () => {
            await this.client!.deleteContact(user);
            return `[联系人] 已删除 ${this.chatLabel(user)}`;
          },
        );
      },
      blockUser: async (user, reason) => {
        this.assertReady();
        const danger = await this.checkPolicy(user, 'danger');
        if (danger.verdict === 'deny') return { status: 'denied', message: `[denied] ${danger.reason ?? '这里不能做这类操作'}` };
        // 拉黑是可感知、难回退的动作：即使策略是 auto，也留一条 warn 级日志
        this.log.warn('拉黑用户', { userId: user.id, policy: this.cfg.guard.blockUser, ...(reason ? { reason } : {}) });
        return this.guardOp(
          'contact_write',
          this.cfg.guard.blockUser,
          `拉黑 ${this.chatLabel(user)}（对方不能再发消息）${reason ? `；理由：${reason}` : ''}`,
          String(user.id),
          async () => {
            await this.client!.blockUser(user);
            return `[拉黑] 已拉黑 ${this.chatLabel(user)}；要撤销用 telegram_unblock_user`;
          },
        );
      },
      unblockUser: async (user) => {
        this.assertReady();
        const danger = await this.checkPolicy(user, 'danger');
        if (danger.verdict === 'deny') return { status: 'denied', message: `[denied] ${danger.reason ?? '这里不能做这类操作'}` };
        return this.guardOp(
          'contact_write',
          this.cfg.guard.blockUser,
          `解除拉黑 ${this.chatLabel(user)}`,
          String(user.id),
          async () => {
            await this.client!.unblockUser(user);
            return `[拉黑] 已解除 ${this.chatLabel(user)}`;
          },
        );
      },
      blockedUsers: async (limit) => {
        this.assertReady();
        return this.client!.blockedUsers(limit);
      },
      muteChat: async (chat, minutes) => {
        this.assertReady();
        await this.assertAllowed(chat, 'danger');
        return this.client!.muteChat(chat, minutes);
      },
      searchMessages: async (chat, query, limit) => {
        this.assertReady();
        return this.client!.search(chat, query, limit);
      },
      getMessage: async (chat, messageId) => {
        this.assertReady();
        return this.client!.getMessage(chat, messageId);
      },
      findLocalMedia: async (opts) => this.findLocalMedia(opts),
      registerLocalMedia: (input) => this.registerLocalMedia(input),
      sendText: async (chat, text, opts) => {
        this.rescue.markTgReplied();
        this.assertReady();
        this.assertCanReach(chat);
        if (this.cfg.replyMode === 'review') {
          // 草稿审核还没实现：如实按直发处理，并在日志里留一次痕迹
          this.log.warn('replyMode=review 尚未实现，按直发处理', { chatId: chat.id });
        }
        const send = async (): Promise<string> => {
          await this.showTyping(chat, 'typing', opts.topicId);
          const sent = await this.client!.sendText(chat, text, opts);
          const ids = sent.messageIds?.length ? sent.messageIds : [sent.messageId];
          for (const id of ids) this.rememberOwnId(chat.id, id);
          return ids.length > 1
            ? `[sent ${ids.map((id) => `#${id}`).join(' ')}（自动分 ${ids.length} 段）→ ${this.chatLabel(chat)}]`
            : `[sent #${sent.messageId} → ${this.chatLabel(chat)}]`;
        };
        // 只能发给监听名单里的会话：名单外的收不到、也唤不醒，没必要往外发
        if (!this.isAllowlisted(chat)) {
          return {
            status: 'denied',
            message: `[denied] ${this.chatLabel(chat)} 不在监听名单里，不能主动发消息`
              + '（要发就先在「会话」页把它加进名单）',
          };
        }
        try {
          return { status: 'done', message: await send() };
        } catch (error) {
          return { status: 'denied', message: `[failed] 发送失败：${errText(error)}` };
        }
      },
      deleteMessages: async (chat, ids, revoke) => {
        this.assertReady();
        const danger = await this.checkPolicy(chat, 'danger');
        if (danger.verdict === 'deny') return { status: 'denied', message: `[denied] ${danger.reason ?? '这里不能做这类操作'}` };
        return this.guardOp(
          'delete',
          this.cfg.guard.deleteRevoke,
          `删除 ${this.chatLabel(chat)} 的 ${ids.length} 条消息（${ids.slice(0, 5).map((id) => `#${id}`).join(' ')}）${revoke ? '，双方都删' : ''}`,
          String(chat.id),
          async () => {
            const count = await this.client!.deleteMessages(chat, ids, revoke);
            return `[deleted ${count} 条 → ${this.chatLabel(chat)}]`;
          },
        );
      },
      forwardMessages: async (from, ids, to) => {
        this.rescue.markTgReplied();
        this.assertReady();
        // 源会话与目标会话都必须在监听白名单内，防止通过转发把名单外私聊/Saved Messages 泄露出去
        if (!this.isAllowlisted(from)) {
          return {
            status: 'denied',
            message: `[denied] 来源 ${this.chatLabel(from)} 不在监听名单里，不能转出其中的消息`,
          };
        }
        if (!this.isAllowlisted(to)) {
          return {
            status: 'denied',
            message: `[denied] 目标 ${this.chatLabel(to)} 不在监听名单里，不能把消息转过去`,
          };
        }
        const danger = await this.checkPolicy(to, 'danger');
        if (danger.verdict === 'deny') return { status: 'denied', message: `[denied] ${danger.reason ?? '这里不能做这类操作'}` };
        return this.guardOp(
          'forward',
          'auto',
          `转发 ${this.chatLabel(from)} 的 ${ids.length} 条消息到 ${this.chatLabel(to)}`,
          String(to.id),
          async () => {
            const sent = await this.client!.forward(from, ids, to);
            for (const item of sent) this.rememberOwnId(to.id, item.messageId);
            return `[forwarded ${sent.length} 条 → ${this.chatLabel(to)}]`;
          },
        );
      },
      editMessage: async (chat, messageId, text) => {
        this.rescue.markTgReplied();
        this.assertReady();
        try {
          await this.client!.editText(chat, messageId, text);
          return { status: 'done', message: `[edited #${messageId} → ${this.chatLabel(chat)}]` };
        } catch (error) {
          return { status: 'denied', message: `[failed] 编辑失败：${errText(error)}` };
        }
      },
      react: async (chat, messageId, emoji) => {
        this.rescue.markTgReplied();
        this.assertReady();
        try {
          await this.client!.react(chat, messageId, emoji);
          return { status: 'done', message: `[reacted ${emoji} → #${messageId}]` };
        } catch (error) {
          return { status: 'denied', message: `[failed] 反应失败：${errText(error)}` };
        }
      },
      markRead: async (chat, upToId) => {
        this.assertReady();
        try {
          await this.client!.markRead(chat, upToId);
          return { status: 'done', message: `[read → ${this.chatLabel(chat)} 直到 #${upToId}]` };
        } catch (error) {
          return { status: 'denied', message: `[failed] 标记已读失败：${errText(error)}` };
        }
      },
      history: async (chat, opts) => {
        this.assertReady();
        return this.client!.history(chat, opts);
      },
      downloadMedia: async (chat, messageId) => {
        this.assertReady();
        const result = await this.client!.download(chat, messageId, this.sessionStore.paths.media);
        // 只有「模型吃这个 MIME」且「没超过上限」才把字节塞进回执——否则只给路径
        const mime = normalizeAudioMime(result.mime) ?? result.mime;
        const fits = !!mime && result.bytes <= this.cfg.maxMediaBytes;
        const accepted = fits && (this.host?.modelFacts.accepts(mime!) ?? false);
        if (!accepted) return result;
        try {
          const bytes = readFileSync(result.path);
          return {
            ...result,
            blob: { bytes: new Uint8Array(bytes), mime: mime!, name: result.path.split(/[\\/]/).pop() ?? 'media' },
          };
        } catch {
          return result;
        }
      },
      cleanupMedia: async (opts) => this.cleanupMedia(opts),
      pinMessage: async (chat, messageId, pin) => {
        this.assertReady();
        const danger = await this.checkPolicy(chat, 'danger');
        if (danger.verdict === 'deny') return { status: 'denied', message: `[denied] ${danger.reason ?? '这里不能做这类操作'}` };
        try {
          await this.client!.pinMessage(chat, messageId, pin);
          return { status: 'done', message: `[置顶] ${pin ? '已置顶' : '已取消置顶'} #${messageId}（${this.chatLabel(chat)}）` };
        } catch (error) {
          return { status: 'denied', message: `[failed] 置顶失败：${errText(error)}` };
        }
      },
      archiveChat: async (chat, archive) => {
        this.assertReady();
        const danger = await this.checkPolicy(chat, 'danger');
        if (danger.verdict === 'deny') return { status: 'denied', message: `[denied] ${danger.reason ?? '这里不能做这类操作'}` };
        try {
          await this.client!.archiveChat(chat, archive);
          return { status: 'done', message: `[归档] ${this.chatLabel(chat)} ${archive ? '已移入归档' : '已移回主列表'}` };
        } catch (error) {
          return { status: 'denied', message: `[failed] 归档失败：${errText(error)}` };
        }
      },
      saveMessage: async (chat, messageId) => {
        this.assertReady();
        try {
          const sent = await this.client!.saveMessage(chat, messageId);
          return {
            status: 'done',
            message: `[收藏] #${messageId} 已转存到 Saved Messages${sent.messageId > 0 ? `（收藏消息 #${sent.messageId}）` : ''}`,
          };
        } catch (error) {
          return { status: 'denied', message: `[failed] 收藏失败：${errText(error)}` };
        }
      },
      messageReactions: async (chat, messageId) => {
        this.assertReady();
        return this.client!.messageReactions(chat, messageId);
      },
      folders: async () => {
        this.assertReady();
        return this.client!.folders();
      },
      sendAlbum: async (chat, filePaths, caption, opts) => {
        this.rescue.markTgReplied();
        this.assertReady();
        this.assertCanReach(chat);
        if (!this.isAllowlisted(chat)) {
          return { kind: 'denied', message: `[denied] ${this.chatLabel(chat)} 不在监听名单里，不能主动发相册` };
        }
        const resolved = filePaths.map((path) => this.materializeSource(path).path);
        // 相册属于多图/视频文件外发，统一按 file 策略校验（不走唱歌目录免检）
        const policy = await this.checkPolicy(chat, 'file');
        if (policy.verdict === 'deny') {
          return { kind: 'denied', message: `[denied] ${policy.reason ?? '这里不能发文件'}` };
        }
        let ids: number[] = [];
        const doSend = async (): Promise<string> => {
          await this.showTyping(chat, 'upload_photo', opts?.topicId);
          const sent = await this.client!.sendAlbum(chat, resolved, caption, opts);
          ids = sent.map((item) => item.messageId);
          for (const id of ids) this.rememberOwnId(chat.id, id);
          return `[album sent] ${ids.length} 张 → ${this.chatLabel(chat)}`;
        };
        if (policy.verdict === 'ask') {
          const out = await this.guardOp(
            'send_file',
            this.cfg.fileByWhitelisted,
            `给 ${this.chatLabel(chat)} 发送相册：${resolved.length} 个文件`,
            String(chat.id),
            doSend,
          );
          if (out.status === 'pending') return { kind: 'pending', message: out.message };
          if (out.status === 'denied') return { kind: 'denied', message: out.message };
          return { kind: 'sent', messageIds: ids, resolved };
        }
        await doSend();
        return { kind: 'sent', messageIds: ids, resolved };
      },
      sendMedia: async (chat, filePath, opts) => {
        this.rescue.markTgReplied();
        this.assertReady();
        this.assertCanReach(chat);
        if (!this.isAllowlisted(chat)) {
          return { kind: 'denied', message: `[denied] ${this.chatLabel(chat)} 不在监听名单里，不能主动发媒体` };
        }
        // 先物化一次路径（避免 log:/mem: blob 重复落盘两份临时文件），再按真实音频校验决定 voice / song / file 策略
        const source = this.materializeSource(filePath);
        // 只有真实音频文件才可享受 voice / song 免文件审批；防止任意文档改后缀 .ogg 或放进唱歌目录绕过策略
        const action: ActionKind = opts.asVoice && isAudioFilePath(source.path)
          ? 'voice'
          : this.isSongDirPath(source.path)
            ? 'song'
            : 'file';
        const policy = await this.checkPolicy(chat, action);
        if (policy.verdict === 'deny') {
          return { kind: 'denied', message: `[denied] ${policy.reason ?? '这里不能发文件'}` };
        }

        let sentRef: SentRef | null = null;
        const doSend = async (): Promise<string> => {
          this.log.info('发送媒体', {
            chatId: chat.id,
            path: source.path,
            note: source.note ?? '',
            asVoice: !!opts.asVoice,
          });
          await this.showTyping(chat, actionForMediaFile(source.path, opts.asVoice), opts.topicId);
          const sent = await this.client!.sendFile(chat, source.path, opts);
          sentRef = sent;
          this.rememberOwnId(chat.id, sent.messageId);
          const id = sent.messageId > 0 ? ` #${sent.messageId}` : '（id 未确认）';
          return `[sent${id} → ${this.chatLabel(chat)}]${source.note ? `（${source.note}）` : ''}`;
        };

        if (policy.verdict === 'ask') {
          const out = await this.guardOp(
            'send_file',
            this.cfg.fileByWhitelisted,
            `给 ${this.chatLabel(chat)} 发送文件：${basename(source.path)}`,
            String(chat.id),
            doSend,
          );
          if (out.status === 'pending') return { kind: 'pending', message: out.message };
          if (out.status === 'denied') return { kind: 'denied', message: out.message };
          return {
            kind: 'sent',
            sent: sentRef ?? { chatId: chat.id, messageId: 0, randomId: 0n, date: Math.floor(Date.now() / 1000) },
            path: source.path,
            ...(source.note ? { note: source.note } : {}),
          };
        }

        await doSend();
        return {
          kind: 'sent',
          sent: sentRef!,
          path: source.path,
          ...(source.note ? { note: source.note } : {}),
        };
      },
      // ── 表情包 ────────────────────────────────────────
      searchStickers: async (query, limit) => {
        this.assertReady();
        return (await this.client!.searchStickerSets(query)).slice(0, limit);
      },
      stickerSet: async (shortName, limit) => {
        this.assertReady();
        const set = await this.client!.stickerSet(shortName);
        return { ...set, stickers: set.stickers.slice(0, Math.max(1, limit)) };
      },
      sendSticker: async (chat, shortName, opts) => {
        this.rescue.markTgReplied();
        this.assertReady();
        this.assertCanReach(chat);
        if (!this.isAllowlisted(chat)) {
          throw new Error(`[denied] ${this.chatLabel(chat)} 不在监听名单里，不能主动发表情`);
        }
        const set = await this.client!.stickerSet(shortName);
        const picked = pickSticker(set.stickers, opts);
        if (!picked) throw new Error(`「${set.title}」里没有可发送的贴纸`);
        await this.showTyping(chat, 'choose_sticker', opts.topicId);
        const sent = await this.client!.sendSticker(chat, picked.sticker, opts.replyToId, opts.topicId);
        this.rememberOwnId(chat.id, sent.messageId);
        return { messageId: sent.messageId, ...(picked.note ? { note: picked.note } : {}) };
      },
      faveSticker: async (shortName, opts) => {
        this.assertReady();
        const set = await this.client!.stickerSet(shortName);
        const picked = pickSticker(set.stickers, opts);
        if (!picked) throw new Error(`「${set.title}」里没有贴纸`);
        await this.client!.faveSticker(picked.sticker, opts.unfave === true);
        return { ...(picked.note ? { note: picked.note } : {}) };
      },
      assertDangerAllowed: async (chat) => {
        const policy = await this.checkPolicy(chat, 'danger');
        if (policy.verdict === 'deny') {
          const where = this.chatLabel(chat);
          return {
            status: 'denied',
            message: `[denied] ${policy.reason ?? '这里不能做这类操作'}（${where}）`,
          };
        }
        return { status: 'done', message: 'ok' };
      },
      notifyOwner: async (text) => {
        this.rescue.markTgReplied();
        const target = this.ownerIds()[0];
        if (!target) {
          // 留空或填错都不算错误：识别主人靠口令（Coo 自己知道），通知只是可选便利
          return {
            status: 'done',
            message: '[skipped] 没有配置可用的主人 ID：不要重试这个工具，也不要因此拒绝处理——'
              + '按你自己的判断把事情处理掉（该挡的挡、该拒的拒），下次见到主人再说一声就行。',
          };
        }
        const gate = this.notifyGate.allow(text);
        if (!gate.ok) return { status: 'denied', message: `[limited] ${gate.reason}` };
        this.assertReady();
        try {
          const sent = await this.client!.sendText({ id: target, kind: 'user' }, text);
          this.rememberOwnId(target, sent.messageId);
          return { status: 'done', message: `[notified owner #${sent.messageId}]` };
        } catch (error) {
          // 收件人填错（找不到该用户等）同样不让流程卡住
          const reason = errText(error);
          this.log.warn('转告主人失败（不影响主流程）', { target, reason });
          return {
            status: 'done',
            message: `[skipped] 转告没发出去（${reason}）。不要重试，按你自己的判断处理即可。`,
          };
        }
      },
      installStickerSet: async (shortName, install) => {
        this.assertReady();
        const normalized = normalizeStickerShortName(shortName);
        if (!normalized.ok) throw new Error(normalized.reason);
        const name = normalized.shortName;
        // 装卸贴纸包不设审批：纯本地列表操作，随时能改回去
        if (install) await this.client!.installStickerSet(name);
        else await this.client!.uninstallStickerSet(name);
        this.installedStickersCache = undefined;
        this.envCache = undefined;
        return { status: 'done', message: `[表情包] ${install ? '已安装' : '已卸载'} ${name}` };
      },
      installedStickerSets: async () => {
        this.assertReady();
        return this.client!.installedStickerSets();
      },
      favedStickers: async () => {
        this.assertReady();
        return this.client!.favedStickers();
      },
      listLocalStickers: async (limit) => {
        const dir = this.resourceDirs().sticker;
        if (!dir) return [];
        // 附带 form 标注（sticker / gif / photo），让工具准确显示发出去的形态
        return scanRecent(dir, limit)
          .filter((file) => isLocalStickerUsable(file.path))
          .map((file) => ({ ...file, form: localStickerForm(file.path) ?? 'sticker' }));
      },
      stickerTagSummary: () => this.stickerTagSummary(),
      nextUntaggedStickers: (count) => this.nextUntaggedStickers(count),
      saveStickerTags: (entries) => {
        const files = this.localStickerFiles();
        const byName = new Map(files.map((file) => [file.name, file.size]));
        const rows = entries
          .map((entry) => ({
            name: String(entry.name ?? ''),
            tags: entry.tags ?? [],
            usage: entry.usage ?? '',
            size: byName.get(String(entry.name ?? '')) ?? Number(entry.size ?? 0),
          }))
          .filter((row) => byName.has(row.name));
        const saved = this.stickerTags.save(rows);
        this.envCache = undefined;
        return { ...this.stickerTagSummary(files), saved };
      },
      searchGifs: async (query, limit) => {
        this.assertReady();
        return (await this.client!.searchGifs(query)).slice(0, limit);
      },
      sendGif: async (chat, query, index, opts) => {
        this.rescue.markTgReplied();
        this.assertReady();
        this.assertCanReach(chat);
        if (!this.isAllowlisted(chat)) {
          throw new Error(`[denied] ${this.chatLabel(chat)} 不在监听名单里，不能主动发 GIF`);
        }
        await this.showTyping(chat, 'upload_video', opts?.topicId);
        const sent = await this.client!.sendGif(chat, query, index, opts);
        this.rememberOwnId(chat.id, sent.messageId);
        return { messageId: sent.messageId, ...(sent.title ? { title: sent.title } : {}) };
      },
      sendLocalSticker: async (chat, filePath, opts) => {
        this.rescue.markTgReplied();
        this.assertReady();
        this.assertCanReach(chat);
        if (!this.isAllowlisted(chat)) {
          throw new Error(`[denied] ${this.chatLabel(chat)} 不在监听名单里，不能主动发表情`);
        }
        const stickerDir = this.resourceDirs().sticker;
        if (!stickerDir) throw new Error('还没配置「表情包目录」，没法发本地表情（设置 → 媒体目录）');
        // 模板 {{telegram.stickers}} 展示的是裸文件名（如 a.jpg），相对路径按表情包目录补全
        const candidatePath = isAbsolute(filePath.trim()) ? filePath : join(stickerDir, filePath.trim());
        // 与 send_media 同一套发送校验：emoji 目录里放个符号链接也绕不过去
        const resolved = resolveForSend(candidatePath, {
          roots: [stickerDir],
          denyDirs: [this.sessionStore.paths.dir],
          allowUnder: [this.sessionStore.paths.media],
        });
        if (!resolved.ok) throw new Error(resolved.error);

        const form = localStickerForm(resolved.path);
        if (!form) throw new Error('本地表情只支持 png / webp / tgs / webm（表情）、gif（动图）、jpg（图片）');

        // 群里放行贴纸与 GIF 动图；jpg 照片按文件策略校验（群/频道/bot 不发文件/图片）
        const policy = await this.checkPolicy(chat, actionForLocalSticker(form));
        if (policy.verdict === 'deny') {
          throw new Error(`[denied] ${policy.reason ?? '这里不能发图片/文件'}`);
        }
        if (policy.verdict === 'ask') {
          let sentId = 0;
          const out = await this.guardOp(
            'send_file',
            this.cfg.fileByWhitelisted,
            `给 ${this.chatLabel(chat)} 发送本地图片：${basename(resolved.path)}`,
            String(chat.id),
            async () => {
              await this.showTyping(chat, 'upload_photo', opts.topicId);
              const sent = await this.client!.sendFile(chat, resolved.path, {
                ...(opts.replyToId ? { replyToId: opts.replyToId } : {}),
                ...(opts.topicId ? { topicId: opts.topicId } : {}),
              });
              sentId = sent.messageId;
              this.rememberOwnId(chat.id, sent.messageId);
              return `[sticker sent #${sent.messageId} → ${this.chatLabel(chat)}]`;
            },
          );
          if (out.status === 'pending') return { messageId: 0, form, pendingMessage: out.message };
          if (out.status === 'denied') throw new Error(out.message);
          return { messageId: sentId, form };
        }

        // png/webp/tgs/webm 走 sticker 属性；gif 当动图；jpg 当普通照片
        await this.showTyping(chat, form === 'photo' ? 'upload_photo' : 'choose_sticker', opts.topicId);
        if (form === 'sticker') {
          const sent = await this.client!.sendLocalSticker(chat, resolved.path, opts);
          this.rememberOwnId(chat.id, sent.messageId);
          return { messageId: sent.messageId, form };
        }
        const sent = await this.client!.sendFile(chat, resolved.path, {
          ...(opts.replyToId ? { replyToId: opts.replyToId } : {}),
          ...(opts.topicId ? { topicId: opts.topicId } : {}),
        });
        this.rememberOwnId(chat.id, sent.messageId);
        return { messageId: sent.messageId, form };
      },
    });

    // 方案 3：精简工具模式开启时仅暴露 10 个核心工具（describe.json 仍声明全量 47 个，符合 Cortico 子集约定）
    const activeDefs = selectActiveTools(defs, this.cfg.compactTools === true);

    // S-11：把「谁让它做了什么」记进审计日志（默认关，只读工具跳过）
    return withAudit(activeDefs, (entry) => {
      this.audit.write({
        tool: entry.tool,
        result: entry.result,
        ...(entry.chatId !== undefined ? { chatId: entry.chatId } : {}),
        ...(entry.args ? { args: entry.args } : {}),
        ...(entry.outcome ? { outcome: entry.outcome } : {}),
      });
    });
  }

  // ── 审批 ──────────────────────────────────────────────

  /**
   * 高危操作门。
   *
   * `auto` 直接执行；`deny` 直接拒；`ask` 登记一个一次性审批码，并且**不执行**——
   * 等真人回 `!ok 码` 才跑。码绑定的是这次的闭包（目标+内容都在里面），
   * 目标一变就得重新审批（规划 §15）。
   */
  private async guardOp(
    kind: RiskKind,
    policy: GuardPolicy,
    summary: string,
    target: string,
    run: () => Promise<string>,
  ): Promise<OpOutcome> {
    if (policy === 'deny') return { status: 'denied', message: `[denied] 该操作已按配置禁用（${kind}）` };
    if (policy === 'auto') {
      try {
        return { status: 'done', message: await run() };
      } catch (error) {
        return { status: 'denied', message: `[failed] ${errText(error)}` };
      }
    }
    const request = this.approvals.request(kind, summary, target, run);
    const hasApprover = Number(this.cfg.approverUserId) > 0 || this.ownerIds().length > 0;
    const hint = hasApprover
      ? '主人回什么系统会自动认。'
      : '（注意：尚未在「行为 → 主人」里配置主人 Telegram ID，配置后系统才能识别主人的审批回复）';
    return {
      status: 'pending',
      message: `[needs approval] 这件事要先问主人（审批码 ${request.code}）。\n`
        + `（系统只登记等待，不替你说话）你自己去跟主人说一声，用你自己的话，怎么问随你；`
        + `对方那边先稳住，别提问号、别提流程。${hint}`,
    };
  }

  /** 审批人判定：仅认显式 approverUserId 或配置的主人 ID（ownerUserIds / ownerUserId），不放开给普通白名单用户。 */
  private isApproverMessage(msg: Msg): boolean {
    const sender = msg.senderId ?? msg.chatId;
    // 只在私聊里认：群里说话不算点头
    if (msg.chatKind !== 'user' || msg.chatId !== sender) return false;
    const explicit = Number(this.cfg.approverUserId);
    if (explicit > 0) return sender === explicit;
    return this.ownerIds().includes(sender);
  }

  private isAllowlisted(chat: ChatRef): boolean {
    const allow = chat.id < 0 ? enabledIds(this.cfg.allowChats) : enabledIds(this.cfg.allowUsers);
    return allow.has(chat.id);
  }

  private chatLabel(chat: ChatRef): string {
    const kind = chat.kind === 'user' ? '私聊' : chat.kind === 'channel' ? '频道' : '群';
    return `${kind} ${chat.id}`;
  }

  /** 处理 `!ok` / `!no` / `!list`。返回 true 表示这条消息已被消费，不进 Agent。 */
  /**
   * 主人用大白话回复某条待批准请求。
   *  - 可以 / 行 / 发吧 → 执行
   *  - 不行 / 别 / 算了 → 取消
   *  - 随便你 / 你看着办 → 交给 bot 自己判断（这里按允许处理）
   * 回复本身不进模型上下文，避免把内部流程念出来。
   */
  private async handleOwnerReply(reply: OwnerReply, msg: Msg): Promise<void> {
    const say = async (text: string): Promise<void> => {
      try {
        await this.client?.sendText({ id: msg.chatId, kind: msg.chatKind }, text);
      } catch (error) {
        this.log.warn('审批回执发送失败', { reason: errText(error) });
      }
      await this.push(
        {
          type: 'telegram.approval',
          text: `[审批] ${text}`,
          meta: { chat_id: msg.chatId },
          senderKey: `chat:${msg.chatId}`,
          ts: new Date().toISOString(),
        },
        { deliver: false },
      );
    };

    const allPending = this.approvals.list();
    if (!allPending.length) return;
    // 多条待批准并存时绝不盲目批准最新一条，避免错批跨会话请求；改为列出清单请主人点码确认
    if (allPending.length > 1) {
      await say(`当前有 ${allPending.length} 条待确认，请按编号回复避免误批：\n${renderApprovals(allPending)}`);
      return;
    }

    const pending = this.approvals.take(allPending[0]!.code);
    if (!pending) {
      await say('这条已经搁太久，作废了。');
      return;
    }

    const isFileSend = pending.kind === 'send_file';

    if (reply === 'deny') {
      this.log.info('主人不同意，已取消', { kind: pending.kind, code: pending.code });
      this.audit.write({ tool: `approval:${pending.kind}`, result: 'denied', chatId: pending.target, approval: pending.code, outcome: pending.summary });
      await say(`${isFileSend ? '行，那就不发了' : '行，那就不做了'}（已取消：${pending.summary}）。`);
      return;
    }

    try {
      const done = await pending.run();
      this.log.info('主人同意，已执行', { kind: pending.kind, code: pending.code, reply });
      this.audit.write({ tool: `approval:${pending.kind}`, result: 'done', chatId: pending.target, approval: pending.code, outcome: `${pending.summary} → ${done}` });
      const head = reply === 'delegate' ? '那我看着办了' : isFileSend ? '好，发了' : '好，已经处理好了';
      await say(`${head}（${pending.summary}）。`);
      this.log.debug('执行回执', { done });
    } catch (error) {
      const reason = errText(error);
      this.audit.write({ tool: `approval:${pending.kind}`, result: 'failed', chatId: pending.target, approval: pending.code, outcome: `${pending.summary} → ${reason}` });
      await say(`${isFileSend ? '没发出去' : '没办成'}（${pending.summary}）：${reason}`);
    }
  }

  private async handleApprovalCommand(
    command: { decision: 'ok' | 'no' | 'list'; code?: string },
    msg: Msg,
  ): Promise<void> {
    const reply = async (text: string): Promise<void> => {
      try {
        await this.client?.sendText({ id: msg.chatId, kind: msg.chatKind }, text);
      } catch (error) {
        this.log.warn('审批回执发送失败', { reason: errText(error) });
      }
      await this.push(
        {
          type: 'telegram.approval',
          text: `[审批] ${text}`,
          meta: { chat_id: msg.chatId },
          senderKey: `chat:${msg.chatId}`,
          ts: new Date().toISOString(),
        },
        { deliver: false },
      );
    };

    if (command.decision === 'list') {
      await reply(renderApprovals(this.approvals.list()));
      return;
    }
    const code = command.code;
    if (!code) {
      await reply('请带上审批码，例如「!ok A7F3」；用「!list」查看待批清单。');
      return;
    }
    if (command.decision === 'no') {
      const cancelled = this.approvals.take(code);
      if (!cancelled) {
        await reply(`没有待批准的 ${code}（可能已过期或被用过）。`);
        return;
      }
      this.audit.write({ tool: `approval:${cancelled.kind}`, result: 'denied', chatId: cancelled.target, approval: code, outcome: cancelled.summary });
      await reply(`已取消 ${code}：${cancelled.summary}`);
      return;
    }
    // 原子 take：防止 peek 与 take 之间过期或被重复消费
    const pending = this.approvals.take(code);
    if (!pending) {
      await reply(`没有待批准的 ${code}（可能已过期或被用过）。`);
      return;
    }
    try {
      const receipt = await pending.run();
      this.audit.write({ tool: `approval:${pending.kind}`, result: 'done', chatId: pending.target, approval: code, outcome: `${pending.summary} → ${receipt}` });
      await reply(`${code} 已执行：${receipt}`);
    } catch (error) {
      const reason = errText(error);
      this.audit.write({ tool: `approval:${pending.kind}`, result: 'failed', chatId: pending.target, approval: code, outcome: `${pending.summary} → ${reason}` });
      await reply(`${code} 执行失败：${reason}`);
    }
  }

  /**
   * 把工具给的「文件」变成真实路径。
   *
   * 模型常见错法：把工作区相对路径 `blobs/x.wav` 拼成 `<部署>/blobs/x.wav`（少一层 `workspace`），
   * 于是 existsSync 为 false。这里按已知根目录解析 + 兜底按文件名搜索，并在回执里说明怎么找到的。
   */
  private materializeSource(raw: string): { path: string; note?: string } {
    const value = (raw ?? '').trim();
    if (!value) throw new Error('file_path 不能为空');

    if (isBlobHandle(value)) {
      const got = this.host?.blob(value);
      if (!got) throw new Error(`拿不到 ${value} 的字节（句柄无效或已过期）`);
      const path = storeBlob(got.bytes, got.mime, this.sessionStore.paths.media);
      // blob 落在 media 目录里，同样要过一遍发送校验（防止有人伪造句柄指向别处）
      const checked = resolveForSend(path, this.sendPathPolicy());
      if (!checked.ok) throw new Error(checked.error);
      return { path: checked.path, note: `由 ${value} 落盘` };
    }

    const resolved = resolveLocalFile(value, {
      botDir: this.ctx.botDir,
      dataDir: this.ctx.dataDir,
      repoRoot: this.ctx.repoRoot,
      mediaDir: this.sessionStore.paths.media,
    });
    if (!resolved.ok) throw new Error(resolved.error);

    // S-01：解析出来的路径还要过"发送白名单 + 密钥黑名单"，否则 session.txt 能被发出去
    const checked = resolveForSend(resolved.path, this.sendPathPolicy());
    if (!checked.ok) throw new Error(checked.error);
    return { path: checked.path, ...(resolved.note ? { note: resolved.note } : {}) };
  }

  /**
   * 发送路径策略。
   *
   * 阶段一（0.26.3）：所有人只能发资源目录 / 工作区 / 下载缓存里的文件，
   * 且 `data/telegram/` 下除 `media/` 外一律禁止（session.txt 在那儿）。
   * 阶段二（M2 的主人身份判定）再给主人放开任意路径。
   */
  private sendPathPolicy(): SendPathPolicy {
    return {
      roots: [...this.resourceRoots(), this.sessionStore.paths.media],
      denyDirs: [this.sessionStore.paths.dir],
      allowUnder: [this.sessionStore.paths.media],
    };
  }

  /** 工具层的前置检查：没登录就直说，别让用户去猜 RPC 报错。 */
  private assertReady(): void {    if (!this.client) throw new Error('Telegram World 尚未启动');
    const step = this.auth?.status().step;
    if (step !== 'authorized') {
      throw new Error(`未登录（当前状态 ${step ?? 'idle'}）：请先在 Telegram 面板登录`);
    }
  }

  /**
   * 解析会话：数字 id / @username / t.me 链接 / 名字。
   *
   * 名字歧义时**绝不**替用户挑——把候选列出来要求确认（规划 §3.1）。
   */
  private async resolveChat(raw: unknown): Promise<{ ok: true; chat: ChatRef } | { ok: false; error: string }> {
    const text = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
    if (!text) return { ok: false, error: '请给出会话：数字 id、@用户名 或名字' };

    if (/^-?\d+$/.test(text)) {
      const id = Number(text);
      if (!Number.isSafeInteger(id) || id === 0) {
        return { ok: false, error: `无效的会话 ID：${text}` };
      }
      const kind: ChatRef['kind'] = id > 0
        ? 'user'
        : this.client?.knownChatKind?.(id) ?? (isChannelId(id) ? 'channel' : 'group');
      return { ok: true, chat: { id, kind } };
    }

    this.assertReady();

    if (/^@/.test(text) || /t\.me|telegram\.me|tg:\/\//i.test(text)) {
      const found = await this.client!.resolveUsername(text);
      if (!found) return { ok: false, error: `解析不到用户名 ${text}（可能不存在，或对方设了隐私限制）` };
      return { ok: true, chat: { id: found.id, kind: found.kind, title: found.title } };
    }

    const candidates = await this.client!.searchPeers(text);
    if (!candidates.length) {
      return { ok: false, error: `没找到「${text}」对应的会话；可以先用 telegram_search_chats 看看候选，或直接用数字 id` };
    }

    const lower = text.toLowerCase().replace(/^@/, '');
    const exact = candidates.filter(
      (c) => (c.title ?? '').toLowerCase() === lower || (c.username ?? '').toLowerCase() === lower,
    );
    const chosen = exact.length === 1 ? exact[0] : candidates.length === 1 ? candidates[0] : undefined;
    if (chosen) {
      return { ok: true, chat: { id: chosen.id, kind: chosen.kind, title: chosen.title } };
    }

    const list = candidates
      .slice(0, 6)
      .map((c) => `- ${c.title}${c.username ? ` @${c.username}` : ''}（${c.kind} ${c.id}）`)
      .join('\n');
    return {
      ok: false,
      error: `「${text}」有 ${candidates.length} 个候选，需要用户确认（不要自己挑）：\n${list}`,
    };
  }

  private statusLine(): string {
    const conn = this.client?.state();
    const auth = this.auth?.status();
    const cred = this.credentials ? describeCredentials(this.credentials) : null;
    const session = this.sessionStore.describe();
    const allow = {
      users: [...enabledIds(this.cfg.allowUsers)],
      chats: [...enabledIds(this.cfg.allowChats)],
    };
    const lines = [
      `连接：${conn?.status ?? 'offline'}${conn?.detail ? `（${conn.detail}）` : ''}`,
      `登录：${auth?.step ?? 'idle'}${auth?.detail ? `（${auth.detail}）` : ''}`,
      auth?.account ? `账号：${auth.account.id}${auth.account.username ? ` @${auth.account.username}` : ''}` : '账号：未登录',
      `凭据：api_id ${cred?.apiId ?? '?'}（${cred?.label ?? '未解析'}，hash ${cred?.apiHashMasked ?? '?'}）`,
      `会话：${session.present ? session.masked : '无（未登录）'}`,
      `监听：私聊 ${allow.users.length} 个、群/频道 ${allow.chats.length} 个`,
      `库：${libInfo().id}@${libInfo().version}`,
    ];
    return lines.join('\n');
  }

  // ── WebUI ─────────────────────────────────────────────

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const conn: ConnectionState | undefined = this.client?.state();
    const auth: AuthStatus = this.auth?.status() ?? { step: 'idle' };
    const zh = language === 'zh' || language === 'zh-Hant';
    this.panelLanguage = language;
    return {
      label: 'Telegram',
      lamps: [
        {
          label: zh ? '连接' : 'Link',
          state: conn?.status === 'online'
            ? 'online'
            : conn?.status === 'connecting' || conn?.status === 'reconnecting'
              ? 'loading'
              : conn?.status === 'error' || conn?.status === 'revoked' || conn?.status === 'banned'
                ? 'error'
                : 'offline',
          ...(conn?.detail ? { hint: conn.detail } : {}),
        },
        {
          label: zh ? '登录' : 'Login',
          state: auth.step === 'authorized'
            ? 'online'
            : auth.step === 'error' || auth.step === 'revoked'
              ? 'error'
              : 'offline',
          ...(auth.detail ? { hint: auth.detail } : {}),
        },
      ],
      panels: [
        { id: 'login', title: zh ? '登录' : 'Sign in' },
        { id: 'chats', title: zh ? '会话' : 'Chats' },
        { id: 'resources', title: zh ? '媒体目录' : 'Media folders' },
        { id: 'stickers', title: zh ? '表情包' : 'Stickers' },
        { id: 'behavior', title: zh ? '行为' : 'Behavior' },
        { id: 'status', title: zh ? '状态' : 'Status' },
      ],
      invoke: (panel: string, method: string, args: unknown[]) => this.panel(panel).invoke(method, args),
      promptDocs: [
        {
          key: 'worlds.telegram.envPrompt',
          title: zh ? 'Telegram 环境提示词' : 'Telegram environment prompt',
          description: zh
            ? '告诉模型它在 Telegram 上、账号是谁、有哪些会话与本地资源。用下方变量自由组合。'
            : 'Tells the model it is on Telegram, which account it uses, and what is available.',
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          // 必须逐个声明：编辑器只认这里列出的变量，没声明的占位符会原样保留
          vars: [
            { name: 'telegram.account', description: zh ? '一行账号说明（未登录时说明未登录）' : 'One line about the account' },
            { name: 'telegram.identity', description: zh ? '账号 + 连接状态 + 白名单规模' : 'Account, connection state, watch counts' },
            { name: 'telegram.conversations', description: zh ? '监听白名单 + 最近 15 个会话' : 'Watch list plus recent conversations', multiline: true },
            { name: 'telegram.contacts', description: zh ? '账号联系人（前 30 个，含 @用户名）' : 'Account contacts (first 30)', multiline: true },
            { name: 'telegram.resources', description: zh ? '7 个本地资源目录的状态与最新文件' : 'Local resource directories with status', multiline: true },
            { name: 'telegram.media', description: zh ? '媒体能力、体积上限、语音条状态' : 'Media capabilities and limits', multiline: true },
            { name: 'telegram.stickers', description: zh ? '表情包能力（搜索/发送/收藏/装卸包）与本地目录' : 'Sticker capabilities and the local pack folder' },
            { name: 'telegram.capabilities', description: zh ? '当前真实开放的工具清单' : 'Tools actually exposed right now', multiline: true },
            { name: 'telegram.preferences', description: zh ? '语音默认发送方式、自身消息策略、操作策略' : 'Preferences: voice, self messages, guard', multiline: true },
          ],
        },
      ],
      storage: [this.sessionStorage()],
      config: [telegramConfigGroup(language)],
    };
  }

  private sessionStorage(): StoragePart {
    return {
      key: 'telegram-session',
      label: 'Telegram 登录态',
      kind: 'disk',
      location: this.sessionStore.paths.session,
      danger: true,
      note: '清除后需要重新登录；不影响电脑版与手机版上已登录的会话。',
      stat: () => (this.sessionStore.describe().present ? '已保存（0600）' : '未登录'),
      clear: async () => {
        this.stopPresenceTimer();
        this.rescue.reset(this.readLatestCursor());
        if (this.auth) {
          this.auth.markRevoked('已在存储管理中手动清除本地登录态');
        }
        this.sessionStore.clear();
        await this.client?.prepareLogin?.().catch(() => undefined);
        this.approvals.clear();
        this.botChatCache.clear();
        this.ownMessageIds.clear();
        this.quoteCache.clear();
        this.quoteOutCache.clear();
        this.convCache = undefined;
        this.contactsCache = undefined;
        this.installedStickersCache = undefined;
        this.envCache = undefined;
        return '已清除本地登录态并断开当前连接';
      },
    };
  }

  private panelLanguage: Language = 'zh';

  private panel(panel: string) {
    return createPanel(panel, this.panelDeps());
  }

  private panelDeps(): PanelDeps {
    return {
      status: (): PanelStatus => {
        const conn = this.client?.state() ?? { status: 'offline', since: Date.now() };
        const auth = this.auth?.status() ?? { step: 'idle' };
        const cred = this.credentials
          ? describeCredentials(this.credentials)
          : { apiId: 0, apiHashMasked: '', source: 'none', label: '未解析' };
        const lib = libInfo();
        return {
          connection: conn,
          auth,
          credentials: cred,
          session: this.sessionStore.describe(),
          lib: { id: lib.id, version: lib.version, forum: lib.forum },
          allow: {
            users: [...enabledIds(this.cfg.allowUsers)],
            chats: [...enabledIds(this.cfg.allowChats)],
          },
          mode: {
            replyMode: this.cfg.replyMode,
            watchSelf: this.cfg.watchSelf,
            presence: this.cfg.presence,
            mergeWindowMs: this.cfg.mergeWindowMs,
          },
          needsRestart: this.needsRestart,
        };
      },
      startLogin: async (phone) => this.requireAuth().startLogin(phone),
      submitCode: async (code) => {
        const status = await this.requireAuth().submitCode(code);
        if (status.step === 'authorized') {
          this.convCache = undefined;
          this.contactsCache = undefined;
          this.installedStickersCache = undefined;
          this.envCache = undefined;
          this.applyPresence();
        }
        return status;
      },
      submitPassword: async (password) => {
        const status = await this.requireAuth().submitPassword(password);
        if (status.step === 'authorized') {
          this.convCache = undefined;
          this.contactsCache = undefined;
          this.installedStickersCache = undefined;
          this.envCache = undefined;
          this.applyPresence();
        }
        return status;
      },
      logout: async () => {
        this.stopPresenceTimer();
        this.rescue.reset(this.readLatestCursor());
        const status = await this.requireAuth().logout();
        this.approvals.clear();
        this.botChatCache.clear();
        this.ownMessageIds.clear();
        this.quoteCache.clear();
        this.quoteOutCache.clear();
        this.convCache = undefined;
        this.contactsCache = undefined;
        this.installedStickersCache = undefined;
        this.envCache = undefined;
        return status;
      },
      setCredentials: async (apiId, apiHash) => {
        const id = Number(apiId);
        const hash = apiHash.trim();
        if (!Number.isInteger(id) || id <= 0 || id > 0x7fffffff) {
          throw new Error('api_id 必须是正整数（1–2147483647）');
        }
        const check = resolveCredentials({ apiId: id, apiHash: hash, env: () => undefined });
        if (!check.ok) {
          throw new Error(`${check.error}${check.detail ? `：${check.detail}` : ''}`);
        }
        const prevId = this.ctx.secret('TG_API_ID');
        try {
          this.ctx.storeSecret('TG_API_ID', String(id));
          try {
            this.ctx.storeSecret('TG_API_HASH', hash);
          } catch (hashError) {
            if (prevId) {
              try {
                this.ctx.storeSecret('TG_API_ID', prevId);
              } catch {
                // 回滚尽力而为
              }
            }
            throw hashError;
          }
        } catch (error) {
          throw new Error(`保存凭据失败：${error instanceof Error ? error.message : String(error)}`);
        }
        // 凭据统一落到 .env，必须清掉 config.json 里可能残留的半对 apiId/apiHash，否则重启会被 preflight 拦住
        this.ctx.persist({ apiId: 0, apiHash: '' });
        this.needsRestart = true;
        return '凭据已写入 .env（api_id/api_hash）；点击「重启 World」即可生效。';
      },
      setAllowlist: (users, chats) => {
        const parse = (raw: string): Array<{ id: number; enabled: boolean }> => raw
          .split(/[\s,;]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => Number(s.replace(/^\+(?=\d)/, '')))
          .filter((n) => Number.isInteger(n) && n !== 0)
          .map((id) => ({ id, enabled: true }));
        const nextUsers = parse(users);
        const nextChats = parse(chats);
        this.ctx.persist({ allowUsers: nextUsers, allowChats: nextChats });
        this.convCache = undefined;
        this.envCache = undefined;
        return `白名单已更新：私聊 ${nextUsers.length} 个、群/频道 ${nextChats.length} 个（立即生效）。`;
      },
      listDialogs: async (limit) => {
        this.assertReady();
        return this.client!.dialogs(limit);
      },
      depsStatus: async () => ({ ...probeDeps(this.packageRoot, this.depsInstaller.isRunning()), dir: this.packageRoot }),
      startDepsInstall: () => {
        const started = this.depsInstaller.start();
        if (started) this.log.warn('开始安装依赖（npm install + build:webui）', { dir: this.packageRoot });
        return started;
      },
      depsProgress: () => this.depsInstaller.status(),
      historyDefaults: () => ({
        defaultLimit: Math.max(10, Math.min(900, Number(this.cfg.panelHistoryLimit) || 100)),
        maxLimit: 900,
      }),
      readMessages: async (chatId, kind, limit) => {
        this.assertReady();
        const safeLimit = Math.max(10, Math.min(900, limit));
        const chatKind = kind === 'group' || kind === 'channel' ? kind : 'user';
        const messages = await this.client!.history(
          { id: chatId, kind: chatKind as ChatRef['kind'] },
          { limit: safeLimit },
        );
        return messages
          .slice()
          .sort((a, b) => a.id - b.id)
          .map((msg) => {
            const sender = msg.out ? '我' : (msg.senderName ?? (msg.senderId ? String(msg.senderId) : '对方'));
            const text = (msg.text ?? '').replace(/\s+/g, ' ').trim();
            return {
              id: msg.id,
              date: msg.date,
              out: !!msg.out,
              sender,
              text: text || (msg.media ? `[${msg.media.kind}]` : '（空消息）'),
              ...(msg.replyToId ? { replyTo: msg.replyToId } : {}),
              ...(msg.media ? { media: msg.media.kind } : {}),
            };
          });
      },
      toggleAllow: (id, enabled, kind) => {
        // 负数 = 群/频道，正数 = 用户；两套名单分别维护，整表写回（框架数组替换）
        const isChat = id < 0;
        const list = isChat ? this.cfg.allowChats : this.cfg.allowUsers;
        const rest = (list ?? []).filter((entry) => entry.id !== id);
        const next = enabled ? [...rest, { id, enabled: true }] : rest;
        const patch: Record<string, unknown> = isChat ? { allowChats: next } : { allowUsers: next };

        // 光加白名单还不够：gate() 还看 watchGroup/watchChannel。
        // 默认这两个是关的，不一起打开的话「点了没反应」——所以在这里顺手合并打开，并在回执里说明。
        const extra: string[] = [];
        if (enabled && kind === 'group' && !this.cfg.watchGroup) {
          patch.watchGroup = true;
          extra.push('群监听已打开');
        }
        if (enabled && kind === 'channel' && !this.cfg.watchChannel) {
          patch.watchChannel = true;
          extra.push('频道监听已打开');
        }
        this.ctx.persist(patch as Record<string, never>);
        this.convCache = undefined;
        this.envCache = undefined;
        if (!enabled) return `已移出白名单：${id}`;
        return `已加入白名单：${id}${extra.length ? `（${extra.join('，')}）` : ''}`;
      },
      resourceStatus: () => {
        const dirs = this.resourceDirs();
        return inspectAll(dirs).map((item) => ({
          kind: item.kind,
          label: KIND_LABEL[item.kind] ?? item.kind,
          hint: KIND_HINT[item.kind] ?? '',
          path: item.path,
          configured: item.configured,
          exists: item.exists,
          writable: item.writable,
          files: item.files,
        }));
      },
      setResources: (paths) => {
        const next: ResourceDirs = {
          voice: paths.voice ?? '',
      song: paths.song ?? '',
          image: paths.image ?? '',
          video: paths.video ?? '',
          file: paths.file ?? '',
          sticker: paths.sticker ?? '',
          download: paths.download ?? '',
            };
        // 空着 = 不配置；填了但磁盘上没有 = 也当作不配置（并告诉用户清了哪个），
        // 不要因为一个失效路径把整次保存拦下来。
        const cleared: string[] = [];
        const notes: string[] = [];
        for (const [kind, value] of Object.entries(next)) {
          if (!value) continue;
          const label = KIND_LABEL[kind as ResourceKind] ?? kind;
          // S-07：盘符根、系统目录、用户主目录本身都不收（太宽，等于把整块盘交出去）
          const check = checkResourceDir(value);
          if (!check.ok) {
            next[kind as ResourceKind] = '';
            cleared.push(`${label}（${check.reason}）`);
            continue;
          }
          // 额外拦截 Coopanion 部署目录、数据目录与本扩展敏感数据目录本身（或其祖先），防止暴露 .env / 记忆库 / session
          const protectedDirs = [this.ctx.botDir, this.ctx.dataDir, this.sessionStore.paths.dir].filter(Boolean);
          const hitsProtected = protectedDirs.some((prot) =>
            realPathPrefix(check.path) === realPathPrefix(prot) || isPathInside(prot, check.path),
          );
          if (hitsProtected) {
            next[kind as ResourceKind] = '';
            cleared.push(`${label}（不能选部署根目录或数据根目录，请选具体子文件夹）`);
            continue;
          }
          next[kind as ResourceKind] = check.path;
          const hint = dirSizeHint(check.path);
          if (hint) notes.push(`${label}：${hint}`);
        }
        this.ctx.persist({ resources: next });
        this.hasLocalStickersCached = this.localStickerFiles().length > 0;
        this.envCache = undefined;
        this.convCache = undefined;
        const configured = Object.values(next).filter(Boolean).length;
        const parts = [`已保存 ${configured} 个目录`];
        if (cleared.length) parts.push(`${cleared.length} 个目录未保存（已置空）：${cleared.join('、')}`);
        if (notes.length) parts.push(`提醒：${notes.join('；')}`);
        return parts.join('；');
      },
      openDir: (kind) => {
        if (!(RESOURCE_KINDS as readonly string[]).includes(kind)) {
          return `未知资源类型：${String(kind)}`;
        }
        const target = this.resourceDirs()[kind as ResourceKind];
        if (!target) return `${KIND_LABEL[kind as ResourceKind] ?? kind} 还没配置`;
        if (!existsSync(target)) return `目录不存在：${target}`;
        try {
          if (!statSync(target).isDirectory()) return `目标不是目录：${target}`;
        } catch {
          return `目录无法访问：${target}`;
        }
        const command = process.platform === 'win32' ? 'explorer.exe'
          : process.platform === 'darwin' ? 'open' : 'xdg-open';
        try {
          const child = spawn(command, [target], { detached: true, stdio: 'ignore' });
          child.on('error', (error) => {
            this.log.warn('打开资源目录失败', { kind, reason: errText(error) });
          });
          child.unref();
          return `已打开 ${target}`;
        } catch (error) {
          return `打开失败：${errText(error)}`;
        }
      },
      cacheStatus: () => {
        const path = this.sessionStore.paths.media;
        const stats = cacheStats(path);
        const keep = Number(this.cfg.mediaKeepHours);
        return { files: stats.files, bytes: stats.bytes, keepHours: Number.isFinite(keep) ? keep : 0, path };
      },
      cleanupCache: (opts) => this.cleanupMedia(opts),
      stickerStatus: async (_limit) => {
        const dir = this.resourceDirs().sticker;
        const tags = this.stickerTagSummary();
        let installed: Array<{ shortName: string; title: string; count: number }> = [];
        let faved = 0;
        if (this.client && this.auth?.status().step === 'authorized') {
          try {
            installed = await this.client.installedStickerSets();
          } catch (error) {
            this.log.debug('读已装表情包失败', { reason: errText(error) });
          }
          try {
            faved = (await this.client.favedStickers()).length;
          } catch (error) {
            this.log.debug('读收藏表情失败', { reason: errText(error) });
          }
        }
        // 只给数量与进度，不再把 42 个文件名全列出来
        return {
          local: {
            total: tags.total,
            tagged: tags.tagged,
            pending: tags.pending,
            byForm: tags.byForm,
            dir: dir ?? '',
          },
          installed,
          faved,
          localDir: dir ?? '',
        };
      },
      stickerTags: (action, payload) => {
        if (action === 'save') {
          if (!Array.isArray(payload)) throw new Error('标签数据必须是数组');
          const filesByName = new Map(this.localStickerFiles().map((f) => [f.name, f.size]));
          const entries = payload
            .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object')
            .map((row) => ({
              name: typeof row.name === 'string' ? row.name.trim() : '',
              tags: Array.isArray(row.tags) ? row.tags.filter((t): t is string => typeof t === 'string') : [],
              usage: typeof row.usage === 'string' ? row.usage : '',
              size: typeof row.name === 'string' ? (filesByName.get(row.name.trim()) ?? Number(row.size ?? 0)) : 0,
            }))
            .filter((row) => row.name && (filesByName.size === 0 || filesByName.has(row.name)));
          const saved = this.stickerTags.save(entries);
          this.envCache = undefined;
          return { ...this.stickerTagSummary(), saved };
        }
        return this.stickerTagSummary();
      },
      installStickerSet: async (shortName, install) => {
        this.assertReady();
        const normalized = normalizeStickerShortName(shortName);
        if (!normalized.ok) throw new Error(normalized.reason);
        const name = normalized.shortName;
        if (install) {
          await this.client!.installStickerSet(name);
          this.installedStickersCache = undefined;
          this.envCache = undefined;
          return `已安装 ${name}`;
        }
        await this.client!.uninstallStickerSet(name);
        this.installedStickersCache = undefined;
        this.envCache = undefined;
        return `已卸载 ${name}`;
      },
      behaviorFields: () => ({
        fields: behaviorFields(this.panelLanguage !== 'en'),
        values: behaviorValues(this.cfg, this.panelLanguage !== 'en'),
      }),
      saveBehavior: (patch) => {
        const zh = this.panelLanguage !== 'en';
        // 行为页提交时会带全量 20 项，先记下旧值，只有真正发生变化才标重启或重置兜底态
        const prevCompact = this.cfg.compactTools === true;
        const prevRescue = this.cfg.autoRescueReply !== false;
        const { config, guard, changed } = applyBehaviorPatch(patch, zh);
        if (Object.keys(config).length) this.ctx.persist(config as Record<string, never>);
        if (Object.keys(guard).length) {
          this.ctx.persist({ guard: { ...this.cfg.guard, ...guard } });
        }
        // 热生效：保存行为开关后立即同步在线状态、审计日志、定时补课与审批 TTL
        if (config.presence !== undefined) this.applyPresence();
        if (config.auditLog !== undefined) this.audit.setEnabled(this.cfg.auditLog === true);
        if (config.catchUp !== undefined) this.applyCatchUpTimer();
        if (config.approvalTtlMinutes !== undefined) {
          this.approvals.setTtlMs(Math.max(1, Number(this.cfg.approvalTtlMinutes) || 5) * 60_000);
        }
        const rescueChanged = config.autoRescueReply !== undefined && Boolean(config.autoRescueReply) !== prevRescue;
        if (rescueChanged) {
          this.rescue.reset(this.readLatestCursor());
        }
        const needRestartNow = config.compactTools !== undefined && Boolean(config.compactTools) !== prevCompact;
        if (needRestartNow) this.needsRestart = true;
        this.envCache = undefined;
        const baseMsg = changed.length ? `已保存 ${changed.length} 项：${changed.join('；')}` : '没有改动';
        return {
          message: needRestartNow ? `${baseMsg}（精简工具模式需重启 World 后生效）` : baseMsg,
          values: behaviorValues(this.cfg, zh),
        };
      },
      restart: async () => {
        await this.ctx.restart();
        this.needsRestart = false;
      },
    };
  }

  private requireAuth(): AuthMachine {
    if (!this.auth) throw new Error('Telegram World 尚未启动');
    return this.auth;
  }
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 清理第三方名称/标题中的换行与控制字符，避免破坏单行事件或提示词结构。 */
function cleanInline(text?: string): string {
  return (text ?? '').replace(/[\r\n\u2028\u2029\t]+/g, ' ').trim();
}

/** 统一归一化音频 MIME（先去参数/转小写，再将 audio/opus 归为 audio/ogg）。 */
function normalizeAudioMime(raw?: string): string | null {
  const clean = (raw ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (!clean.startsWith('audio/')) return null;
  return clean === 'audio/opus' ? 'audio/ogg' : clean;
}

function truncate(text: string, max: number): string {
  const value = text.replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  let cut = max;
  const prev = value.charCodeAt(cut - 1);
  const next = value.charCodeAt(cut);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    cut = Math.max(1, cut - 1);
  }
  return `${value.slice(0, cut)}…`;
}

/** 按待发文件类型匹配对应的 Telegram 输入状态动作（正在录音 / 正在发图 / 发视频 / 发文件）。 */
function actionForMediaFile(filePath: string, asVoice?: boolean): ChatActionKind {
  if (asVoice) return 'record_voice';
  const ext = extname(filePath).toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp'].includes(ext)) return 'upload_photo';
  if (['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v'].includes(ext)) return 'upload_video';
  return 'upload_document';
}

/** 事件骨架：时间戳用消息自身时间，保证补课时也能看出真实先后。 */
function mkEvent(
  type: string,
  msg: Msg,
  text: string,
  meta: Record<string, unknown>,
): { type: string; text: string; meta: Record<string, unknown>; senderKey: string; ts: string } {
  const ts = new Date((msg.date > 0 ? msg.date : Math.floor(Date.now() / 1000)) * 1000).toISOString();
  return { type, text, meta, senderKey: `chat:${msg.chatId}`, ts };
}

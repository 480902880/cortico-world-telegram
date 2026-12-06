/**
 * 生命周期测试：不联网、不需要账号。
 * 覆盖 start/stop、双开锁释放、未登录时的工具回执。
 * 跑法：npx tsx tests/lifecycle.ts
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { telegramDefaults } from '../src/config.ts';
import { TELEGRAM } from '../src/definition.ts';
import { pickSafeThumb } from '../src/mtproto/client.ts';
import { COMPACT_TOOL_NAMES } from '../src/tools.ts';
import { TelegramWorld } from '../src/world.ts';

let passed = 0;
let failed = 0;

function ok(name: string, cond: boolean, extra = ''): void {
  if (cond) {
    passed += 1;
    console.log(`  OK   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

const dataDir = mkdtempSync(join(tmpdir(), 'tg-life-'));
const pushed: string[] = [];
const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return log; } };
const host = {
  log,
  store: {},
  pushEvent: async (e: any) => {
    pushed.push(e.type);
    return { ...e, cursor: pushed.length, origin: 'external' };
  },
  drainPendingEvents: async () => [],
  modelFacts: { accepts: () => true },
  blob: () => null,
  reportUsage() {},
};

function makeWorld(): TelegramWorld {
  return new TelegramWorld({
    id: 'telegram',
    cfg: telegramDefaults() as any,
    timezone: 'Asia/Shanghai',
    botName: 'probe',
    botDir: dataDir,
    packageDir: dataDir,
    dataDir,
    repoRoot: dataDir,
    secret: () => '',
    storeSecret: () => {},
    persist: () => {},
    restart: async () => {},
  } as any);
}

async function main(): Promise<void> {
  console.log('\n# start / stop');
  const w1 = makeWorld();
  await w1.start(host as any);
  ok('start 不抛错', true);
  const lock = join(dataDir, 'telegram', 'instance.lock');
  ok('已写双开锁', existsSync(lock));

  const lamps = w1.webUi('zh').lamps ?? [];
  ok('未登录时连接灯 offline', lamps.some((l) => l.label === '连接' && l.state === 'offline'));
  ok('未登录时登录灯 offline', lamps.some((l) => l.label === '登录' && l.state === 'offline'));
  const vars = await w1.envPromptVars();
  ok('未登录时模板变量仍可用（不返回 null）', !!vars && typeof vars === 'object');
  ok('未登录有明确说明', String(vars['telegram.identity'] ?? '').includes('未登录'), String(vars['telegram.identity'] ?? ''));
  ok('八件套都在', ['telegram.identity', 'telegram.conversations', 'telegram.contacts', 'telegram.resources', 'telegram.media', 'telegram.stickers', 'telegram.capabilities', 'telegram.preferences'].every((key) => key in vars));

  const read = w1.tools().find((t) => t.name === 'telegram_read_messages')!;
  const receipt = await read.handler({ chat: '123456789' }, { role: 'main', log } as any);
  const text = typeof receipt === 'string' ? receipt : receipt.text;
  ok('未登录时读消息被拒', /未登录/.test(text), text);
  ok('回执标记失败', typeof receipt !== 'string' && receipt.failed === true);

  await w1.stop();
  ok('stop 后锁已释放', !existsSync(lock));

  console.log('\n# 停掉之后能重新启动（框架重启路径）');
  const w2 = makeWorld();
  await w2.start(host as any);
  ok('二次 start 不抛错', true);
  await w2.stop();

  console.log('\n# 面板方法在未登录时不炸');
  const w3 = makeWorld();
  await w3.start(host as any);
  const invoke = w3.webUi('zh').invoke!;
  const status = (await invoke('status', 'status', [])) as any;
  ok('status 返回连接态', status?.connection?.status === 'offline');
  ok('status 不泄露 hash', !JSON.stringify(status).includes('b18441a1ff607e10a989891a5462e627'));
  ok('status 带凭据来源', typeof status?.credentials?.label === 'string');
  const bad = (await invoke('login', 'start_login', ['abc'])) as any;
  ok('非法手机号不会进入 code_sent', bad?.step !== 'code_sent', JSON.stringify(bad?.step));
  ok('给出手机号格式提示', /手机号/.test(String(bad?.detail ?? '')), String(bad?.detail));

  // 回归：set_allowlist 不能把群/频道的负号删掉
  let persistedAllow: any = null;
  const w4 = new TelegramWorld({
    id: 'telegram',
    cfg: telegramDefaults() as any,
    timezone: 'Asia/Shanghai',
    botName: 'probe',
    botDir: dataDir,
    packageDir: dataDir,
    dataDir,
    repoRoot: dataDir,
    secret: () => '',
    storeSecret: () => {},
    persist: (patch: any) => { persistedAllow = patch; },
    restart: async () => {},
  } as any);
  await w4.webUi('zh').invoke!('login', 'set_allowlist', ['12345', '-1001234567890, -42']);
  ok('set_allowlist 保留群/频道负号', JSON.stringify(persistedAllow?.allowChats?.map((c: any) => c.id)) === JSON.stringify([-1001234567890, -42]), JSON.stringify(persistedAllow));
  await w3.stop();

  console.log('\n# 回归：set_credentials 后重启 World / 重启进程能从 ctx.secret 正常启动');
  const secrets = new Map<string, string>();
  const credCfg: any = telegramDefaults();
  const credCtx: any = {
    id: 'telegram',
    cfg: credCfg,
    timezone: 'Asia/Shanghai',
    botName: 'probe',
    botDir: dataDir,
    packageDir: dataDir,
    dataDir,
    repoRoot: dataDir,
    secret: (name: string) => secrets.get(name) ?? '',
    storeSecret: (name: string, value: string) => { secrets.set(name, value); },
    persist: (patch: any) => { Object.assign(credCfg, patch); },
    restart: async () => {},
  };
  const wCred = new TelegramWorld(credCtx);
  await wCred.start(host as any);
  const credInvoke = wCred.webUi('zh').invoke!;

  let badHashFailed = false;
  try {
    await credInvoke('login', 'set_credentials', ['27858987', 'not-a-valid-hash']);
  } catch {
    badHashFailed = true;
  }
  ok('非法 api_hash 在保存阶段即被拦截', badHashFailed && secrets.size === 0);

  const validHash = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  await credInvoke('login', 'set_credentials', ['27858987', validHash]);
  ok('set_credentials 写入 .env 两项', secrets.get('TG_API_ID') === '27858987' && secrets.get('TG_API_HASH') === validHash);
  ok('set_credentials 清空 config.json 半对残留', credCfg.apiId === 0 && credCfg.apiHash === '');
  await wCred.stop();

  // 模拟完整重启 Coopanion（process.env 不含 TG_API_*，仅通过 ctx.secret 读 .env）
  let preflightOk = true;
  try {
    TELEGRAM.preflight?.(credCtx);
  } catch {
    preflightOk = false;
  }
  ok('重启后 preflight 通过 ctx.secret 校验成功', preflightOk);

  const wCred2 = new TelegramWorld(credCtx);
  await wCred2.start(host as any);
  const st2 = (await wCred2.webUi('zh').invoke!('status', 'status', [])) as any;
  ok('重启后生效的是 .env 里的自定义 api_id', st2?.credentials?.apiId === 27858987 && st2?.credentials?.source === 'env', JSON.stringify(st2?.credentials));
  await wCred2.stop();

  console.log('\n# 0.45.0：模型自适应听语音 + 群静默归档 + ownIds 跨重启 + 动态输入状态 + 超级群判定');
  {
    const subDir = mkdtempSync(join(tmpdir(), 'tg-life-045-'));
    try {
      let acceptsAudio = true;
      const events: Array<{ event: any; opts: any }> = [];
      const dynamicHost = {
        ...host,
        modelFacts: {
          accepts: (mime: string) => mime.startsWith('image/') || (acceptsAudio && mime.startsWith('audio/')),
        },
        pushEvent: async (e: any, opts: any = {}) => {
          events.push({ event: e, opts });
          return { ...e, cursor: events.length, origin: 'external' };
        },
      };

      // 预先写入一份跨重启的 state.json，记录群 -100999 里之前发过的消息 #88
      mkdirSync(join(subDir, 'telegram'), { recursive: true });
      writeFileSync(
        join(subDir, 'telegram', 'state.json'),
        JSON.stringify({ chats: { '-100999': { lastSeenId: 88, lastSeenTs: Date.now(), ownIds: [88] } } }),
        'utf8',
      );
      const voiceFile = join(subDir, 'workspace', 'sample.ogg');
      mkdirSync(join(subDir, 'workspace'), { recursive: true });
      writeFileSync(voiceFile, Buffer.from('OggS-dummy-audio'));

      const cfg045: any = {
        ...telegramDefaults(),
        watchPrivate: true,
        watchGroup: true,
        groupTrigger: 'mention_or_reply',
        typingIndicator: true,
        mergeWindowMs: 0,
        allowUsers: [{ id: 10001, enabled: true }],
        allowChats: [{ id: -100999, enabled: true }],
      };
      const w045 = new TelegramWorld({
        id: 'telegram',
        cfg: cfg045,
        timezone: 'Asia/Shanghai',
        botName: 'probe',
        botDir: subDir,
        packageDir: subDir,
        dataDir: subDir,
        repoRoot: subDir,
        secret: () => '',
        storeSecret: () => {},
        persist: () => {},
        restart: async () => {},
      } as any);
      await w045.start(dynamicHost as any);

      // 1) 实时切换模型音频能力时，telegram.media 立即更新（不吃 30 秒旧缓存）
      const mediaOn = (await w045.envPromptVars())['telegram.media'] ?? '';
      ok('支持音频模型时 telegram.media 声明可直听语音', mediaOn.includes('原生支持音频输入'), mediaOn);
      acceptsAudio = false;
      const mediaOff = (await w045.envPromptVars())['telegram.media'] ?? '';
      ok('切换为纯文本/图片模型后 telegram.media 立即改为不可听', mediaOff.includes('不支持音频输入'), mediaOff);

      // 注入轻量模拟 client，离线验证入站与出站链路
      let fetchAudioCalls = 0;
      const typedActions: Array<{ chatId: number; action?: string; topicId?: number }> = [];
      const mockClient: any = {
        state: () => ({ status: 'online', since: Date.now() }),
        knownChatKind: (id: number) => (id === -100999 ? 'group' : undefined),
        peerFloodedUntil: () => 0,
        userInfo: async () => ({ id: 10001, firstName: 'Alice', bot: false }),
        getMessage: async () => null,
        fetchAudio: async () => {
          fetchAudioCalls += 1;
          return { bytes: new Uint8Array([1, 2, 3, 4]), mime: 'audio/ogg', name: 'voice-1.ogg' };
        },
        sendTyping: async (chat: any, action?: string, topicId?: number) => {
          typedActions.push({ chatId: chat.id, action, topicId });
        },
        sendText: async (chat: any) => ({ chatId: chat.id, messageId: 501, randomId: 1n, date: 1 }),
        sendFile: async (chat: any) => ({ chatId: chat.id, messageId: 502, randomId: 2n, date: 1 }),
        disconnect: async () => {},
      };
      (w045 as any).client = mockClient;
      (w045 as any).auth = { status: () => ({ step: 'authorized', account: { id: 999, firstName: 'Cafe' } }) };

      // 2) 白名单群里未 @ 也未回复的消息：静默归档（deliver: false），且不拉音频
      acceptsAudio = true;
      await (w045 as any).handleMessage({
        chatId: -100999,
        chatKind: 'group',
        id: 200,
        date: Math.floor(Date.now() / 1000),
        text: '群友闲聊',
        senderId: 20002,
        senderName: '路人',
        out: false,
        media: { kind: 'voice', mime: 'audio/ogg', durationSec: 3, size: 1024 },
      });
      const archived = events.at(-1);
      ok('群未命中触发条件时静默归档而非丢弃', archived?.event?.text?.includes('群友闲聊') && archived?.opts?.deliver === false, JSON.stringify(archived));
      ok('静默归档不下载入站语音', fetchAudioCalls === 0, String(fetchAudioCalls));

      // 3) 回复跨重启持久化的 ownId #88：唤醒模型，且支持音频模型时自动附带语音 blob
      await (w045 as any).handleMessage({
        chatId: -100999,
        chatKind: 'group',
        id: 201,
        date: Math.floor(Date.now() / 1000),
        text: '',
        senderId: 20002,
        senderName: '路人',
        replyToId: 88,
        out: false,
        media: { kind: 'voice', mime: 'audio/ogg', durationSec: 5, size: 2048 },
      });
      const woke = events.at(-1);
      ok('重启后回复旧消息 #88 仍能唤醒模型', woke?.opts?.deliver !== false && woke?.opts?.trigger === 'debounce', JSON.stringify(woke?.opts));
      ok('音频模型自动附带语音 blob', woke?.event?.blobs?.length === 1 && woke.event.blobs[0].mime === 'audio/ogg' && fetchAudioCalls === 1);

      // 4) 切回不支持音频的模型：收到语音不调 fetchAudio，正常投递文本
      acceptsAudio = false;
      await (w045 as any).handleMessage({
        chatId: 10001,
        chatKind: 'user',
        id: 202,
        date: Math.floor(Date.now() / 1000),
        text: '',
        senderId: 10001,
        senderName: 'Alice',
        out: false,
        media: { kind: 'voice', mime: 'audio/ogg', durationSec: 4, size: 2048 },
      });
      const noAudio = events.at(-1);
      ok('非音频模型收到语音跳过下载且正常投递', fetchAudioCalls === 1 && !noAudio?.event?.blobs?.length && noAudio?.opts?.trigger === 'flush');

      // 5) 超级群 -100999 走 knownChatKind 识别为 group 而非 channel
      const resolvedGroup = await (w045 as any).resolveChat('-100999');
      ok('数字超级群 id 优先采用缓存类型 group', resolvedGroup?.ok && resolvedGroup.chat.kind === 'group', JSON.stringify(resolvedGroup));

      // 6) 动态输入状态：发文字 → typing，发语音条 → record_voice
      const sendMsgTool = w045.tools().find((t) => t.name === 'telegram_send_message')!;
      const sendMediaTool = w045.tools().find((t) => t.name === 'telegram_send_media')!;
      await sendMsgTool.handler({ to: '10001', text: '测试' }, { role: 'main', log } as any);
      await sendMediaTool.handler({ to: '10001', file_path: voiceFile, as_voice: true, topic: 12 }, { role: 'main', log } as any);
      ok(
        '发文字与语音条分别触发 typing / record_voice 动态状态',
        typedActions.some((a) => a.action === 'typing')
          && typedActions.some((a) => a.action === 'record_voice' && a.topicId === 12),
        JSON.stringify(typedActions),
      );

      await w045.stop();
    } finally {
      rmSync(subDir, { recursive: true, force: true });
    }
  }

  console.log('\n# v0.46.0 反代防控制台错发、精简工具集、watchSelf 白名单与缩略图防护');
  {
    const subDir = mkdtempSync(join(tmpdir(), 'tg-life-046-'));
    try {
      const events: Array<{ event: any; opts: any }> = [];
      const host046 = {
        ...host,
        pushEvent: async (event: any, opts: any) => {
          events.push({ event, opts });
          return { ...event, cursor: events.length, origin: 'external' };
        },
      };

      const cfg046: any = {
        ...telegramDefaults(),
        watchPrivate: true,
        watchGroup: true,
        watchSelf: 'echo',
        inboundRouteHint: true,
        compactTools: true,
        mergeWindowMs: 0,
        allowUsers: [{ id: 5064811594, enabled: true }],
        allowChats: [{ id: -100999, enabled: true }],
      };
      const w046 = new TelegramWorld({
        id: 'telegram',
        cfg: cfg046,
        timezone: 'Asia/Shanghai',
        botName: 'probe',
        botDir: subDir,
        packageDir: subDir,
        dataDir: subDir,
        repoRoot: subDir,
        secret: () => '',
        storeSecret: () => {},
        persist: () => {},
        restart: async () => {},
      } as any);
      await w046.start(host046 as any);

      // 1) compactTools=true 暴露精确 10 个核心工具，且 telegram.capabilities 同步精简
      const compactList = w046.tools();
      ok(
        'compactTools=true 只暴露核心 10 个工具',
        compactList.length === COMPACT_TOOL_NAMES.size
          && compactList.every((t) => COMPACT_TOOL_NAMES.has(t.name)),
        `count=${compactList.length}`,
      );
      const vars046 = await w046.envPromptVars();
      ok(
        'compactTools=true 时 telegram.capabilities 标注精简模式',
        (vars046['telegram.capabilities'] ?? '').includes('精简工具模式'),
        vars046['telegram.capabilities'],
      );

      // 2) inboundRouteHint=true 时唤醒型 TG 入站事件附带 telegram_send_message 路由提示
      await (w046 as any).handleMessage({
        chatId: 5064811594,
        chatKind: 'user',
        id: 1001,
        date: Math.floor(Date.now() / 1000),
        text: '已经回来啦',
        senderId: 5064811594,
        senderName: 'Fantasy',
        out: false,
      });
      const routed = events.at(-1);
      ok(
        'inboundRouteHint=true 在私聊事件末尾附带 telegram_send_message 提示',
        routed?.event?.text?.includes('telegram_send_message')
          && routed?.event?.text?.includes('to="5064811594"')
          && routed?.opts?.trigger === 'flush',
        routed?.event?.text,
      );

      // 3) inboundRouteHint=false 热关闭后不再附加路由提示
      cfg046.inboundRouteHint = false;
      await (w046 as any).handleMessage({
        chatId: 5064811594,
        chatKind: 'user',
        id: 1002,
        date: Math.floor(Date.now() / 1000),
        text: '测试关闭提示',
        senderId: 5064811594,
        senderName: 'Fantasy',
        out: false,
      });
      const plain = events.at(-1);
      ok(
        'inboundRouteHint=false 热关闭后不附带路由提示',
        plain?.event?.text?.includes('测试关闭提示') && !plain?.event?.text?.includes('telegram_send_message'),
        plain?.event?.text,
      );

      // 4) watchSelf=echo 下：非白名单自发消息被忽略；viaClient=true 绝不二次唤醒（deliver: false）
      const beforeSelf = events.length;
      await (w046 as any).handleMessage({
        chatId: 7777777,
        chatKind: 'user',
        id: 1003,
        date: Math.floor(Date.now() / 1000),
        text: '名单外私聊不该入库',
        senderId: 999,
        out: true,
      });
      ok('watchSelf 不入库白名单外会话', events.length === beforeSelf, `delta=${events.length - beforeSelf}`);

      await (w046 as any).handleMessage({
        chatId: 5064811594,
        chatKind: 'user',
        id: 1004,
        date: Math.floor(Date.now() / 1000),
        text: '我刚通过插件发的',
        senderId: 999,
        out: true,
        viaClient: true,
      });
      const selfViaClient = events.at(-1);
      ok(
        'watchSelf=echo 下 viaClient=true 仅静默归档不回环唤醒',
        selfViaClient?.event?.type === 'telegram.self' && selfViaClient?.opts?.deliver === false,
        JSON.stringify(selfViaClient),
      );

      // 5) pickSafeThumb 拒绝无缩略图 / PhotoPathSize / 超大尺寸，放行合法小缩略图
      ok('pickSafeThumb 空 thumbs 返回 null', pickSafeThumb({ className: 'MessageMediaDocument', document: { thumbs: [] } }) === null);
      ok(
        'pickSafeThumb 忽略 PhotoPathSize 防止回落整文件下载',
        pickSafeThumb({ className: 'MessageMediaDocument', document: { thumbs: [{ className: 'PhotoPathSize', type: 'j' }] } }) === null,
      );
      ok(
        'pickSafeThumb 忽略 VideoSize 动态预览',
        pickSafeThumb({ className: 'MessageMediaDocument', document: { thumbs: [{ className: 'VideoSize', type: 'v', size: 1000 }] } }) === null,
      );
      ok(
        'pickSafeThumb 拒绝超大尺寸缩略图',
        pickSafeThumb({ className: 'MessageMediaDocument', document: { thumbs: [{ className: 'PhotoSize', type: 'm', size: 10 * 1024 * 1024 }] } }) === null,
      );
      const validThumb = { className: 'PhotoSize', type: 'm', size: 12000 };
      ok(
        'pickSafeThumb 选出合法 PhotoSize 缩略图',
        pickSafeThumb({
          className: 'MessageMediaDocument',
          document: { thumbs: [{ className: 'PhotoStrippedSize', type: 'i' }, validThumb] },
        }) === validThumb,
      );

      // 6) 方案 4 代码级硬兜底：纯 TG 唤醒且模型忘调工具直接输出正文 → 自动补发回原 TG 会话
      const storeLog: any[] = [];
      const rescueStore = {
        get: (c: number) => storeLog.find((item) => item.cursor === c),
        latestCursor: () => storeLog.length,
        range: (q: { source?: string; fromCursor?: number; toCursor?: number }) =>
          storeLog.filter((item) => {
            if (q.source && item.source !== q.source) return false;
            if (q.fromCursor !== undefined && item.cursor < q.fromCursor) return false;
            if (q.toCursor !== undefined && item.cursor > q.toCursor) return false;
            return true;
          }),
      };
      (host046 as any).store = rescueStore;

      const sentCalls: Array<{ chatId: number; chatKind: string; text: string; opts: any }> = [];
      (w046 as any).client = {
        state: () => ({ status: 'online', since: Date.now() }),
        peerFloodedUntil: () => 0,
        userInfo: async () => ({ id: 5064811594, firstName: 'Fantasy', bot: false }),
        sendText: async (chat: any, text: string, opts: any = {}) => {
          sentCalls.push({ chatId: chat.id, chatKind: chat.kind, text, opts });
          return { chatId: chat.id, messageId: 900 + sentCalls.length, randomId: 1n, date: Math.floor(Date.now() / 1000) };
        },
        disconnect: async () => {},
      };
      (w046 as any).auth = { status: () => ({ step: 'authorized', account: { id: 999, firstName: 'Cafe' } }) };
      cfg046.autoRescueReply = true;

      // 6a) 模拟纯 TG 私聊唤醒 + 模型未调任何工具直接吐正文
      const settledDm = {
        cursor: 1,
        type: 'telegram.message',
        ts: new Date().toISOString(),
        source: 'telegram',
        origin: 'external' as const,
        text: '[TG 私聊 5064811594] Fantasy: 已经回来啦',
        meta: { chat_id: 5064811594, chat_kind: 'user', message_id: 1001 },
      };
      storeLog.push(settledDm);
      w046.onEventsSettled([settledDm], 'delivered');
      w046.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: '' });
      const tap046 = w046.outputTap();
      ok('autoRescueReply=true 时提供 outputTap', Boolean(tap046));
      tap046!.onEvent({ type: 'response.created' });
      tap046!.onEvent({ type: 'response.output_text.delta', delta: '回来就好，外面冷，进屋先暖和暖和。' });
      tap046!.onRoundEnd?.();
      w046.onTurnEnded();
      await new Promise((r) => setTimeout(r, 20));
      ok(
        '漏调工具输出正文自动补发回原 TG 私聊',
        sentCalls.length === 1
          && sentCalls[0]!.chatId === 5064811594
          && sentCalls[0]!.text === '回来就好，外面冷，进屋先暖和暖和。',
        JSON.stringify(sentCalls),
      );

      // 6b) 群聊唤醒漏调工具 → 补发回原群且自动带 replyToId 与 topicId
      const settledGrp = {
        cursor: 2,
        type: 'telegram.message',
        ts: new Date().toISOString(),
        source: 'telegram',
        origin: 'external' as const,
        text: '[TG 群 -100999] Bob: @Cafe 在吗',
        meta: { chat_id: -100999, chat_kind: 'group', topic_id: 15, message_id: 202 },
      };
      storeLog.push(settledGrp);
      w046.onEventsSettled([settledGrp], 'delivered');
      w046.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: '' });
      tap046!.onEvent({ type: 'response.created' });
      tap046!.onEvent({ type: 'response.output_text.delta', delta: '在的，刚看到！' });
      tap046!.onRoundEnd?.();
      w046.onTurnEnded();
      await new Promise((r) => setTimeout(r, 20));
      ok(
        '群聊漏调工具自动补发回原群并保留 replyToId 与 topicId',
        sentCalls.length === 2
          && sentCalls[1]!.chatId === -100999
          && sentCalls[1]!.opts?.replyToId === 202
          && sentCalls[1]!.opts?.topicId === 15,
        JSON.stringify(sentCalls[1]),
      );

      // 6c) 若本轮已主动调用 telegram_send_message，收尾纯文本绝不重复补发
      const settledDm2 = {
        cursor: 3,
        type: 'telegram.message',
        ts: new Date().toISOString(),
        source: 'telegram',
        origin: 'external' as const,
        text: '[TG 私聊 5064811594] Fantasy: 晚安',
        meta: { chat_id: 5064811594, chat_kind: 'user', message_id: 1005 },
      };
      storeLog.push(settledDm2);
      w046.onEventsSettled([settledDm2], 'delivered');
      w046.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: '' });
      const sendTool046 = w046.tools().find((t) => t.name === 'telegram_send_message')!;
      await sendTool046.handler({ to: '5064811594', text: '晚安好梦' }, { role: 'main', log } as any);
      tap046!.onEvent({ type: 'response.created' });
      tap046!.onEvent({ type: 'response.output_text.delta', delta: '已回复 Fantasy 晚安' });
      tap046!.onRoundEnd?.();
      w046.onTurnEnded();
      await new Promise((r) => setTimeout(r, 20));
      ok('主动调过 telegram_send_message 后收尾话不触发二次补发', sentCalls.length === 3, `count=${sentCalls.length}`);

      // 6d) 混入 console.message 绝不劫持到 TG
      storeLog.push({
        cursor: 4,
        type: 'console.message',
        ts: new Date().toISOString(),
        source: 'console',
        origin: 'internal' as const,
        text: '[console|PIN:480902] 别发给 TG',
      });
      const settledDm3 = {
        cursor: 5,
        type: 'telegram.message',
        ts: new Date().toISOString(),
        source: 'telegram',
        origin: 'external' as const,
        text: '[TG 私聊 5064811594] Fantasy: 还在吗',
        meta: { chat_id: 5064811594, chat_kind: 'user', message_id: 1006 },
      };
      storeLog.push(settledDm3);
      w046.onEventsSettled([settledDm3], 'delivered');
      w046.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: '' });
      tap046!.onEvent({ type: 'response.created' });
      tap046!.onEvent({ type: 'response.output_text.delta', delta: '好的明白，只在控制台说' });
      tap046!.onRoundEnd?.();
      w046.onTurnEnded();
      await new Promise((r) => setTimeout(r, 20));
      ok('混入 console.message 绝不把文本补发到 TG', sentCalls.length === 3, `count=${sentCalls.length}`);

      // 6e) autoRescueReply=false 热关闭后沿用同一 tap 实例也不补发，且重新热开启后立即恢复工作
      cfg046.autoRescueReply = false;
      const settledDm4 = {
        cursor: 6,
        type: 'telegram.message',
        ts: new Date().toISOString(),
        source: 'telegram',
        origin: 'external' as const,
        text: '[TG 私聊 5064811594] Fantasy: 关着呢',
        meta: { chat_id: 5064811594, chat_kind: 'user', message_id: 1007 },
      };
      storeLog.push(settledDm4);
      w046.onEventsSettled([settledDm4], 'delivered');
      w046.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: '' });
      tap046!.onEvent({ type: 'response.created' });
      tap046!.onEvent({ type: 'response.output_text.delta', delta: '关掉后不应补发' });
      tap046!.onRoundEnd?.();
      w046.onTurnEnded();
      await new Promise((r) => setTimeout(r, 20));
      ok('autoRescueReply=false 热关闭后门控 tap 不触发补发', sentCalls.length === 3, `count=${sentCalls.length}`);

      // 6f) saveBehavior 提交全量字段但未改动 compactTools 时，绝不误标 needsRestart
      const saveRes = (await w046.webUi('zh').invoke!('behavior', 'save_behavior', [{
        ownerUserId: 123456,
        compactTools: cfg046.compactTools,
        autoRescueReply: cfg046.autoRescueReply,
      }])) as { message: string };
      ok(
        'saveBehavior 未改动 compactTools 时不误报需重启 World',
        !saveRes.message.includes('重启') && (w046 as any).needsRestart === false,
        saveRes.message,
      );

      // 7) 自然表达按能力感知：仅在具备贴纸/语音能力时才附带可选提醒，无能力时不强推
      cfg046.inboundRouteHint = true;
      (w046 as any).hasFfmpegCached = false;
      (w046 as any).hasLocalStickersCached = false;
      (w046 as any).installedStickersCache = undefined;
      const plainHint = (w046 as any).appendRouteHint('[TG 私聊 5064811594] Fantasy: 你好', 5064811594, undefined, { expressive: true });
      ok(
        '无贴纸且无语音能力时不附加贴纸/语音提示',
        !plainHint.includes('telegram_send_sticker') && !plainHint.includes('语音条'),
        plainHint,
      );
      (w046 as any).client.installedStickerSets = async () => [{ shortName: 'CatPack', title: '小猫日常', count: 24 }];
      (w046 as any).envCache = undefined;
      const stickerVars = await w046.envPromptVars();
      ok(
        'telegram.stickers 直接列出已装 Telegram 贴纸包并使用正确参数名 short_name',
        (stickerVars['telegram.stickers'] ?? '').includes('CatPack')
          && (stickerVars['telegram.stickers'] ?? '').includes('小猫日常')
          && (stickerVars['telegram.stickers'] ?? '').includes('short_name='),
        stickerVars['telegram.stickers'],
      );
      const expressiveHint = (w046 as any).appendRouteHint('[TG 私聊 5064811594] Fantasy: 哈哈', 5064811594, undefined, { expressive: true });
      ok(
        '具备贴纸包时附带非强制贴纸可选提醒',
        expressiveHint.includes('telegram_send_sticker') && expressiveHint.includes('非必需'),
        expressiveHint,
      );

      await w046.stop();
    } finally {
      rmSync(subDir, { recursive: true, force: true });
    }
  }

  console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
  if (failed > 0) process.exitCode = 1;
}

try {
  await main();
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}

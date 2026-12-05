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

  console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
  if (failed > 0) process.exitCode = 1;
}

try {
  await main();
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}

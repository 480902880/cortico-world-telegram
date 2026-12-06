/**
 * 方案 4 代码级硬兜底（AutoRescueTracker + 文本净化）单测。
 * 跑法：npx tsx tests/unit/rescue.test.ts
 */

import type { EventEnvelope, EventStoreReader } from 'cortico/core/types.ts';
import { AutoRescueTracker, isOtherChannelSpeakTool, sanitizeRescueText } from '../../src/inbound/rescue.ts';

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

function eq<T>(name: string, actual: T, expected: T): void {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  if (same) {
    passed += 1;
    console.log(`  OK   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name} — 实际 ${JSON.stringify(actual)}，预期 ${JSON.stringify(expected)}`);
  }
}

function makeStore(): EventStoreReader & { append(e: Omit<EventEnvelope, 'cursor'>): EventEnvelope } {
  const list: EventEnvelope[] = [];
  return {
    append(e) {
      const env: EventEnvelope = { ...e, cursor: list.length + 1 };
      list.push(env);
      return env;
    },
    get(cursor) {
      return list.find((item) => item.cursor === cursor);
    },
    latestCursor() {
      return list.length;
    },
    range(q) {
      return list.filter((item) => {
        if (q.source && item.source !== q.source) return false;
        if (q.fromCursor !== undefined && item.cursor < q.fromCursor) return false;
        if (q.toCursor !== undefined && item.cursor > q.toCursor) return false;
        return true;
      });
    },
  };
}

console.log('\n# sanitizeRescueText 文本净化与防泄漏');
{
  eq('正常回复原样保留', sanitizeRescueText('  回来就好，外面冷，进屋先暖和暖和。  '), '回来就好，外面冷，进屋先暖和暖和。');
  eq('剥离成对 <think> 思考块', sanitizeRescueText('<think>先想想怎么回</think>已经收到啦！'), '已经收到啦！');
  eq('未闭合 <think> 拒绝补发', sanitizeRescueText('<think>还没想完就断了'), null);
  eq('纯思考块剥离后为空返回 null', sanitizeRescueText('<thinking>只有内部想法</thinking>'), null);
  eq('拦截 <tool_call> 泄漏', sanitizeRescueText('<tool_call>{"name":"telegram_send_message"}</tool_call>'), null);
  eq('拦截 <function_calls> 泄漏', sanitizeRescueText('<function_calls><invoke name="telegram_send_message"/></function_calls>'), null);
  eq('拦截裸函数调用文本', sanitizeRescueText('telegram_send_message(to="5064811594", text="你好")'), null);
  eq('拦截纯 JSON 工具参数对象', sanitizeRescueText('{"to":"5064811594","text":"你好"}'), null);
  eq('拦截 [system] / [failed] / [console| 前缀', sanitizeRescueText('[system] something'), null);
  eq('拦截回声 [TG 私聊 前缀', sanitizeRescueText('[TG 私聊 5064811594] Fantasy: 已经回来啦'), null);
  eq('超长 8000+ 字符异常倾倒拒绝补发', sanitizeRescueText('a'.repeat(8001)), null);
}

console.log('\n# isOtherChannelSpeakTool 通道工具识别');
{
  ok('识别 end_turn', isOtherChannelSpeakTool('end_turn'));
  ok('识别 console_send', isOtherChannelSpeakTool('console_send'));
  ok('识别 pet_say', isOtherChannelSpeakTool('pet_say'));
  ok('识别 qq_send', isOtherChannelSpeakTool('qq_send'));
  ok('识别多词 qq_send_private_msg / discord_send_embed / wechat_send_text', isOtherChannelSpeakTool('qq_send_private_msg') && isOtherChannelSpeakTool('discord_send_embed') && isOtherChannelSpeakTool('wechat_send_text'));
  ok('telegram_send_message 不算其他通道', !isOtherChannelSpeakTool('telegram_send_message'));
  ok('read_file 不算其他通道发言', !isOtherChannelSpeakTool('read_file'));
}

console.log('\n# 核心场景：纯 TG 唤醒 + 漏调工具 → 自动补发');
{
  const store = makeStore();
  const tracker = new AutoRescueTracker('telegram');
  const ev = store.append({
    type: 'telegram.message',
    ts: new Date().toISOString(),
    source: 'telegram',
    origin: 'external',
    text: '[TG 私聊 5064811594] Fantasy: 已经回来啦',
    meta: { chat_id: 5064811594, chat_kind: 'user', message_id: 42 },
  });

  tracker.onEventsSettled([ev], 'delivered', store);
  tracker.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: '' }, store);
  const tap = tracker.createTap();
  tap.onEvent({ type: 'response.created' });
  tap.onEvent({ type: 'response.reasoning.delta', delta: '绝不能把这段推理发出去' });
  tap.onEvent({ type: 'response.output_text.delta', delta: '回来就好，' });
  tap.onEvent({ type: 'response.output_text.delta', delta: '外面冷，进屋先暖和暖和。' });
  tap.onRoundEnd?.();

  eq('流式期间 externalizes 返回 false（不干扰 preempt）', tap.externalizes?.({ type: 'response.output_text.delta', delta: 'x' }), false);

  const rescued = tracker.onTurnEnded(undefined, store);
  eq('命中自动补发且不含推理流', rescued, {
    chatId: 5064811594,
    chatKind: 'user',
    replyToId: 42,
    text: '回来就好，外面冷，进屋先暖和暖和。',
  });
}

console.log('\n# 兼容反代只发 output_text.done / 多轮查询后漏调发送工具');
{
  const store = makeStore();
  const tracker = new AutoRescueTracker('telegram');
  const ev = store.append({
    type: 'telegram.message',
    ts: new Date().toISOString(),
    source: 'telegram',
    origin: 'external',
    text: '[TG 群 -100123] Bob: 帮我看下记录',
    meta: { chat_id: -100123, chat_kind: 'group', topic_id: 9, message_id: 77 },
  });

  tracker.onEventsSettled([ev], 'delivered', store);
  const tap = tracker.createTap();
  // Round 1：调了只读工具 read_file + 说了半句过场话
  tracker.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: '' }, store);
  tap.onEvent({ type: 'response.output_text.delta', delta: '稍等我查一下' });
  tap.onEvent({ type: 'response.output_item.done', item: { type: 'function_call', name: 'read_file' } });
  tap.onRoundEnd?.();
  // Round 2：不发 response.created（模拟异常反代），直接用 output_text.done 输出最终答复且忘调发送工具
  tap.onEvent({ type: 'response.output_text.done', text: '查到了，明天下午三点开会。' });
  tap.onRoundEnd?.();

  const rescued = tracker.onTurnEnded(undefined, store);
  eq('多轮查询后漏调发送工具仅补发最后一轮并保留群 topic/replyToId', rescued, {
    chatId: -100123,
    chatKind: 'group',
    topicId: 9,
    replyToId: 77,
    text: '查到了，明天下午三点开会。',
  });
}

console.log('\n# 防误发安全边界');
{
  // 1) 已调过 telegram_send_message → 绝不把收尾总结再发一遍
  const store1 = makeStore();
  const t1 = new AutoRescueTracker('telegram');
  const e1 = store1.append({
    type: 'telegram.message',
    ts: new Date().toISOString(),
    source: 'telegram',
    origin: 'external',
    text: 'hi',
    meta: { chat_id: 1001, chat_kind: 'user', message_id: 1 },
  });
  t1.onEventsSettled([e1], 'delivered', store1);
  const tap1 = t1.createTap();
  tap1.onEvent({ type: 'response.created' });
  tap1.onEvent({ type: 'response.output_item.done', item: { type: 'function_call', name: 'telegram_send_message' } });
  tap1.onRoundEnd?.();
  tap1.onEvent({ type: 'response.created' });
  tap1.onEvent({ type: 'response.output_text.delta', delta: '已回复对方' });
  tap1.onRoundEnd?.();
  eq('已调 telegram_send_message 后收尾话绝不重复补发', t1.onTurnEnded(undefined, store1), null);

  // 2) 通过 World 工具直接 markTgReplied() 也不双发
  const t1b = new AutoRescueTracker('telegram');
  t1b.onEventsSettled([e1], 'delivered', store1);
  const tap1b = t1b.createTap();
  tap1b.onEvent({ type: 'response.created' });
  t1b.markTgReplied();
  tap1b.onEvent({ type: 'response.output_text.delta', delta: '已回复' });
  tap1b.onRoundEnd?.();
  eq('markTgReplied 双重记账防双发', t1b.onTurnEnded(undefined, store1), null);

  // 3) 混入 console.message 同一批 → 禁止补发
  const store2 = makeStore();
  const t2 = new AutoRescueTracker('telegram');
  store2.append({
    type: 'console.message',
    ts: new Date().toISOString(),
    source: 'console',
    origin: 'internal',
    text: '[console|PIN:123456] 你好',
  });
  const e2 = store2.append({
    type: 'telegram.message',
    ts: new Date().toISOString(),
    source: 'telegram',
    origin: 'external',
    text: 'hi',
    meta: { chat_id: 1001, chat_kind: 'user', message_id: 2 },
  });
  t2.onEventsSettled([e2], 'delivered', store2);
  const tap2 = t2.createTap();
  tap2.onEvent({ type: 'response.created' });
  tap2.onEvent({ type: 'response.output_text.delta', delta: '回复控制台的话' });
  tap2.onRoundEnd?.();
  eq('同批混入 console.message 时绝不劫持到 TG', t2.onTurnEnded(undefined, store2), null);

  // 4) 多个不同 TG 会话同批到达 → 绝不猜发给谁
  const store3 = makeStore();
  const t3 = new AutoRescueTracker('telegram');
  const e3a = store3.append({
    type: 'telegram.message',
    ts: new Date().toISOString(),
    source: 'telegram',
    origin: 'external',
    text: 'from A',
    meta: { chat_id: 1001, chat_kind: 'user', message_id: 1 },
  });
  const e3b = store3.append({
    type: 'telegram.message',
    ts: new Date().toISOString(),
    source: 'telegram',
    origin: 'external',
    text: 'from B',
    meta: { chat_id: 1002, chat_kind: 'user', message_id: 2 },
  });
  t3.onEventsSettled([e3a, e3b], 'delivered', store3);
  const tap3 = t3.createTap();
  tap3.onEvent({ type: 'response.created' });
  tap3.onEvent({ type: 'response.output_text.delta', delta: '好的' });
  tap3.onRoundEnd?.();
  eq('多 TG 会话混批绝不跨会话盲发', t3.onTurnEnded(undefined, store3), null);

  // 5) 广播频道不自动补发
  const store4 = makeStore();
  const t4 = new AutoRescueTracker('telegram');
  const e4 = store4.append({
    type: 'telegram.message',
    ts: new Date().toISOString(),
    source: 'telegram',
    origin: 'external',
    text: 'channel post',
    meta: { chat_id: -100999, chat_kind: 'channel', message_id: 1 },
  });
  t4.onEventsSettled([e4], 'delivered', store4);
  const tap4 = t4.createTap();
  tap4.onEvent({ type: 'response.created' });
  tap4.onEvent({ type: 'response.output_text.delta', delta: '评论' });
  tap4.onRoundEnd?.();
  eq('广播频道绝不自动补发', t4.onTurnEnded(undefined, store4), null);

  // 6) 调用 console_send 或 end_turn → 不补发
  const store5 = makeStore();
  const t5 = new AutoRescueTracker('telegram');
  const e5 = store5.append({
    type: 'telegram.message',
    ts: new Date().toISOString(),
    source: 'telegram',
    origin: 'external',
    text: 'hi',
    meta: { chat_id: 1001, chat_kind: 'user', message_id: 1 },
  });
  t5.onEventsSettled([e5], 'delivered', store5);
  const tap5 = t5.createTap();
  tap5.onEvent({ type: 'response.created' });
  tap5.onEvent({ type: 'response.output_item.done', item: { type: 'function_call', name: 'console_send' } });
  tap5.onRoundEnd?.();
  tap5.onEvent({ type: 'response.created' });
  tap5.onEvent({ type: 'response.output_text.delta', delta: '后台私语' });
  tap5.onRoundEnd?.();
  eq('显式调用 console_send 后绝不泄漏到 TG', t5.onTurnEnded(undefined, store5), null);

  // 7) onAbort / response-incomplete 截断 → 不补发半句话
  const store6 = makeStore();
  const t6 = new AutoRescueTracker('telegram');
  const e6 = store6.append({
    type: 'telegram.message',
    ts: new Date().toISOString(),
    source: 'telegram',
    origin: 'external',
    text: 'hi',
    meta: { chat_id: 1001, chat_kind: 'user', message_id: 1 },
  });
  t6.onEventsSettled([e6], 'delivered', store6);
  const tap6 = t6.createTap();
  tap6.onEvent({ type: 'response.created' });
  tap6.onEvent({ type: 'response.output_text.delta', delta: '说到一半被打断' });
  tap6.onAbort?.('preempt');
  eq('被中断（onAbort）绝不补发半句', t6.onTurnEnded(undefined, store6), null);

  t6.onEventsSettled([e6], 'delivered', store6);
  tap6.onEvent({ type: 'response.created' });
  tap6.onEvent({ type: 'response.output_text.delta', delta: '超 token 截断' });
  tap6.onRoundEnd?.();
  eq(
    '响应截断（response-incomplete）绝不补发半句',
    t6.onTurnEnded({ kind: 'response-incomplete', responseId: 'r1', incompleteReason: 'max_output_tokens' }, store6),
    null,
  );
}

console.log('\n# 游标水位：上一轮控制台对话不污染下一轮纯 TG，流式期间新入队控制台不误杀当前轮');
{
  const store = makeStore();
  const tracker = new AutoRescueTracker('telegram');

  // Turn 1：纯控制台对话（cursor=1）
  store.append({
    type: 'console.message',
    ts: new Date().toISOString(),
    source: 'console',
    origin: 'internal',
    text: '在吗',
  });
  tracker.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: '' }, store);
  tracker.onTurnEnded(undefined, store);

  // Turn 2：纯 TG 消息（cursor=2）进入本轮
  const tg2 = store.append({
    type: 'telegram.message',
    ts: new Date().toISOString(),
    source: 'telegram',
    origin: 'external',
    text: '你好',
    meta: { chat_id: 5064811594, chat_kind: 'user', message_id: 99 },
  });
  tracker.onEventsSettled([tg2], 'delivered', store);
  tracker.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: '' }, store);
  const tap = tracker.createTap();
  tap.onEvent({ type: 'response.created' });
  tap.onEvent({ type: 'response.output_text.delta', delta: '在的，刚看到！' });
  // 模型流式生成 Turn 2 期间，控制台新排队一条未投递消息（cursor=3，留给 Turn 3）
  store.append({
    type: 'console.message',
    ts: new Date().toISOString(),
    source: 'console',
    origin: 'internal',
    text: '下一轮控制台消息',
  });
  tap.onRoundEnd?.();

  const rescued2 = tracker.onTurnEnded(undefined, store);
  eq('Turn 2 正常补发且不受上轮控制台和下轮排队消息影响', rescued2?.text, '在的，刚看到！');

  // Turn 3：上一轮排队未投递的 cursor=3（console）与新 TG 消息 cursor=4 一起投递 → 必须识别出混批并禁止补发！
  const tg4 = store.append({
    type: 'telegram.message',
    ts: new Date().toISOString(),
    source: 'telegram',
    origin: 'external',
    text: '又来了',
    meta: { chat_id: 5064811594, chat_kind: 'user', message_id: 100 },
  });
  tracker.onEventsSettled([tg4], 'delivered', store);
  tracker.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: '' }, store);
  tap.onEvent({ type: 'response.created' });
  tap.onEvent({ type: 'response.output_text.delta', delta: '混批不能盲发' });
  tap.onRoundEnd?.();

  eq('Turn 3 准确抓出排队中的 console cursor=3 并阻止混批补发', tracker.onTurnEnded(undefined, store), null);
}

console.log('\n# P0 回归：多轮非 TG 队列、round=1 间隙、discarded 与无 store fail-closed');
{
  // A) 多轮非 TG 回合（Turn 1 console round=2 期间 cursor=2 排队）→ Turn 2 [console 2, tg 3] 必须抓出 cursor=2
  const storeA = makeStore();
  const tA = new AutoRescueTracker('telegram');
  storeA.append({ type: 'console.message', ts: new Date().toISOString(), source: 'console', origin: 'internal', text: 'c1' });
  tA.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: '' }, storeA);
  // round 1 工具执行期间，另一条 console 事件在 cursor=2 排队等下轮
  storeA.append({ type: 'console.message', ts: new Date().toISOString(), source: 'console', origin: 'internal', text: 'c2' });
  tA.onRunPhase({ state: 'model', round: 2, running: [], enteredAt: '' }, storeA);
  tA.onTurnEnded(undefined, storeA);

  const tg3 = storeA.append({
    type: 'telegram.message',
    ts: new Date().toISOString(),
    source: 'telegram',
    origin: 'external',
    text: 'tg3',
    meta: { chat_id: 5064811594, chat_kind: 'user', message_id: 3 },
  });
  tA.onEventsSettled([tg3], 'delivered', storeA);
  tA.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: '' }, storeA);
  const tapA = tA.createTap();
  tapA.onEvent({ type: 'response.created' });
  tapA.onEvent({ type: 'response.output_text.delta', delta: '不能泄漏 c2 的回复' });
  tapA.onRoundEnd?.();
  eq('多轮非 TG 回合不吞掉 round=2 排队事件，Turn 2 准确阻断混批', tA.onTurnEnded(undefined, storeA), null);

  // B) onEventsSettled 与 onRunPhase(model, round=1) 之间混入其他 World 事件 → 当轮即拦截
  const storeB = makeStore();
  const tB = new AutoRescueTracker('telegram');
  const tg1 = storeB.append({
    type: 'telegram.message',
    ts: new Date().toISOString(),
    source: 'telegram',
    origin: 'external',
    text: 'tg1',
    meta: { chat_id: 5064811594, chat_kind: 'user', message_id: 1 },
  });
  tB.onEventsSettled([tg1], 'delivered', storeB);
  storeB.append({ type: 'console.message', ts: new Date().toISOString(), source: 'console', origin: 'internal', text: 'gap' });
  tB.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: '' }, storeB);
  const tapB = tB.createTap();
  tapB.onEvent({ type: 'response.created' });
  tapB.onEvent({ type: 'response.output_text.delta', delta: '间隙事件不可盲发' });
  tapB.onRoundEnd?.();
  eq('round=1 进入前间隙落库的 console 事件被及时拦截', tB.onTurnEnded(undefined, storeB), null);

  // C) store 缺失 / 无 range 方法时按 fail-closed 禁止补发
  const tC = new AutoRescueTracker('telegram');
  tC.onEventsSettled([tg1], 'delivered', {});
  const tapC = tC.createTap();
  tapC.onEvent({ type: 'response.created' });
  tapC.onEvent({ type: 'response.output_text.delta', delta: '无法校验 store 绝不盲发' });
  tapC.onRoundEnd?.();
  eq('无可读 store 时 fail-closed 不补发', tC.onTurnEnded(undefined, {}), null);
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
if (failed > 0) process.exitCode = 1;

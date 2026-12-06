/**
 * 文本解析与分段测试：
 *  - `[显示名](tg://user?id=123456)` → 纯文本 + UTF-16 偏移/长度的 MentionSpan
 *  - >4096 字符自动分段（优先段落/句末、不劈开 emoji 代理对、不切断提及区间）
 * 跑法：npx tsx tests/unit/text.test.ts
 */

import { parseMentionLinks, prepareTelegramChunks, splitTelegramText } from '../../src/mtproto/text.ts';

let passed = 0;
let failed = 0;

function eq<T>(name: string, actual: T, expected: T): void {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  if (same) {
    passed += 1;
    console.log(`  OK   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name} — 实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
  }
}

function ok(name: string, cond: boolean, extra = ''): void {
  if (cond) {
    passed += 1;
    console.log(`  OK   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

console.log('\n# parseMentionLinks');
{
  const plain = parseMentionLinks('普通文本，没有任何提及');
  eq('纯文本原样保留', plain.text, '普通文本，没有任何提及');
  eq('纯文本无提及', plain.mentions, []);

  const one = parseMentionLinks('[光钻](tg://user?id=8451093530) 早上好');
  eq('单个提及转为显示名', one.text, '光钻 早上好');
  eq('单个提及偏移与长度', one.mentions, [{ offset: 0, length: 2, userId: 8451093530 }]);

  // ☕(1 UTF-16) + 🎉(2 UTF-16) + 空格(1) + 找(1) + 空格(1) = offset 6
  const multi = parseMentionLinks('☕🎉 找 [光钻](tg://user?id=8451093530) 和 [曼城茶座](tg://user?id=5064811594) 喝咖啡');
  eq('多提及纯文本', multi.text, '☕🎉 找 光钻 和 曼城茶座 喝咖啡');
  eq('多提及数量', multi.mentions.length, 2);
  eq('第一个提及 slice 精准命中', multi.text.slice(multi.mentions[0]!.offset, multi.mentions[0]!.offset + multi.mentions[0]!.length), '光钻');
  eq('第二个提及 slice 精准命中', multi.text.slice(multi.mentions[1]!.offset, multi.mentions[1]!.offset + multi.mentions[1]!.length), '曼城茶座');
  eq('第一个提及 UTF-16 偏移（含 emoji 代理对）', multi.mentions[0]!.offset, 6);

  const badId = parseMentionLinks('无效 [人](tg://user?id=0) 保持原样');
  eq('id=0 不误转', badId.text, '无效 [人](tg://user?id=0) 保持原样');
  eq('id=0 无提及', badId.mentions, []);

  // 0.46.0 回归：嵌套 [ 与带首尾空白的显示名
  const nested = parseMentionLinks('看 [前缀 [光钻](tg://user?id=8451093530) 收到');
  eq('嵌套 [ 不吞掉前缀', nested.text, '看 [前缀 光钻 收到');
  eq('嵌套 [ 提及切片精确命中', nested.text.slice(nested.mentions[0]!.offset, nested.mentions[0]!.offset + nested.mentions[0]!.length), '光钻');

  const spaced = prepareTelegramChunks('[ 光钻 ](tg://user?id=8451093530)', 100);
  eq('首尾空白提及不丢失', spaced[0]?.mentions.length, 1);
  eq('首尾空白提及切片正确', spaced[0]?.text.slice(spaced[0]!.mentions[0]!.offset, spaced[0]!.mentions[0]!.offset + spaced[0]!.mentions[0]!.length), '光钻');
}

console.log('\n# splitTelegramText');
{
  eq('空串返回空数组', splitTelegramText('   '), []);
  eq('短文本不拆', splitTelegramText('你好世界', 100), ['你好世界']);

  const paragraphs = ['第一段内容很长。'.repeat(6), '第二段内容也很长。'.repeat(6), '第三段收尾。'].join('\n\n');
  const chunks = splitTelegramText(paragraphs, 60);
  ok('多段长文本拆成多块', chunks.length >= 2, String(chunks.length));
  ok('每块都不超上限', chunks.every((c) => c.length <= 60), chunks.map((c) => c.length).join(','));
  ok('保留全部非空内容', chunks.join('').replace(/\s+/g, '') === paragraphs.replace(/\s+/g, ''));

  const emojis = '🎉'.repeat(30); // length = 60 UTF-16 units
  const emojiChunks = splitTelegramText(emojis, 21); // 奇数上限最容易劈开代理对
  ok('emoji 串拆成多块', emojiChunks.length >= 3, String(emojiChunks.length));
  ok('不超上限', emojiChunks.every((c) => c.length <= 21));
  ok('任何一块都不含半截代理对', emojiChunks.every((c) => !hasLoneSurrogate(c)));
  eq('拼接还原全部 emoji', emojiChunks.join(''), emojis);

  const solid = 'a'.repeat(100);
  const solidChunks = splitTelegramText(solid, 32);
  ok('无空格长串正常硬切', solidChunks.length === 4 && solidChunks.every((c) => c.length <= 32));
  eq('无空格长串不丢字', solidChunks.join(''), solid);
}

console.log('\n# prepareTelegramChunks（提及 + 分段联动）');
{
  const body = `${'前文铺垫。'.repeat(6)} [光钻](tg://user?id=8451093530) 接着说下一段。${'后文补充。'.repeat(6)} [茶座](tg://user?id=5064811594)`;
  const chunks = prepareTelegramChunks(body, 36);
  ok('拆出多段', chunks.length >= 2, String(chunks.length));
  ok('每段长度 <= 36', chunks.every((c) => c.text.length <= 36), chunks.map((c) => c.text.length).join(','));
  const allMentions = chunks.flatMap((c) =>
    c.mentions.map((m) => ({
      userId: m.userId,
      slice: c.text.slice(m.offset, m.offset + m.length),
    })),
  );
  eq('跨段后两个提及都完整且偏移精准', allMentions, [
    { userId: 8451093530, slice: '光钻' },
    { userId: 5064811594, slice: '茶座' },
  ]);
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
if (failed > 0) process.exitCode = 1;

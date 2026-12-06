/**
 * S-10：致命错误分类的单测（不联网，用假错误文本）。
 * 跑法：npx tsx tests/unit/errors.test.ts
 */

import { PEER_FLOOD_PAUSE_MS, classifyFatal, extractRpcErrorText, peerFloodAllows } from '../../src/mtproto/errors.ts';
import { floodWaitSeconds } from '../../src/mtproto/ratelimit.ts';
import { classifyAuthError, maskPhone } from '../../src/mtproto/auth.ts';

let passed = 0;
let failed = 0;

function eq<T>(name: string, actual: T, expected: T): void {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  if (same) {
    passed += 1;
    console.log(`  OK   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name} — 实际 ${JSON.stringify(actual)}`);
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

console.log('\n# 会话失效 → 停机重登');
{
  for (const text of ['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'AUTH_KEY_INVALID']) {
    const info = classifyFatal(text);
    eq(`${text} → revoked`, info?.kind, 'revoked');
    ok(`${text} 要停机`, info?.stop === true);
    ok(`${text} 有中文提示`, Boolean(info?.human && /重新登录/.test(info.human)), info?.human);
  }
}

console.log('\n# 账号封禁 → 不重试');
{
  for (const text of ['USER_DEACTIVATED', 'USER_DEACTIVATED_BAN', 'PHONE_NUMBER_BANNED']) {
    const info = classifyFatal(text);
    eq(`${text} → banned`, info?.kind, 'banned');
    ok(`${text} 要停机`, info?.stop === true);
  }
}

console.log('\n# 同一会话被两处使用');
{
  const info = classifyFatal('AUTH_KEY_DUPLICATED');
  eq('→ duplicated', info?.kind, 'duplicated');
  ok('要停机（否则继续重连会作废授权）', info?.stop === true);
  ok('提示里提到双开', Boolean(info?.human && /双开/.test(info.human)), info?.human);
}

console.log('\n# PEER_FLOOD → 不停机但限流陌生人');
{
  const info = classifyFatal('PEER_FLOOD');
  eq('→ peer-flood', info?.kind, 'peer-flood');
  ok('不整体停机', info?.stop === false);
  ok('暂停时长 24 小时', PEER_FLOOD_PAUSE_MS === 86_400_000);
}

console.log('\n# 非致命错误交给重试逻辑');
{
  eq('FLOOD_WAIT 不算致命', classifyFatal('FLOOD_WAIT_42'), null);
  eq('普通网络错误不算致命', classifyFatal('ECONNRESET'), null);
  eq('空串', classifyFatal(''), null);
  eq('小写也能认', classifyFatal('session_revoked')?.kind, 'revoked');
  eq('PHONE_NUMBER_INVALID 不再误判为致命封号', classifyFatal('PHONE_NUMBER_INVALID'), null);
}

console.log('\n# 0.46.0：teleproto 真实错误对象（errorMessage / seconds）与 7-8 位手机号掩码');
{
  const revokedErr = Object.assign(new Error('The session was revoked by the user.'), {
    errorMessage: 'SESSION_REVOKED',
  });
  eq('teleproto SessionRevokedError 靠 errorMessage 命中', classifyFatal(revokedErr)?.kind, 'revoked');
  ok('extractRpcErrorText 拼接 errorMessage 与 message', extractRpcErrorText(revokedErr).includes('SESSION_REVOKED'));

  const pwdErr = Object.assign(new Error('2FA is enabled, use a password to login.'), {
    errorMessage: 'SESSION_PASSWORD_NEEDED',
  });
  eq('teleproto SessionPasswordNeededError 命中 password-needed', classifyAuthError(pwdErr).kind, 'password-needed');

  const floodErr = Object.assign(new Error('Please wait 37 seconds before repeating the action.'), {
    errorMessage: 'FLOOD_WAIT_37',
    seconds: 37,
    name: 'FloodWaitError',
  });
  eq('teleproto FloodWaitError 提取 seconds=37', floodWaitSeconds(floodErr), 37);
  eq('classifyAuthError 识别 FloodWaitError', classifyAuthError(floodErr).retryAfterSec, 37);

  const m7 = maskPhone('+8612345');
  const m8 = maskPhone('+12345678');
  ok('7 位手机号含星号不泄露原文', m7.includes('*') && !m7.includes('8612345'), m7);
  ok('8 位手机号含星号不泄露原文', m8.includes('*') && !m8.includes('12345678'), m8);
}

console.log('\n# 罚站期间能否发消息');
{
  const now = 5_000_000;
  const until = now + 60 * 60_000;
  eq('白名单会话照常', peerFloodAllows({ until, now, allowlisted: true }).ok, true);
  eq('陌生人被拦', peerFloodAllows({ until, now, allowlisted: false }).ok, false);
  const blocked = peerFloodAllows({ until, now, allowlisted: false });
  ok('拒绝理由带剩余分钟', !blocked.ok && /60 分钟/.test(blocked.reason), blocked.ok ? '' : blocked.reason);
  eq('罚站过期后恢复', peerFloodAllows({ until, now: until + 1, allowlisted: false }).ok, true);
  eq('从没被罚', peerFloodAllows({ until: 0, now, allowlisted: false }).ok, true);
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
if (failed > 0) process.exitCode = 1;

/**
 * 「行为」页的字段表。
 *
 * 目的：把散在 `worlds.telegram.*` 里的开关搬到界面上，省得手改 JSON。
 * 这里只做**声明 + 取值 + 校验**，持久化交给 World（它才知道 ctx.persist 怎么写）。
 */

import type { TelegramConfigSection } from './config.ts';

export type FieldType = 'bool' | 'int' | 'enum';

export interface SettingField {
  key: string;
  group: string;
  label: string;
  hint?: string;
  type: FieldType;
  options?: Array<{ value: string; label: string }>;
  min?: number;
  max?: number;
  unit?: string;
  /**
   * 显示单位与存储单位的换算倍数。
   * 例：`maxMediaBytes` 存字节，界面按 MB 显示 → scale = 1024*1024。
   */
  scale?: number;
}

const GUARD_LABELS: Array<{ key: keyof TelegramConfigSection['guard']; labelZh: string; labelEn: string; hint?: string }> = [
  { key: 'deleteRevoke', labelZh: '删除消息', labelEn: 'Delete messages' },
  { key: 'contactWrite', labelZh: '增删联系人', labelEn: 'Add/remove contacts' },
  { key: 'blockUser', labelZh: '拉黑', labelEn: 'Block users' },
];

/** 需要人工拍板的动作：ask / auto / deny。 */
export const GUARD_POLICIES = ['ask', 'auto', 'deny'] as const;

export function behaviorFields(zh: boolean): SettingField[] {
  const t = (cn: string, en?: string): string => (zh ? cn : (en ?? cn));
  const guardField = (key: string, label: string, extra?: string): SettingField => ({
    key: `guard.${key}`,
    group: t('敏感操作的确认', 'Confirmations'),
    label,
    hint: t('允许＝可以做（做不做仍由它自己判断）；先问我＝在 Telegram 回 !ok 才做；不允许＝一律拒绝', 'Allowed (still its own call) / wait for !ok / never')
      + (extra ? `。${extra}` : ''),
    type: 'enum',
    options: [
      { value: 'auto', label: t('允许（不询问）', 'Allowed') },
      { value: 'ask', label: t('先问我', 'Ask me') },
      { value: 'deny', label: t('不允许', 'Never') },
    ],
  });

  return [
    {
      key: 'ownerUserId',
      group: t('主人', 'Owner'),
      label: t('主人 Telegram ID（可留空）', 'Owner Telegram ID (optional)'),
      hint: t(
        '用于接收告警通知与敏感操作审批确认（留空时普通白名单用户不能代批）；不影响它日常通过口令认人',
        'Recipient for alerts and approver for confirmations (when empty, regular allowlisted users cannot approve); does not affect normal recognition',
      ),
      type: 'int',
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
    },
    {
      key: 'inboundRouteHint',
      group: t('反代 / 模型兼容', 'Relay & model compatibility'),
      label: t('入站消息附带回发路由提示', 'Attach Telegram reply routing hint'),
      hint: t(
        '开启后（推荐），在唤醒模型的 TG 消息末尾就地提示「回复请调用 telegram_send_message(to=...)，不要直接回在控制台」；静默归档不加，热生效',
        'Recommended: appends a concise routing anchor on wake-up TG events so proxy/relay models call telegram_send_message instead of replying in console (hot)',
      ),
      type: 'bool',
    },
    {
      key: 'autoRescueReply',
      group: t('反代 / 模型兼容', 'Relay & model compatibility'),
      label: t('漏调工具自动补发回 TG（代码级硬兜底）', 'Auto-rescue missed TG replies (hard fallback)'),
      hint: t(
        '当本轮仅由单个 TG 会话唤醒、模型却忘调任何工具直接把回复输出到主控制台时，自动将这段正文补发回原 TG 会话（默认开；混入控制台/多会话或已调过发送/结束工具时不触发）',
        'When woken solely by one TG chat and the model outputs plain text without calling any send or end_turn tool, automatically forwards that reply to the TG chat (on by default; never triggers on mixed turns or explicit console_send)',
      ),
      type: 'bool',
    },
    {
      key: 'compactTools',
      group: t('反代 / 模型兼容', 'Relay & model compatibility'),
      label: t('精简工具模式（仅暴露 10 个核心工具）', 'Compact tool mode (10 core tools only)'),
      hint: t(
        '专治反代 API / 弱模型因 47 个工具过多而退化成控制台纯文本回复：开启后仅注册收发文字、查会话、读历史、收发媒体与贴纸 10 个高频工具；修改后需点「重启 World」生效',
        'Exposes only the 10 core chat/media/sticker tools (instead of 47) to improve tool calling on weak or proxy APIs; click Restart World after changing',
      ),
      type: 'bool',
    },



    {
      key: 'watchSelf',
      group: t('监听范围', 'What to watch'),
      label: t('你在手机版 / 电脑版上发的消息', 'Messages you send from other devices'),
      hint: t('同一个账号，但不是 bot 自身发出去的消息。忽略＝完全不看；只记录＝存下来但不唤醒模型；照常处理＝当成别人发来的消息', 'Same account, but not sent by the bot itself: ignore / store only / treat as incoming'),
      type: 'enum',
      options: [
        { value: 'off', label: t('忽略', 'Ignore') },
        { value: 'record', label: t('只记录（不唤醒）', 'Record only') },
        { value: 'echo', label: t('照常处理（会接话）', 'Treat as incoming') },
      ],
    },
    {
      key: 'groupTrigger',
      group: t('监听范围', 'What to watch'),
      label: t('群里什么时候理人', 'Group wake-up trigger'),
      hint: t('被 @ 或回复它才唤醒；其余消息照样入库但不叫模型，省 token', 'Only wake on mention or reply; other messages are recorded silently'),
      type: 'enum',
      options: [
        { value: 'mention_or_reply', label: t('@ 或回复（推荐）', 'Mention or reply') },
        { value: 'mention', label: t('只认 @', 'Mention only') },
        { value: 'allowed_senders', label: t('只认白名单里那个人', 'Allowed senders only') },
        { value: 'all', label: t('每条都理（费 token）', 'Every message') },
      ],
    },
    {
      key: 'catchUp',
      group: t('监听范围', 'What to watch'),
      label: t('断线补课', 'Reconnect catch-up'),
      hint: t('重连后把漏掉的消息补回来（消息级）', 'Backfill missed messages after reconnect'),
      type: 'bool',
    },
    {
      key: 'autoImages',
      group: t('媒体', 'Media'),
      label: t('图片自动附给模型', 'Attach incoming photos'),
      hint: t('关掉后模型只能看到 [图片] 占位', 'Off: the model only sees a [photo] placeholder'),
      type: 'bool',
    },
    {
      key: 'autoThumbnails',
      group: t('媒体', 'Media'),
      label: t('视频/文件附缩略图', 'Attach video/file thumbnails'),
      hint: t('不下整段视频，只取预览帧', 'Thumbnail only, never the whole video'),
      type: 'bool',
    },
    {
      key: 'maxMediaBytes',
      group: t('媒体', 'Media'),
      label: t('附件体积上限', 'Max inline media size'),
      hint: t('按 MB 取整；超过这个大小的媒体（图片、音频等）不会自动附给模型', 'Rounded to whole MB; larger images/audio are not attached automatically'),
      type: 'int',
      min: 1,
      max: 100,
      unit: 'MB',
      scale: 1024 * 1024,
    },
    {
      key: 'presence',
      group: t('隐私', 'Privacy'),
      label: t('在线状态', 'Online presence'),
      hint: t('保持沉默＝完全不调接口改状态，手机/桌面该怎样还怎样（推荐）；显示在线＝插件运行期间每 60 秒上报一次在线，退出时只把这条连接标为离线', 'Silent never touches your status; online pings once a minute while running'),
      type: 'enum',
      options: [
        { value: 'silent', label: t('保持沉默', 'Stay silent') },
        { value: 'onlineWhileRunning', label: t('显示在线', 'Appear online') },
      ],
    },
    {
      key: 'autoMarkRead',
      group: t('隐私', 'Privacy'),
      label: t('自动标为已读', 'Auto mark read'),
      hint: t('开了以后，插件收到的消息会被标已读，手机/桌面上的未读红点会一起消失；关着则完全不动', 'Marks incoming messages read (clears badges on your other devices)'),
      type: 'bool',
    },
    {
      key: 'typingIndicator',
      group: t('隐私', 'Privacy'),
      label: t('回复前显示「正在输入」', 'Show typing/upload status'),
      hint: t('发送前自动按内容类型上报状态（正在输入 / 正在录音 / 正在发送图片或文件等）；默认关', 'Show matching chat action before sending (typing / recording voice / uploading media); off by default'),
      type: 'bool',
    },
    {
      key: 'auditLog',
      group: t('隐私', 'Privacy'),
      label: t('审计日志（记录工具调用）', 'Audit log (tool calls)'),
      hint: t('开启后把「哪个工具、参数摘要、结果」写到 data/telegram/audit.jsonl（已脱敏；单个文件超过 5 MB 轮转一份）。默认关', 'Log tool calls to audit.jsonl (redacted, rotated at 5 MB). Off by default'),
      type: 'bool',
    },
    {
      key: 'panelHistoryLimit',
      group: t('消息合并', 'Batching'),
      label: t('会话页默认历史条数', 'Default panel history count'),
      hint: t('双击会话时展开多少条（10–900）', 'How many messages to show on double-click'),
      type: 'int',
      min: 10,
      max: 900,
      unit: t('条', 'msgs'),
    },
    {
      key: 'mergeWindowMs',
      group: t('消息合并', 'Batching'),
      label: t('合并窗口', 'Merge window'),
      hint: t('同一会话连发时，这个窗口内的消息合成一条事件；0 = 逐条投递。攒满 10 条或从第一条起超过 8 秒会立刻投递', '0 = deliver each message'),
      type: 'int',
      min: 0,
      max: 15_000,
      unit: 'ms',
    },
    {
      key: 'fileByWhitelisted',
      group: t('敏感操作的确认', 'Confirmations'),
      label: t('白名单私聊发文件（个人材料）', 'Send files in allowlisted DMs'),
      // 默认「允许」：主人要东西不该被拦；其余由 bot 自己按意愿判断
      hint: t('默认允许（主人要东西不该被拦）。群、频道、TG 机器人账号一律不能发文件；表情/贴纸/GIF/语音不受限', 'Allowed by default; groups and bots never get files'),
      type: 'enum',
      options: [
        { value: 'auto', label: t('允许（不询问）', 'Allowed') },
        { value: 'ask', label: t('先问我', 'Ask me') },
        { value: 'deny', label: t('不允许', 'Never') },
      ],
    },
    ...GUARD_LABELS.map((item) => guardField(String(item.key), t(item.labelZh, item.labelEn), item.hint)),
  ];
}

/** 从当前配置里取这些字段的值。 */
export function behaviorValues(cfg: TelegramConfigSection, zh: boolean): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of behaviorFields(zh)) {
    if (field.key.startsWith('guard.')) {
      const key = field.key.slice('guard.'.length) as keyof TelegramConfigSection['guard'];
      values[field.key] = cfg.guard?.[key] ?? 'auto';
    } else {
      const raw = (cfg as unknown as Record<string, unknown>)[field.key];
      // 有换算倍数就按显示单位返回（例：字节 → MB）
      if (field.scale && typeof raw === 'number') {
        values[field.key] = Math.max(1, Math.round(raw / field.scale));
      } else {
        values[field.key] = raw;
      }
    }
  }
  return values;
}

/**
 * 校验并规整补丁。
 * 返回 `{ config }`（普通字段）与 `{ guard }`（策略字段）——调用方分别持久化。
 */
export function applyBehaviorPatch(
  patch: Record<string, unknown>,
  zh: boolean,
): { config: Record<string, unknown>; guard: Record<string, string>; changed: string[] } {
  const fields = new Map(behaviorFields(zh).map((field) => [field.key, field]));
  const config: Record<string, unknown> = {};
  const guard: Record<string, string> = {};
  const changed: string[] = [];

  for (const [key, raw] of Object.entries(patch ?? {})) {
    const field = fields.get(key);
    if (!field) continue; // 不在白名单里的键一律忽略

    if (field.type === 'bool') {
      const value = raw === true || raw === 'true' || raw === 1;
      config[field.key] = value;
      changed.push(`${field.label} = ${value ? '开' : '关'}`);
      continue;
    }

    if (field.type === 'int') {
      const blank = raw === '' || raw === null || raw === undefined;
      if (blank && field.key !== 'ownerUserId') {
        throw new Error(`${field.label}：不能为空，请填数字`);
      }
      const value = blank ? 0 : Math.round(Number(raw));
      if (!Number.isFinite(value)) throw new Error(`${field.label}：需要数字`);
      const min = field.min ?? Number.MIN_SAFE_INTEGER;
      const max = field.max ?? Number.MAX_SAFE_INTEGER;
      const clamped = Math.min(max, Math.max(min, value));
      // 界面单位 → 存储单位（例：MB → 字节）
      config[field.key] = field.scale ? clamped * field.scale : clamped;
      changed.push(`${field.label} = ${clamped}${field.unit ? ` ${field.unit}` : ''}`);
      continue;
    }

    const value = String(raw ?? '');
    const allowed = (field.options ?? []).map((option) => option.value);
    if (!allowed.includes(value)) throw new Error(`${field.label}：只能是 ${allowed.join(' / ')}`);
    if (field.key.startsWith('guard.')) {
      guard[field.key.slice(6)] = value;
      changed.push(`${field.label} = ${value}`);
    } else {
      config[field.key] = value;
      const label = field.options?.find((option) => option.value === value)?.label ?? value;
      changed.push(`${field.label} = ${label}`);
    }
  }

  return { config, guard, changed };
}

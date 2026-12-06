# MTProto 库兼容性评估（P0.0）

- 探针：`scripts/probe.mts`（`npm run probe`，离线静态段）
- 环境：Windows / Node 20+ / tsx 4.x
- 实测时间：2026-11-10（0.44.0 补充验证 `teleproto/network` 传输层与 `messages.GetForumTopics` 参数；0.45.0 补充验证 `Api.InputMessageEntityMentionName`、`utils.getInputUser`、`Api.messages.SetTyping` 的 `topMsgId` + 6 类 `SendMessage*Action` 及 `client.sendFile` 原生 `InputReplyToMessage` 支持；0.46.0 深度核验 `teleproto@1.233.0` 源码的 RPC 错误字段、`signInWithPassword` 签名、`downloadMedia({ thumb })` 回落行为、`Utils.getPeerId` 9 位频道编码与 `MessageReplyHeader.forumTopic` 字段）
- 被测：`teleproto@1.233.0`、`telegram@2.26.21`（npm 上是 2.26.22 发布的 GramJS，末版）

## 1. 静态兼容结果（11/11 全通过，两库相同）

| 检查 | teleproto | telegram |
|---|---|---|
| ESM `import`（CJS 包在 Node ESM 下可导入） | OK | OK |
| `TelegramClient` 命名导出 | OK | OK |
| `Api` 命名导出 | OK | OK |
| `sessions.StringSession` 可构造、可 `save()` | OK | OK |
| client 原型 15 个方法（connect/sendCode/signInWithPassword/sendMessage/sendFile/downloadMedia/getMessages/getDialogs/getParticipants/getMe/getEntity/invoke/addEventHandler/iterMessages/disconnect） | OK | OK |
| TL 构造器 32 个（auth/messages/channels/contacts/users/updates/upload/help） | OK | OK |
| 论坛话题方法（`channels.*` 或 `messages.*` 任一） | OK | OK |
| `InputReplyToMessage` / `InputMediaDocument` / `UpdateMessageID` | OK | OK |
| `events.NewMessage` | OK | OK |
| 自身消息关联通道 | OK（`UpdateMessageID`） | OK（`UpdateMessageID`） |
| 不联网构造 client | OK | OK |

## 2. 必须记住的关键差异

| # | 差异 | 影响 | 处置 |
|---|---|---|---|
| 1 | **论坛话题换了命名空间与参数名**：gramjs 用 `Api.channels.GetForumTopics({ channel })`；teleproto 已迁到 `Api.messages.GetForumTopics({ peer })` | 直接抄 gramjs 示例会报 “not a function” 或 “Required object peer is undefined” | 适配层 `lib.ts` 返回命名空间 `ns`，`client.ts` 按 `ns` 自动传 `peer` 或 `channel`，业务层只调 `port.topics()` |
| 2 | **`message` 构造器已无 `random_id`**（两库一致，现代 layer 移除） | 原计划「用 `message.randomId` 认出自己发的消息」**不成立** | 改用 `updateMessageID{ id, random_id }` 关联（§13.4 已改） |
| 3 | **传输层与代理**：teleproto 1.233.0 通过 `teleproto/network` 提供 `HttpProxyTransport` / `SocksTransport` / `MTProxyTransport` / `NetSocket`（旧 `proxy` 选项已标 `@deprecated`） | 传 `transport` 取代旧 `proxy` 可动态切换系统代理与直连 | `lib.ts` 懒加载 `teleproto/network`，`proxy.ts` 基于 `NetSocket` 构建 `AutoProxyTransport` |
| 4 | **`InputMessageEntityMentionName` 需要 `InputUser` 而非 `InputPeerUser`** | `client.getInputEntity(userId)` 返回 `InputPeerUser`，直接传入实体会类型不匹配 | `client.ts` 通过 `utilsApi.getInputUser()`（并带字段兜底）转为 `Api.InputUser` / `Api.InputUserSelf`；解析失败时降级为纯显示名 |
| 5 | **动态输入状态构造器参数差异** | `SendMessageUpload{Photo,Video,Document}Action` 必填 `{ progress: 0 }`，而 `Typing`/`RecordAudio`/`ChooseSticker` 无参 | 统一封装在 `client.ts` 的 `buildChatAction()`，配合 `Api.messages.SetTyping({ peer, action, topMsgId? })` |
| 6 | **RPC 错误码不在 `error.message` 而在 `error.errorMessage` / `error.seconds`** | `SessionPasswordNeededError` / `SessionRevokedError` / `FloodWaitError` 等子类把英文长句放 `message`，只读 `error.message` 会漏判 2FA、S-10 致命保护与限流 | `errors.ts` 新增 `extractRpcErrorText()`，`ratelimit.ts` 优先读 `error.seconds`，全链路统一使用 |
| 7 | **`signInWithPassword(apiCredentials, authParams)` 为双参数签名** | 只传单参会导致 `authParams` 为 `undefined` 并在 2FA 登录时必抛 `TypeError` | `client.ts:checkPassword()` 补全首参 `{ apiId, apiHash }` |
| 8 | **`downloadMedia(msg, { thumb: 0 })` 在无缩略图文档上静默回落整文件下载** | 大体积 `.zip`/`.mkv` 或 `.tgs` 会把整文件拉进内存堆引发 OOM | `client.ts` 新增 `pickSafeThumb()` 预检可下载且 ≤2 MB 的非矢量缩略图，无则直接返回 `null` |
| 9 | **`Utils.getPeerId` 频道 ID 用字符串 `"-100" + id` 而非 `-(1e12 + id)`** | 9 位老频道用算术加法会多出一个 `0`（`-1000...`），被 `resolveId` 误判成 `PeerChat` | `client.ts` 统一使用 `markChannelId()` 与 `/^-100[^0]\d*$/` 校验 |
| 10 | **`MessageReplyHeader` 仅有 `forumTopic: boolean`，无 `forumTopicId`** | 顶层发在论坛话题里的消息把话题 id 放在 `replyToMsgId` 且无 `replyToTopId` | `toMsg()` 依据 `forumTopic && !replyToTopId` 区分话题归属与真实引用 |
| 11 | **`NewMessageEvent` 的 `getSender()` 在 `event.message` 上、`InputDocument.fileReference` 要求 `Buffer`** | `event.getSender` 为 `undefined`；传入普通 `Uint8Array` 在 TL 编码时抛错 | 改用 `raw.getSender()`；`toStickerInfo`/`inputDocumentOf` 统一 `Buffer.from()` |
| 12 | 包体积/依赖：telegram 2.05MB / 226 files；teleproto 5.01MB / 433 files，依赖 `cifrante`(native crypto) `socks` `buffer` `big-integer` `node-localstorage` `mime`，启动日志 `crypto: native` | 安装体积、原生加密路径不同 | teleproto 走 Node 原生 crypto，CPU 开销更低；体积大 3MB 可接受 |

## 3. 结论

**只用 teleproto**，理由：

1. GramJS 已归档（npm 直接给 deprecated 警告，官方指向 teleproto），新特性（新 layer、新 sticker/forum 方法）只在 teleproto 里有；
2. 静态兼容性两库完全等价，teleproto 没有缺项；
3. 唯一差异（论坛话题命名空间）被适配层吸收，业务代码无感。

`telegram`（GramJS）**已不再安装**：`MT_LIB` 开关在 0.41.0 删除，`lib.ts` 只 import teleproto。
任一项探针对 teleproto 失败时不再有"切回另一库"这条退路——直接阻断发布。

## 4. 待办：真账号在线探针（P0 验收时跑）

需要 `TG_API_ID` / `TG_API_HASH`（my.telegram.org 自建应用）+ 手机号，六项：

| # | 项 | 判据 |
|---|---|---|
| O1 | 登录 + 2FA | `authorized`，`getMe()` 返回本账号 |
| O2 | StringSession | `session.save()` → 新 client 用该串 `connect()` 后 `checkAuthorization()===true` |
| O3 | 消息监听 | 另一设备发一条 → `NewMessage` 触发 |
| O4 | 文件下载 | `downloadMedia` 落地文件，字节数 > 0 |
| O5 | 联系人 | `contacts.getContacts` 返回列表（可为空） |
| O6 | 贴纸 | `SearchStickerSets('cat')` 有结果；`GetStickerSet` 返回 `documents` |

任一项对 teleproto 失败 → 阻断发布（不再有第二库可切）。

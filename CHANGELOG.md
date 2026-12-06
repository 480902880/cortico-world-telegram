# CHANGELOG

## 0.46.0 — 反代/中转站渠道路由加固与代码级硬兜底（1+2+3+4 方案）+ 深度安全与 `teleproto` 兼容全面修复

### 反代 API / 弱模型防错回控制台（1+2+3 软引导 + 4 代码级硬兜底）
- **方案 1 — 入站唤醒事件就地加「路由锚点」（`inboundRouteHint`，默认开、热生效）**：所有会唤醒模型的入站 TG 事件（私聊/群/频道单条与合并批、表情反应、消息编辑唤醒）末尾自动附带一行紧贴消息的路由提示，明确告知直接打字只会出现在 Coopanion 控制台、对方看不到，并直接给出 `telegram_send_message(to="<chatId>"[, topic=<topicId>])` 与「发完直接结束、不要在控制台复述」的提醒；静默归档与自身记录不加，零上下文污染。
- **方案 2 — 系统提示词顶部写死「渠道隔离铁律」**：在 [src/prompt/ENV_PROMPT.md](src/prompt/ENV_PROMPT.md) 最前部明确区分控制台输出与 Telegram 工具输出，要求收到 `[TG ...]` 时必须调用 `telegram_send_*` 回复且不要在控制台复述正文。
- **方案 3 — 精简工具模式（`compactTools`，默认关、改完重启 World 生效）**：专治反代 API / 劣质中转站面对 47 个工具 schema 时退化为控制台纯文本回复。开启后仅向模型暴露 10 个核心日常工具（`status / list_chats / search_chats / read_messages / send_message / download_media / send_media / find_local_media / send_sticker / list_stickers`），同步精简 `{{telegram.capabilities}}`（`describe.json` 仍保持全量 47 工具声明）。
- **方案 4 — 代码级硬兜底自动补发（`autoRescueReply`，默认开、热生效）**：新增 [src/inbound/rescue.ts](src/inbound/rescue.ts)，接入 Cortico World API v6 原生 `outputTap()`、`onEventsSettled()`、`onRunPhase()`、`onTurnEnded()`、`onHandoffEnded()` 钩子。当本回合**严格仅由单个 TG 私聊/群聊的唤醒事件触发**（结合 `host.store` 游标核验同期无控制台/桌宠/其他平台或多会话混入），模型却未调用任何 TG 发送工具、`console_send`、`end_turn` 或其他通道发言工具，而是直接把普通对话正文输出到了主 session 并自然结束时，插件自动过滤 `<think>` 思考块并拦截疑似泄漏的 `<tool_call>` / JSON / 系统标签后，直接将正文补发回原 Telegram 会话（群聊自动引用触发消息并保留话题归属），走完整白名单/策略/限流链路并写审计日志。上述 3 项兼容开关统一收口在「行为 → 反代 / 模型兼容」分组中（行为页共 **20 项**，不与「配置」页重复）。
- **贴纸与语音自然表达轻量加权（按能力感知、服从人设、与其它扩展无冲突）**：
  - 在 [src/prompt/ENV_PROMPT.md](src/prompt/ENV_PROMPT.md) 顶部增设「自然表达」短段，仅作为可选加分提醒（绝不强制每句带图、不覆盖人设、不与桌宠/情绪/TTS/其他表情包扩展冲突）；
  - `{{telegram.stickers}}` 新增展示账号已装 Telegram 贴纸包列表（5 分钟缓存，含短名与张数），让弱模型与精简工具模式无需额外查询就知道手上有哪些可用贴纸；
  - `{{telegram.media}}` 与 `inboundRouteHint` 仅在实际具备贴纸素材或语音发送能力（可用 `ffmpeg` / 已配语音目录）时才附带极轻量的可选表达提示，无能力时不提示、不强求。

### 关键 `teleproto@1.233.0` 真实协议 Bug 修复
- **修复 RPC 错误码分类失效（导致 2FA、S-10 致命保护与 FloodWait 漏判）**：`teleproto` 将可读英文放在 `error.message`，把协议错误码（`SESSION_PASSWORD_NEEDED` / `SESSION_REVOKED` / `AUTH_KEY_DUPLICATED` / `PEER_FLOOD` / `FLOOD_WAIT_X`）放在 `error.errorMessage` 与 `error.seconds`。新增 `extractRpcErrorText()` 并重构 `classifyFatal` / `classifyAuthError` / `floodWaitSeconds` / `client.guard()` 统一读取，同时将 `PHONE_NUMBER_INVALID` 移出致命封号分类避免输错手机号误锁死。
- **修复 2FA 两步验证密码提交必崩**：补全 `client.signInWithPassword(apiCredentials, authParams)` 双参数调用（此前漏传首参导致开启两步验证的账号必抛 `TypeError`）。
- **修复无缩略图大文档触发整文件读入内存（OOM 隐患）**：`fetchThumbnail()` 改为先用 `pickSafeThumb()` 校验媒体确实携带可下载且 ≤2 MB 的非矢量缩略图后再调用 `downloadMedia`，不再因无缩略图的 `.zip`/`.mkv`/`.tgs` 退回整文件下载进堆内存。
- **修复登出后原地重登永久收不到消息**：移除 `AuthMachine.logout()` 在 `port.logOut()` 之后多余的 `port.disconnect()`（此前会顺手清空 `handlers`），并把 `client.ts` 的生命周期与更新处理器销毁器彻底拆分。
- **修复多项底层协议细节**：
  - 修复 `UpdateDeleteChannelMessages` 构造普通对象缺少 `SUBCLASS_OF_ID` 导致超级群/频道撤回事件 100% 丢失（改为 `new Api.PeerChannel`）；
  - 修复论坛话题 `toMsg()` 读取不存在的 `forumTopicId` 字段导致话题顶层消息丢失 `topicId` 并误触发群回复回查（改按 `replyTo.forumTopic === true` + `replyToTopId` 正确区分）；
  - 修复 9 位老频道 ID 归一化与 `teleproto` 的 `"-100" + id` 字符串规则不匹配（新增 `markChannelId()` 与正则 `isChannelId()`）；
  - 修复 `SentTracker` 因 `UpdateMessageID` 先于 RPC 返回触发二次 `onMessageId()` 写入跨群通配 `*:<id>` 的污染，以及 `cancelSend()` 误清空既有 `lastSendAt`；
  - 修复 `toInputUser` 放行 `InputUserEmpty`、`inputDocumentOf` 传入非 `Buffer` `Uint8Array`、`sendText` 分段上限（15 段）与部分失败回报已发 ID、`sendFile`/`sendAlbum` 1024 字 caption 预校验与 `parseMode: false`、`editText` 支持原生 `@提及`、转码临时 `.ogg` 语音文件 `finally` 自动清理、`floodSleepThreshold: 0` 消除双重睡眠、`raw.getSender()` 预热发信人昵称与 `userNameCache` 命名空间隔离、`reactions.ts` 取最新反应者 `recent[0]`、`topics()` 捕获 `CHANNEL_FORUM_MISSING` 返回空数组、`participants()` 兼容基础群搜索与管理员筛选。

### 安全与运行时加固
- **修复 `watchSelf` 越过白名单泄露非白名单自发消息**：手机/电脑版发出的消息现在严格校验监听开关与白名单，名单外彻底丢弃不入事件库也不写 `state.json`；且 `msg.viaClient === true` 在 `echo` 模式下不再二次唤醒模型，彻底杜绝自言自语死循环。
- **修复 `as_voice` / 唱歌目录策略绕过与跨会话转发漏洞**：`as_voice` 与 `isSongDirPath` 改为强制校验真实音频文件（`.ogg/.opus` 校验 `OggS` 魔术头），相册统一按 `file` 策略；`telegram_forward_messages` 补充源会话 `from` 白名单校验；`telegram_unblock_user` 补齐 `danger` 策略与 `guard.blockUser`；`isBotChat()` 在 RPC 瞬时失败时改为 fail-closed。
- **自然语言审批加固**：修复 `classifyOwnerReply()` 将 `"not ok"` / `"not sure"` / `"可以不"` / `"不太可以"` / `"发给他个屁"` 误判为同意的漏洞；改用密码学 `crypto.randomInt` 生成审批码并设队列上限（50 条）；多条待审并存时改为列出清单要求点码确认避免误批；补齐审批结果写入 `audit.jsonl` 与事件流；修复 `handleApprovalCommand` 原子 `take()` 与补课期间误触发 `!ok`。
- **路径护栏、审计脱敏、Windows ACL 与依赖安装加固**：
  - `resources-guard.ts` 先展开 `realpathSync.native` 再检盘符根，拦截 `C:\Users` / `/home` / `/Users` / `/root`、UNC 根与管理共享（`C$`），`setResources` 同步拦截部署根目录与数据目录；
  - `resources.ts` `realPathPrefix` 去除 `\\?\` 前缀，`resolveForSend` 校验 `isFile()` 并扩充敏感文件名/数据库黑名单，`scanRecent` 过滤敏感文件，`ResourceIndex.save` 改原子写；
  - `audit.ts` 修复 JSON 序列化键值对（`"password":"..."`）、带分隔符国际手机号与 Telegram Bot Token 漏脱敏，`withAudit` 修复 `'denied'` 死分支并记录 `chat_id`；
  - `acl.ts` 将 Windows `icacls` 合并为单次原子调用（消除空 DACL 锁死窗口）并跳过不存在文件；
  - `deps.ts` 过滤子进程环境变量中的宿主密钥、移除危险父目录安装回退并增加 5 分钟超时；`stop()` 同步终止在途依赖安装；
  - `proxy.ts` 报错不再回显含密码/secret 的原始 URL，禁止对 `env` 代理与 407 鉴权失败静默降级直连，本地 PAC 禁止跨站重定向并限流读取字节；
  - `InstanceLock` 改原子心跳写盘（`tmp → rename`）并修复容器 PID 1 重启死锁；`auth.ts` 修复 7–8 位手机号未掩码泄露。
- **运行时、面板与工具体验修复**：
  - 修复群回复无缓存 `getMessage` RPC 风暴（引入有界 `quoteOutCache`）；
  - 修复 `stop()` 停机顺序竞态、`onRevoked`/`logout` 未停 `presenceTimer` 导致每分钟复活死连接、以及存储管理清除 session 不登出问题；
  - 修复入站音频 MIME 归一化顺序（兼容 `audio/opus; codecs=opus`）、合并窗口按 `(chatId, topicId)` 分桶防论坛话题混并、停机/投递后再推进游标、群聊渲染带 `(#senderId)` 防冒充、编辑/删除失效 `quoteCache`、`ownerUserId` 上限提升至 `Number.MAX_SAFE_INTEGER` 并合并 `ownerUserIds`、`sendLocalSticker` 支持裸文件名、`openDir` 防非法类型/非目录/无 `xdg-open` 崩溃、`listChats` 带筛选扩大拉取窗口、`telegram_read_messages` 输出消息时间；
  - WebUI：`api_hash` 改密码框、`autocomplete="off"`、登录后清空内存手机号与密码框、修复只读目录文案与无包管理器时隐藏安装按钮；补齐 `settings.ts` 英文标签；修复 `scripts/probe.mts` 移除已删的 `telegram` 检查；CI `verify.yml` 增加 `ubuntu-latest` 矩阵与 `npm ci`，`release.yml` 增加标签与版本一致性校验。

## 0.45.0 — 模型自适应直听语音 + 群聊与发送体验全面升级

### 模型自适应能力（零新增硬开关）
- **原生语音/音频自适应直听**：入站语音条（`voice`）与音频（`audio`）实时探测当前活跃模型的 `host.modelFacts.accepts(mime)` 能力，不新增硬性开关：
  - 当前模型支持音频输入（如 Gemini）且未超出 `maxMediaBytes` 时，自动通过 `MtprotoClient.fetchAudio()` 附带音频字节给模型直接听懂；
  - 切换到不支持音频的模型（如 DeepSeek / GLM）时自动跳过下载（零浪费流量），且 `{{telegram.media}}` 立即失效缓存并如实告知模型当前无法听清语音；
  - `telegram_download_media` 同样兼容 `audio/opus` → `audio/ogg` 归一化，音频模型手动下载也能直接附带。
- **动态输入状态（复用现有 `typingIndicator` 隐私开关）**：`sendTyping(chat, action, topicId)` 按实际发送动作自动上报对应状态——文字用「正在输入」、语音条用「正在录音」、图片/相册用「正在发送图片」、视频/GIF 用「正在发送视频」、文件用「正在发送文件」、贴纸用「正在挑选贴纸」，并支持论坛话题 `topMsgId`。
- **原生可点击 `@提及` 与超长消息自动分段**：新增 [src/mtproto/text.ts](src/mtproto/text.ts)，`telegram_send_message` 自动将 `[显示名](tg://user?id=数字ID)` 解析为 MTProto 原生 `Api.InputMessageEntityMentionName`（解析不到实体时平滑降级为纯显示名），并按 Telegram 4096 字符上限自动分段（优先段落/句末断句、不劈开 emoji 代理对、不切断提及区间、后续分段保留 `topic` 归属）。

### 核心 Bug 修复与体验优化
- **消除语音/文件发送工具幻觉**：修正 `telegram_send_media` 参数描述中误导性的 `requires .ogg/.opus`（明确说明 `.wav/.mp3` 等会自动由 ffmpeg 转码，并明示不存在 `telegram_send_voice` / `telegram_send_file`）；修正 `{{telegram.media}}` 仅检查配置字符串而忽略系统 `PATH` 上 `ffmpeg` 的问题（改为调用真实 `ffmpegAvailable()` 探测）；在 `src/prompt/ENV_PROMPT.md` 顶部补充发送速查表并改写语音规则随 `{{telegram.media}}` 实时联动。
- **修复白名单群未命中触发条件的消息被静默丢弃**：`gate()` 拆分 `archiveOnly` 标志，白名单群里未 `@` / 未回复机器人的消息改为以 `{ deliver: false }` 静默归档入库（不下载媒体、不唤醒模型、不花 token），保留连贯群聊上下文；同步让 `handleEdit()` 遵循 `groupTrigger`，避免群里无关消息编辑频繁唤醒模型。
- **补全发送者昵称与表情反应人名**：在 `MtprotoClient` 新增有界 `userNameCache`（从 `me` / `dialogs` / `contacts` / `participants` / `userInfo` / `history` / `search` / `NewMessage` 实体与异步预热填充），群消息、引用正文与表情反应不再退回裸数字 ID。
- **持久化自身消息 ID（重启不失忆）**：`StateStore`（`state.json`）向后兼容新增每会话 `ownIds` 列表（默认保留最近 100 条，`bump()` 保留不覆盖）；重启后别人回复机器人旧消息或给旧消息点表情仍能准确唤醒。对超出窗口的更早消息，群内 `mention_or_reply` 触发还会自动回查被引用消息的 `out === true` 兜底。
- **补齐私聊/基础群撤回监听**：MTProto 的 `UpdateDeleteMessages` 在私聊与基础群中不含 `peer`，新增有界 `msgChatMap` 反查所属会话，撤回通知不再漏报。
- **媒体 / 相册 / 贴纸 / GIF 全系支持引用与论坛话题**：保持 47 个工具名完全向后兼容，为 `telegram_send_media`、`telegram_send_album`、`telegram_send_gif` 补齐可选 `reply_to` 与 `topic` 参数，为 `telegram_send_sticker` 补齐可选 `topic` 参数。
- **修复多处细节问题**：
  - `resolveChat()` 与 `runCatchUp()` 对 `-100…` 超级群 ID 优先查询 `client.knownChatKind(id)`，不再一律硬判为 `channel`。
  - 修复 `sendMedia()` / `sendLocalSticker()` 审批同步放行路径返回假 `messageId: 0` 的问题。
  - 修复 `mediaBlobs()` 中 `autoImages=false` 误连带关闭缩略图与语音附件的问题。
  - 修复 `src/config.ts` 注释中的控制字符错字。

### 测试与文档
- 新增 [tests/unit/text.test.ts](tests/unit/text.test.ts)（25 项单测覆盖 `@提及` UTF-16 偏移、emoji 代理对与跨段重算），扩充 `tests/unit/state-store.test.ts` 与 `tests/lifecycle.ts` 覆盖跨重启 `ownIds`、模型自适应听语音、群静默归档、动态输入状态与超级群判定（43 组单测 + 契约 + 市场自检 + 生命周期全通过）。
- 同步更新 `README.md`、`SECURITY.md`、`src/prompt/ENV_PROMPT.md` 及 `docs/` 全部开发文档。

## 0.44.1 — 凭据保存与重启修复 + 路径归属校验加固

### 凭据与重启修复
- **修复自定义 `api_id / api_hash` 切换后无法重启扩展的死锁**：`setCredentials()` 之前会把 `apiId` 单独写入 `config.json`（不写 `apiHash`），导致重启 World 或重新启用扩展时触发 `填了 api_id 但没填 api_hash（两者必须成对）` 报错而无法启动。现改为：
  - 保存前先通过 `resolveCredentials()` 前置校验 `api_id`（正整数）与 `api_hash`（32 位十六进制），非法输入直接拒绝而不写入脏数据。
  - 将 `TG_API_ID` 与 `TG_API_HASH` 成对写入部署 `.env`（`ctx.storeSecret`），并清空 `config.json` 中残留的 `apiId` / `apiHash`（`0` / `''`），避免明文 `api_hash` 落入 `config.json` 或残留半对字段。
- **修复完整重启 Coopanion 后 `.env` 凭据失效回退内置凭据**：`definition.ts`（`preflight`）与 `world.ts`（`start()`）解析凭据时改为通过 `ctx.secret(name) || process.env[name]` 读取部署 `.env`，不再因只查 `process.env` 而静默回退到内置 `api_id=2040`。
- **兼容旧版残留配置自动修复**：从 `0.44.0` 升级时若 `config.json` 仍残留孤立 `apiId`（无 `apiHash`），且 `.env` 已存在同号 `TG_API_ID` 与合法 32 位十六进制 `TG_API_HASH`，`resolveCredentials()` 自动以 `.env` 凭据兼容启动。
- **登录前即可在面板切换凭据**：登录页将「凭据（`api_id / api_hash`）」卡片抽离并在未登录 / 报错 / 失效态与已登录态同时展示，保存成功后自动清空 `api_hash` 输入框明文，支持先填入自己的凭据 → 保存 → 重启 World 再登录。
- **停机清理凭据状态**：`stop()` 时一并清空内存中的 `auth` 与 `credentials` 缓存，防止重启前后残留旧状态。

### 路径归属校验与测试
- **修复 Windows 8.3 短路径与联接父目录下缺失文件的路径归属校验**（`src/resources.ts`、`src/world.ts`）：新增 `realPathPrefix()` / `isPathInside()`，目标文件尚未创建时向上回溯到最近存在的祖先目录执行 `realpathSync.native` 再拼回剩余路径段，消除「目录已展开、缺失文件未展开」的比较错配。
- 补齐 `tests/unit/credentials.test.ts`、`tests/lifecycle.ts`、`tests/unit/send-path.test.ts` 对应回归用例。

## 0.44.0 — 自动跟随系统代理 + 稳定性与安全全面修复

### 网络与代理
- **开箱自动跟随系统代理（无需开启虚拟网卡 / TUN）**：新增 [src/mtproto/proxy.ts](src/mtproto/proxy.ts)，基于 `teleproto/network` 原生 `HttpProxyTransport` / `SocksTransport` / `MTProxyTransport` 构建动态传输层。
  - 自动按优先级解析：显式配置 `transport.proxy` → 环境变量（`ALL_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY`，尊重 `NO_PROXY=*`）→ **系统代理**（Windows 注册表单端口如 `127.0.0.1:7897`、分协议 `http=/https=/socks=`、本机 PAC；macOS `scutil --proxy`）→ 直连。
  - 每次建连或断线重连动态感知系统代理变化（2 秒缓存 + 并发去重），中途开关代理软件或切直连无需重启。
  - 同步移除了登录页关于「必须开启 TUN / 虚拟网卡」的旧提示。

### 核心 Bug 修复
- **面板与配置**：
  - 修复「行为」页所有数字项（`ownerUserId`、`maxMediaBytes`、`panelHistoryLimit`、`mergeWindowMs`）未注册收集回调导致无法保存的问题。
  - 修复登录页「保存白名单」剥离群/频道 ID 负号（`-100…` 变正数）的问题。
  - 修复「行为」页开关热生效：`typingIndicator` 正式接入发送文字前上报；`presence`、`auditLog`、`catchUp`、`approvalTtlMinutes` 保存后立即生效；`this.cfg` 嵌套配置项补全默认合并。
  - 修复面板保存/报错提示被 `load()`/`reload()` 覆盖、`api_hash` 标签与服务端校验不一致、历史抽屉快切会话竞态及按钮反馈 8 秒卡死问题。
- **消息与连接**：
  - 修复 `peerIdOf()` 将超级群（`PeerChannel`）一律误判为广播频道导致超级群消息被丢弃的问题。
  - 修复 `SentTracker` 先查无会话区分的 `sentIds` 导致他人跨群同号消息被误判成我方消息并静默丢弃的问题，并增加容量上限与发送失败回滚。
  - 修复 `handleMessage()` 提前返回分支未推进 `lastSeenId` 导致 10 分钟定时补课重放旧审批回复与自发消息循环的问题（且补课历史不再触发待审批）。
  - 修复登出或会话失效（`revoked`）后无法原地重新登录的问题（销毁旧客户端停掉后台重连、清空旧 session、通知状态机、重登自动重挂更新处理器）。
  - 接入 `teleproto` 的 `onDisconnect` / `onReconnecting` / `onReconnect` 钩子，同步状态灯并真正触发断线重连补课。
  - 修复 `topics()` 传参（适配 `Api.messages.GetForumTopics` 的 `peer` 字段）、话题无引用发消息的 `replyToMsgId`、`forward()` 支持 `UpdateNewChannelMessage`、`UpdateMessageReactions` 提取嵌套 `peerId.userId`、`mentionsUser()` 词边界防误触发。
  - 修复下载非图片大文件时为嗅探 12 字节魔术头而整文件同步读入内存的问题（改为仅读前 12 字节）。
- **审批、权限与审计**：
  - 保留自然语言审批（人情味不变），修正 `"不好"`/`"不能发"` 误判为同意及 `"你好"`/`"book"`/`"know"` 误触发的问题。
  - 审批人收口为显式 `approverUserId` 或配置的主人 ID（`ownerUserIds` / `ownerUserId`），不再放开给全部白名单用户。
  - 群消息策略与白名单完整接线：群里放行聊天、语音、翻唱（唱歌目录）、表情包与 GIF，拦截个人资料/文件类及危险操作；`sendMedia`/`sendAlbum`/`sendSticker`/`sendGif`/`sendLocalSticker` 统一校验监听白名单。
  - 修复审计日志 `withAudit` 抛异常错记 `'done'`、`redactAudit` 手机号正则误伤 `-100…` 超级群 ID，以及 `.env.*` / `id_ecdsa` 发送黑名单遗漏。
- **工具与兼容**：
  - 全工具处理器加统一异常兜底；修复 `telegram_install_sticker_set` 忽略 `OpOutcome`、`telegram_list_stickers` 本地形态标注、`stickerMime` 的 `.jpg`/`.gif`、跳过超大图打标签顺延补位、`telegram_block_user` 记录 `reason`。
  - 修复 Windows 含空格路径的 `DepsInstaller` `spawn`、语音转码 `ffmpegAvailable` 不永久缓存 `false` 与同毫秒文件名碰撞、`InstanceLock` 释放校验与时间戳记录。

### 性能与仓库清理
- 入站动态 GIF / 动态贴纸 / 超限图片按元信息预过滤，避免整段下载后丢弃；`sendMedia` 处理 blob 句柄只落盘一次；`isDuplicate()` 改为均摊 O(1) 淘汰；收敛无界缓存并串行化 `RateLimiter.acquire()`；消除目录重复同步扫描并清理空媒体缓存子目录。
- 清理根目录误提交的 0 字节文件（`cd`/`git`/`main`/`npm`）及废弃 `src/icon.svg`；同步更新全部文档与 42 组单元测试。

## 0.43.1–0.43.12 — 市场元数据、CI 校验与发布流水线

- 完善 npm / 市场元数据（`repository` / `homepage` / `bugs` / 中英文 `locales`），图标改为 512px PNG（`assets/icon.png`）。
- 新增 GitHub Actions `verify.yml`（推送/PR 自动全检）与 `release.yml`（打 `v*` 标签自动校验、打市场 zip 并发布 GitHub Release）。

## 0.41.3 — 文档与一致性

- README 数字对齐实际：**47 个工具**（原 46）、**17 项行为设置**（原 16）、**7 个资源目录**（原 6）。
- 补上两个"声明了但模板没用"的变量：`{{telegram.account}}`、`{{telegram.contacts}}`（9 个变量全部生效）。
- `CHANGELOG` 补齐 0.27.0 之后的所有版本。

## 0.41.2 — 装卸贴纸包不再审批

- 删除配置项 `guard.stickerSetWrite` 与面板对应行；`telegram_install_sticker_set` 直接执行。
- 「敏感操作的确认」剩 4 项：删除消息 / 增删联系人 / 拉黑 / 白名单私聊发文件。

## 0.41.1 — 清掉假配置 + 面板减负

- **查出的假配置**：`guard.stickerSetWrite`（面板能配但代码没读，已接上后又按需求删除）、
  `approvalTtlMinutes`（写死 5 分钟，现跟随配置）、`ignoreBots` / `timezone`（无人读，删除）。
- 新增 `tests/unit/config-wired.test.ts`：`telegramDefaults()` 里每个叶子键都必须在源码里被引用。
- 面板灰字精简：白名单卡片去掉两段长解释；内置凭据提示压成一行。

## 0.41.0 — 删除双库开关

- GramJS（npm `telegram`）已归档并在 npm 标注 deprecated，官方指向 teleproto。
- 删除 `MT_LIB` 切换分支：`lib.ts` 只 import teleproto，错误提示改为"点一键安装依赖"。
- `docs/LIB-COMPAT.md` / `README` 同步。

## 0.40.0 — 可选审计日志（S-11）

- 新配置 `auditLog`（面板「隐私」页，默认关）：把工具调用写成 `data/telegram/audit.jsonl`。
- 只读工具跳过；写入前脱敏（api_hash、session 串、手机号）并截断 240 字；单文件超 5 MB 轮转一份。
- `withAudit()` 包在 `createTools()` 外层，47 个工具自动覆盖。

## 0.39.0 — 一条命令全检（P-02）

- `npm run verify` = typecheck → 全部单测 → describe → build:webui → 产物新鲜度校验。
- 新增 `npm run pack:check`（只校验不产包）、`.github/workflows/verify.yml`（Windows + Linux × Node 20）。

## 0.38.x — 安全文档（Q-03）

- 新增 `SECURITY.md`：登录态、监听边界、发送分级、审批语义、模型可见内容、本地数据一览、已知限制、加固建议。
- README 新增「安全默认值」表（12 项开箱行为）。
- `SECURITY.md` 随包发布（`files` 与打包清单都包含）。

## 0.37.x — 隐私开关落地 + 双开锁加固

- **假开关修复**：「在线状态」「自动标为已读」「发送正在输入」之前只存配置没人读。
  现在：`presence=onlineWhileRunning` 每 60 秒上报在线、退出时只离线本连接；`autoMarkRead` 真的标已读；
  `typingIndicator` 发文字前先上报 typing。
- **R-02**：`InstanceLock` 改为 `flag:'wx'` 原子创建 + 30 秒心跳 + 90 秒陈旧回收；释放只删自己的锁。
- 新增 `tests/unit/settings-wired.test.ts`：面板字段必须在代码里被引用（防假开关）。
- 内置 api_id 在面板上给出灰字提示（S-06）：公共凭据可能被限流，附 my.telegram.org 申请指引。

## 0.36.x — "让 bot 真正看见消息"

- **补上三类没订阅的事件**：编辑（`UpdateEditMessage`）、删除/撤回（`UpdateDeleteMessages`）、
  以及此前的反应（`UpdateMessageReactions`）——之前这些发生了 bot 完全不知道。
- 消息渲染补全：媒体带时长/大小/分辨率/贴纸表情/音频标题；投票·联系人·位置有可读文本；
  转发来源 `(转发自 X)`、`(已编辑)`、消息上已有的 `[反应 👍3]`。
- 引用消息带上被引用正文（`(回复 #327 「…」)`，120 字截断 + 缓存），不再是"只看到编号"。

## 0.35.x — 表情反应能唤醒模型

- 订阅 `UpdateMessageReactions` / `UpdateBotMessageReaction`，只对"自己发过的消息 + 白名单会话"生效。
- 新增 `src/mtproto/reactions.ts`（纯解析，20 项单测）。

## 0.34.0 — 依赖瘦身与自带 pnpm

- **一键安装依赖优先用 Coo 自带的 pnpm**（`ELECTRON_RUN_AS_NODE`），用户不必再自己装 Node；
  回退顺序：自带 pnpm → 系统 pnpm → 系统 npm → 明确提示。
- 删除已归档的 `telegram`(GramJS) 依赖；依赖自检只查真正在用的库。
- 安装带 `NODE_ENV=production`、`--no-audit --no-fund`。

## 0.33.x — 打包/权限/目录三道闸

- **P-01** 产物新鲜度校验：构建时写 `dist/webui.meta.json`（源码指纹），打包前比对，
  改了面板忘重建 → 直接中止打包（不再产出"看着正常其实是旧代码"的死包）。
- **S-09** Windows `icacls` 加固 `session.txt`：关继承，只留本人 / SYSTEM / Administrators（用 SID）。
- **S-07** 资源目录防手滑：拒绝盘符根、系统目录、用户主目录本身；文件过多只提醒不拦。

## 0.32.x — 群聊触发条件（S-04）

- 群里默认只在 **被 @ 或回复它** 时唤醒模型；其余消息照常入库但不叫模型（省 token）。
- 四种模式：`@ 或回复`（默认）/ `只认 @` / `只认白名单那个人` / `每条都理`。
- 触发记录自己发过的消息 id（每群最近 200 条），"刚发完就被回复"也认得出。

## 0.31.0 — 状态写盘攒批（R-01）

- `state.json` 从"每条消息同步重写"改为 **1 秒攒批 + 异步原子写**（实测 200 次写入 2417 ms → 1 次）。
- 游标自动裁剪：30 天无动静丢弃、上限 2000；`stop()` 时 `close()` 落盘，正常退出不丢。

## 0.30.x — 审批改成人话

- 不再要求 `!ok CODE`：主人回「可以 / 不行 / 随便你」都算数（词表覆盖常见近义说法）。
- **删掉系统模板通知**：审批消息由模型自己用话说，代码只负责记账与识别回复。
- 审批只认"私聊 + 审批人本人"；群里的"行"不算数。

## 0.29.x — 唱歌目录与"允许 ≠ 必须做"

- 新增第 7 个资源目录「唱歌目录」（`resources.song`），按目录归类：唱歌目录里的音频算 `song`。
- **唱歌不算外发文件**：翻唱/清唱/语音在任何会话都直接放行，不再走文件审批。
- 提示词新增「允许 ≠ 必须做」：配置只是不拦，做不做由 bot 按自己意愿判断。

## 0.28.x — 按会话类型分权

- 私聊真人：文字/表情/GIF/语音随便发；文件按配置（允许 / 先问我 / 不允许）。
- **群、频道、TG 机器人账号：一律不能发文件**，也不能做危险操作（删除、转发、拉黑、改联系人）。
- 白名单之外：不能主动发消息、不能转发过去（对应两项配置已删除）。
- 新增「允许 ≠ 必须做」，并把三档措辞从"直接执行"改为"允许（不询问）"。

## 0.27.5 — 致命错误分类（S-10）

- 分清四类：会话失效 / 账号封禁 → **立即停机**；双开 → 停机并提示；
  `PEER_FLOOD` → 暂停主动联系陌生人 24 小时（白名单不受影响）。
- 连接状态新增 `banned`；发送入口统一加 `assertCanReach()` 闸门。

## 0.27.0–0.27.4 — 主人身份与通知

- 口令归 Coo 自己判断，扩展不实现验证；`telegram_confirm_owner` 之类的"模型自报授权"方案已放弃。
- 保留 `telegram_notify_owner`（目标写死、每小时 10 条、同内容 10 分钟去重）；没配主人 ID 时降级为 `[skipped]`，不阻塞主流程。

## 0.26.3 — 安全热修（建议所有部署升级）

### 🔴 S-01 修复：`send_media` / `send_album` / 本地表情可外发任意本机文件

**问题**：`telegram_send_media`、`telegram_send_album` 接受任意绝对路径，也会把相对路径拼到
工作区、部署目录、数据目录下尝试，且**没有任何"必须在授权目录内"的校验**。
`session.txt`（等于账号完全控制权）与 `.env` 就在数据目录里；白名单会话里任何人发一条提示注入，
模型就可能把这些文件发到任意聊天。

**修复**：

1. 新增 `resolveForSend()`（`src/resources.ts`）：发送路径必须落在
   **资源目录 / 工作区 / 下载缓存**内，并且：
   - 文件名黑名单：`session.txt`、`state.json`、`instance.lock`、`resources.json`、`sticker-tags.json`、
     `.env*`、`id_rsa`、`.npmrc`、`.netrc` 等
   - 扩展名黑名单：`.pem` `.key` `.pfx` `.p12` `.kdbx` `.ppk` `.keystore`
   - 目录级封禁：`data/telegram/` 下除 `media/` 外一律禁止
   - 用 `realpathSync.native` 解析后比较，符号链接指到敏感文件同样被拒；Windows 下统一小写比较
2. `materializeSource`（`send_media` / `send_album` / blob 句柄）与本地表情发送全部走这套校验。
3. 错误信息不再回显"找过的路径"和任何绝对路径（工具结果会进模型上下文，可能被转述到聊天里）。

### ⚠️ 破坏性变更

**从任意路径直接发文件不再允许**（例如桌面上的图片）。把那个文件夹加进
「媒体目录」的某个槽位即可继续发送；主人身份判定完成后（0.27.0）会对主人放开。

### 升级后建议

- 如果曾把不可信的群或陌生人加入白名单，建议在 Telegram「设置 → 设备」里终止这条会话并重新登录。
- 升级前想先缓解：把所有群从白名单移除，只保留可信私聊。

---

## 0.26.2

- README 按实际能力重写（46 工具 / 6 面板 / 配置表 / 数据位置 / 三档限制）。
- 产品名统一为 **Coopanion**（设备名 `Coopanion Telegram World`）。

## 0.26.1

- 修正 `scripts/probe.mts` 里残留的旧产品名。

## 0.26.0

- 市场发布准备：`files` 白名单、`LICENSE`、`assets/screenshot-login.png`、
  `cortico.tags`、`scripts/pack.mjs`（打包产物自检）、`tests/market.ts`。

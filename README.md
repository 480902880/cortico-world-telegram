# cortico-world-telegram

Coopanion（Cortico）的 Telegram 个人账号扩展。用你自己的账号收发消息，和手机、电脑上的 Telegram 同时在线。
直连 MTProto，没有 Gateway，没有第二个进程，也不是 Bot API。

```
Telegram 云端
   ↕ MTProto（teleproto，进程内长连接）
本扩展（World API v6）——47 个工具 / 6 个面板 / 9 个模板变量
   ↕ pushEvent / tools()
Coopanion Core：人格 / 记忆 / 模型（原样复用，不改一行）
```

---

## 现在能做什么

一共 47 个工具，完整签名在 `describe.json` 里（也能用 `npm run describe` 重新生成）。

### 会话与人

| 工具 | 说明 |
|---|---|
| `telegram_list_chats` | 最近会话（名称 / @用户名 / id / 类型 / 未读） |
| `telegram_search_chats` | 按名字、@用户名、t.me 链接搜会话与联系人，返回候选 |
| `telegram_get_chat_info` | 会话资料：简介 / 成员数 / 是否论坛群 |
| `telegram_get_forum_topics` | 论坛话题列表（话题 id 就是发消息时的 `topic`） |
| `telegram_get_participants` | 群成员：分页 / 只看管理员 / 按名字搜 |
| `telegram_get_contacts` | 账号联系人 |
| `telegram_get_user_info` | 用户资料（含共同群数；受隐私限制的字段不出现） |
| `telegram_get_common_chats` | 和某人的共同群 |
| `telegram_add_contact` / `telegram_delete_contact` | 增删联系人（删除 ≠ 拉黑） |
| `telegram_block_user` / `telegram_unblock_user` / `telegram_get_blocked` | 拉黑 / 解除 / 名单 |
| `telegram_mute_chat` | 静音会话（0=取消、-1=永久、N=分钟） |
| `telegram_notify_owner` | 向配置好的主人私聊发送异常/试探告警（限频去重） |
| `telegram_status` | 账号、连接状态、白名单规模 |

### 消息

| 工具 | 说明 |
|---|---|
| `telegram_send_message` | 发文字，支持 `reply_to` / `topic`、>4096 字自动分段、`[名字](tg://user?id=ID)` 原生 `@提及` |
| `telegram_read_messages` | 读最近消息（含时间、发信人、媒体，可按话题，上限 100 条） |
| `telegram_search_messages` | 会话内按关键词搜 |
| `telegram_get_message` | 按 id 取单条 |
| `telegram_edit_message` / `telegram_delete_message` | 编辑（支持原生 `@提及`） / 删除 |
| `telegram_forward_messages` | 转发（来源与目标会话都必须在监听白名单内） |
| `telegram_send_reaction` / `telegram_get_reactions` | 加反应 / 查谁加了什么 |
| `telegram_mark_read` | 标记已读（账号级，会消掉手机/电脑版红点） |

### 媒体

| 工具 | 说明 |
|---|---|
| `telegram_download_media` | 下载图片 / 视频 / 语音 / 文件；图片及（模型支持时的）音频直接附给模型 |
| `telegram_send_media` | 发本地文件（语音条 / 歌 / 图 / 视频 / 文件统一用它）；`as_voice` 自动用 ffmpeg 转 ogg/opus，支持 `reply_to` / `topic` |
| `telegram_send_album` | 2–10 张图一次发（相册），支持 `reply_to` / `topic` |
| `telegram_find_local_media` | 在配置的资源目录里找最近生成的文件 |
| `telegram_register_local_media` | 登记别的 World 产出（必须落在授权目录内） |
| `telegram_cleanup_media` | 清下载缓存（按小时 / 全清） |

### 表情包与 GIF

| 工具 | 说明 |
|---|---|
| `telegram_search_stickers` / `telegram_get_sticker_set` | 搜包（文字或单个 emoji）/ 看包内清单 |
| `telegram_send_sticker` | 发表情：来自 Telegram 包（序号或 emoji）**或**本地文件，支持 `reply_to` / `topic` |
| `telegram_list_stickers` | 列出两个来源：本地目录 / 已装包 |
| `telegram_tag_local_stickers` | 给本地表情打语义标签（看图 → 写关键词和适用场景） |
| `telegram_install_sticker_set` / `telegram_get_installed_stickers` | 装卸包 / 已装列表 |
| `telegram_fave_sticker` / `telegram_get_favorite_stickers` | 收藏 / 收藏列表 |
| `telegram_search_gifs` / `telegram_send_gif` | 走 @gif 内联机器人，**中文能搜**，支持 `reply_to` / `topic` |

### 日常整理

`telegram_pin_message`（置顶，私聊对双方可见）· `telegram_archive_chat`（归档）·
`telegram_save_message`（转存 Saved Messages）· `telegram_get_folders`（聊天文件夹列表）

### 自动做的事（不需要工具）

- **自动跟随系统代理**：Clash / v2rayN 等打开「系统代理」即可登录与长期收发，**无需开启虚拟网卡 / TUN**；同时支持 `ALL_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY` 环境变量，中途开关代理重连时自动感知
- **反代 API / 弱模型防错回控制台（1+2+3 软引导 + 4 代码级硬兜底）**：
  - 提示词顶部明确「渠道隔离铁律」：收到 `[TG ...]` 必须调用 `telegram_send_*` 回复，不在控制台复述正文；
  - 入站唤醒事件末尾默认就地附带「路由锚点」（`inboundRouteHint`，可热关），直接点出 `telegram_send_message(to="...")` 与不回控制台的提醒；
  - **代码级硬兜底自动补发（`autoRescueReply`，默认开、可热关）**：通过 Cortico `outputTap()` + `onEventsSettled()` + `onTurnEnded()` 实时观测——若本轮严格只由单个 TG 私聊/群聊唤醒，模型却忘调任何发送/结束工具直接吐出普通回复正文，扩展会自动把这段正文补发回原 TG 会话（绝不劫持 `console_send`、绝不跨会话混发、绝不转发思考块或中断半句）；
  - 内置「精简工具模式」（`compactTools`，可在行为页一键开启并重启 World）：将暴露给模型的工具从 47 个收敛为 10 个核心日常工具，显著缓解反代/中转站因工具过多退化成控制台纯文本的问题
- **按能力感知的自然表达提醒（贴纸 / 语音条）**：`{{telegram.stickers}}` 直接展示已装 Telegram 贴纸包与已打标本地表情；仅在具备贴纸素材或语音发送能力时，以非强制、服从人设、与桌宠/情绪/TTS 扩展无冲突的方式轻度提醒模型在合适气氛下偶尔配合贴纸或语音条（绝不每句刷屏）
- **模型自适应直听语音/音频（无需硬开关）**：实时探测当前活跃模型是否支持音频输入——支持音频的模型（如 Gemini）收到未超限语音/音频会自动附带直听；不支持音频的模型自动跳过下载并实时更新 `{{telegram.media}}` 提示，中途切换模型立刻生效
- **收到图片自动附给模型看**；视频 / 动态 GIF / 动态贴纸 / 文件附**缩略图**（不下载整段）
- **原生 `@提及` 与超长消息自动分段**：`[显示名](tg://user?id=ID)` 自动转为可点击的 Telegram 原生提及实体；超过 4096 字自动按段落/句末切分发送（不劈开 emoji、不丢话题归属）
- **群聊静默归档 + 人名补全 + 重启不失忆**：白名单群未触发唤醒的消息静默入库（`deliver: false`，保留上下文不花 token）；自动缓存联系人/群成员昵称；自身消息 ID 持久化进 `state.json`，重启后回复旧消息或点表情依然能准确唤醒
- **动态输入状态**：开启「回复前显示正在输入」后，发送前自动按内容类型上报「正在输入 / 正在录音 / 正在发图 / 发视频 / 发文件 / 挑贴纸」
- **消息合并窗口**：同一会话连发时按窗口合并成一条事件
- **发送限流**：每会话 1 秒 / 全局 20 条每分钟（并发自动排队）
- **FloodWait**：≤60 秒等一次重试，>60 秒如实报错
- **断线补课**：重连后按 `lastSeenId` 补 24 小时内、≤200 条；运行中每 10 分钟兜底
- **媒体缓存清理**：超过保留时长的下载文件自动删（同时清理空子目录）

做不成的事会直接报错，不会假装成功：工具返回 `[failed] …`，端口层抛 `UnsupportedError`。

---

## 安装

### 市场安装（推荐）

从扩展市场装好后，打开 **Telegram → 登录**：顶部「依赖自检」会告诉你就绪或给一个
**「一键安装依赖」** 按钮（跑 `npm install` + `npm run build:webui`，日志就在卡片里滚）。
装完重启 Coopanion 进程即可登录。

### 手动安装（源码）

把目录放到 `<Coopanion>/data/extensions/node_modules/cortico-world-telegram`，
或在 `<Coopanion>/data/extensions/package.json` 里写 `"cortico-world-telegram": "link:<你的路径>"`。

```bash
npm install
npm run build:webui   # 生成 dist/webui.js（缺它面板打不开）
npm run describe      # 生成 describe.json
```

改完代码必须**重启 Coopanion 进程**（ESM 缓存，不支持热换）。

---

## 登录

1. 打开 Coopanion → **Telegram → 登录**
2. 填手机号（带国家码，如 `+8613800138000`）→ 发送验证码
3. 填 Telegram 收到的验证码；开了两步验证再填密码
4. 状态灯转绿即成功，`session.txt` 落盘（0600），下次启动自动恢复
5. 切到 **会话** 页签点「监听」把会话加进白名单 —— **不加就永远不会唤醒它**

### api_id / api_hash

凭据必须**成对**提供，按优先级取一组：`config.json` 显式配置（`apiId` + `apiHash`）→ 部署 `.env` 的 `TG_API_ID` / `TG_API_HASH`（**面板保存写这里**）→ **内置默认**。

- **登录前和登录后都可以配置**：在 **Telegram → 登录** 页的「凭据（api_id / api_hash）」卡片填入从 [my.telegram.org](https://my.telegram.org) 申请的 `api_id` 与 32 位十六进制 `api_hash` → 点 **保存** → 点 **重启 World** 即可生效（无需先用内置凭据登录，也无需手工改配置）。
- 面板保存会直接写入部署 `.env`（不会把明文 `api_hash` 写进 `config.json`），并自动清理旧配置里残留的半对字段，完整重启 Coopanion 后依然生效。
- 不填时会使用内置默认（Telegram Desktop 的公开凭据），**无需注册即可登录**，代价是设备列表显示为 "Telegram Desktop"，且可能被 `API_ID_PUBLISHED_FLOOD` 限流；稳妥做法是换成自己的应用凭据。

设备名固定为 `Coopanion Telegram World`，与 `api_id` 无关。

---

## 与手机版 / 电脑版共存

- **独立授权**：每次登录 = 一条独立 authKey，只占 1 个设备槽位；从不读写 `tdata`
- **不注销别人**：代码里没有 `auth.resetAuthorizations` / `account.resetAuthorization`（单测断言过）
- **不打扰状态**：`presence=silent`（不调 `account.updateStatus`）、不自动已读、不发 typing
  —— 这三样在 Telegram 都是账号级的
- **双开保护**：`instance.lock`，同时跑两个 Coopanion 会被拒绝（否则 Telegram 作废 key）

---

## 面板（6 个）

| 页签 | 干什么 |
|---|---|
| **登录** | 依赖自检 / 一键装依赖、手机号登录、凭据（api_id/hash）、登出、重启 |
| **会话** | 会话列表 + 白名单开关；**双击任一会话看最近历史**（默认 100 条，可调 10–900） |
| **媒体目录** | 7 个资源目录（语音/唱歌/图片/视频/文件/表情包/下载）+ 下载缓存占用与清理 |
| **表情包** | 本地表情数量与打标签进度、已装包、装/卸 |
| **行为** | 20 项开关：主人 ID、反代/模型兼容（路由提示、代码级硬兜底自动补发、精简工具模式）、监听范围、媒体、隐私、合并窗口、4 个敏感操作的确认策略 |
| **状态** | 连接 / 登录 / 账号 / 凭据来源 / 库版本 / 会话文件 / 监听数 / 当前运行模式 |

另有 **配置**（5 项基础快捷开关）、**Telegram 环境提示词**、**数据清理** 三个框架页。

---

## 配置

### 配置页

| 键 | 默认 | 说明 |
|---|---|---|
| `worlds.telegram.watchPrivate` | `true` | 监听私聊（热生效） |
| `worlds.telegram.watchGroup` | `false` | 监听群组（在「会话」页点监听某群时会自动打开，仍需加白名单；热生效） |
| `worlds.telegram.watchChannel` | `false` | 监听频道（默认关，避免刷屏；热生效） |
| `worlds.telegram.mergeWindowMs` | `3000` | 消息合并窗口 ms；0 = 逐条投递（热生效） |
| `worlds.telegram.mediaKeepHours` | `72` | 媒体缓存保留小时；0 = 不自动清理（热生效） |

### 行为页（20 项）

- **主人**：主人 Telegram ID（用于接收告警通知与敏感操作审批确认）
- **反代 / 模型兼容**：入站消息附带回发路由提示（热生效，默认开）、漏调工具自动补发回 TG（代码级硬兜底，热生效，默认开）、精简工具模式（仅暴露 10 个核心工具，默认关，改完重启 World 生效）
- **监听范围**：你在手机版/电脑版上发的消息（忽略 / 只记录 / 照常处理；仅作用于白名单会话）、群里什么时候理人（`@ 或回复` / `只认 @` / `只认白名单那个人` / `每条都理`）、断线补课
- **媒体**：图片自动附给模型、视频/文件缩略图、附件体积上限（**MB**，同时约束直看图片与模型自适应直听音频）
- **隐私**：在线状态（保持沉默 / 显示在线）、自动标已读、发送动态输入状态（正在输入 / 录音 / 发图等）、审计日志（`audit.jsonl`，默认关）
- **合并窗口**、**会话页默认历史条数**
- **4 个确认策略**：删除消息、增删联系人、拉黑、白名单私聊发文件
  —— 每个可选 `允许（不询问）` / `先问我`（主人私聊自然语言回复「可以 / 不行 / 随便你」或 `!ok`）/ `不允许`

其余高级键（`rateLimit`、`ffmpegPath`、`resources`、`approvalTtlMinutes`、`transport`）见 `src/config.ts` 的默认值。

---

## 数据位置

```
<Coopanion>/data/home/companion/data/telegram/
├─ session.txt        StringSession（0600，等于账号控制权，别外传）
├─ state.json         每个会话的 lastSeenId 与最近自身消息 id（补课与跨重启识别用）
├─ instance.lock      双开保护
├─ resources.json     本地资源登记索引
├─ sticker-tags.json  本地表情的语义标签
├─ audit.jsonl        可选审计日志（默认关闭，开启后写入、已脱敏）
└─ media/             下载与转码产物（按保留时长自动清理）
```

`.env` 里只放 `TG_API_ID` / `TG_API_HASH`；session 不进 `.env`。

---

## 安全默认值

完整说明见 [SECURITY.md](SECURITY.md)，这里只列"开箱即是什么"：

| 项 | 默认 | 意思 |
|---|---|---|
| 监听范围 | **空** | 谁都不听（包括你自己在名单外会话的发言），直到把会话加进白名单 |
| 群里什么时候理人 | **@ 或回复** | 其他消息只入库，不唤醒模型（省 token） |
| 反代回发路由提示 | **开** | 唤醒模型的 TG 事件末尾就地提示用 `telegram_send_message` 回复，减少弱模型/反代错回控制台 |
| 漏调工具自动补发回 TG | **开** | 纯单个 TG 会话唤醒且未调任何发送/结束工具时自动补发漏掉的正文；混入控制台/多会话或显式 `console_send` 绝不触发 |
| 在线状态 | **保持沉默** | 从不调 `account.updateStatus`，不影响你手机/桌面 |
| 自动标为已读 | **关** | 不会消掉你别的设备上的未读红点 |
| 白名单私聊发文件 | **允许** | 群 / 频道 / TG 机器人账号仍然一律不能发文件 |
| 发到白名单以外 | **不允许** | 名单外的人收不到、也不发过去 |
| 发送路径 | **白名单目录** | 只能发资源目录/工作区/媒体缓存；私钥与 `session.txt` 这类文件永远发不出去 |
| 资源目录 | **拒绝宽目录** | 盘符根、系统目录、用户主目录本身都存不进去 |
| `session.txt` | **0600 + Windows ACL** | Windows 上额外用 `icacls` 关掉权限继承 |
| 双开 | **原子的锁** | 同一份 session 被两处用会让 Telegram 作废授权，所以启动就拦 |
| 致命错误 | **立即停机** | 会话失效 / 账号被封 / 双开 → 不重连，等你自己处理 |
| `PEER_FLOOD` | **24 小时只放行白名单** | 被判骚扰后不再碰陌生人 |

---

## Star 趋势

[![Star History Chart](https://api.star-history.com/svg?repos=480902880/cortico-world-telegram&type=Date)](https://star-history.com/#480902880/cortico-world-telegram&Date)

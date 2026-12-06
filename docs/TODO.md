# 状态与剩余（2026-12-06 · v0.46.0）

口径：**已实现（离线测过）** / **已实现 + 真机验证** / **未开始**

规模：**47 工具（支持 10 工具精简模式）· 6 面板 · 7 资源目录 · 9 模板变量 · 44 组单测 + 契约 + 市场自检 + 生命周期**

---

## 1. 已完成（全部离线通过）

**会话与人**：list_chats · search_chats（@用户名/t.me/名字/重名候选）· get_chat_info ·
get_forum_topics（适配新 layer `messages.GetForumTopics`）· get_participants（分页/管理员/按名搜）·
get_contacts · get_user_info（含共同群）· get_common_chats · add_contact · delete_contact ·
block_user（记录 reason）· unblock_user · get_blocked · mute_chat · notify_owner · status

**消息**：send_message（引用/话题/原生 `@提及` 实体/>4096 自动分段/动态输入状态）· read_messages（含时间戳，可按话题，工具上限 100 / 面板上限 900）· search_messages ·
get_message · edit_message（支持原生 `@提及`）· delete_message · forward_messages（源与目标均须在白名单，支持超级群/频道）·
send_reaction · get_reactions · mark_read

**媒体**：download_media（12 字节头嗅探，图片与音频模型直附）· send_media（语音条自动转 ogg，唱歌目录独立放行，支持 `reply_to`/`topic` 与录音/传图/发视频/发文件动态状态）·
send_album（2–10 张，支持 `reply_to`/`topic`）· find_local_media · register_local_media · cleanup_media（顺手清掉空子目录）

**表情包 / GIF**：search_stickers · get_sticker_set · send_sticker（Telegram 包 / 本地文件两种来源，支持 `reply_to`/`topic`）·
list_stickers（标明本地形态）· tag_local_stickers（语义标签）· install_sticker_set ·
get_installed_stickers · fave_sticker · get_favorite_stickers · search_gifs · send_gif（@gif，中文可搜，支持 `reply_to`/`topic`）

**日常**：pin_message · archive_chat · save_message（进 Saved Messages）· get_folders

**网络与自动化**：**自动跟随系统代理 / 环境变量**（HTTP/HTTPS/SOCKS4/SOCKS5/MTProxy 动态切换，无需虚拟网卡 TUN）·
**反代/弱模型防错回控制台（1+2+3+4 方案）**（入站唤醒就地路由锚点 `inboundRouteHint` + 渠道铁律提示词 + 10 核心工具精简模式 `compactTools` + 代码级 `outputTap` 漏调工具自动补发 `autoRescueReply`）·
**模型自适应直听语音/音频**（零硬开关，实时按 `modelFacts.accepts` 附带或跳过并同步 `{{telegram.media}}`）·
收到图片自动附给模型 · 视频/动态 GIF/动态贴纸/文件仅在存在 ≤2 MB 有效缩略图时附预览帧 ·
白名单群未触发消息静默归档（`deliver: false`）· 发送者与反应人名缓存 · `ownIds` 跨重启持久化（`state.json`）· 私聊/基础群/超级群撤回反查 ·
消息合并窗口（按 `(chatId, topicId)` 分桶，受 maxAgeMs 约束）· 发送限流（串行排队，1s/会话、20/分钟）· FloodWait 分级重试 · 断线重连钩子与补课 · 媒体缓存定时清理 ·
可选审计日志（`audit.jsonl`，默认关）

**界面**：登录（含依赖自检与一键安装、登出/失效原地重登、密码框 `api_hash`）· 会话（双击看最近 100 条，可调 10–900）·
媒体目录（7 目录 + 防宽目录与数据目录校验 + 缓存卡片）· 表情包（数量 + 标签进度 + 装卸）· 行为（20 项开关）· 状态

---

## 2. 未在真机验证（代码完成，缺实测）

| # | 项 | 风险 |
|---|---|---|
| V1 | 群成员 / 论坛话题 / 发到话题 | 需群权限，可能被 Telegram 限制 |
| V2 | 编辑 / 删除 / 转发 / 反应 / 标记已读 | 权限或账号类型可能导致失败 |
| V3 | 本地表情发送（png/webp/tgs/webm→表情、gif→动图、jpg→图片） | **最可能被 Telegram 挑格式** |
| V4 | 置顶 / 归档 / 静音 / 拉黑 | 账号级副作用，语法对但未跑 |
| V5 | GIF 搜索（@gif 内联机器人） | 依赖内联机器人可用性 |
| V6 | 联系人 / 用户资料 / 共同群 | 隐私限制下可能空结果 |
| V7 | 合并窗口 / 限流 / 补课 / 纯系统代理（关 TUN）长跑 | 需要真实连发、真实限流、真实断网 |

**已真机验证**：登录、session 恢复、文字收发、面板基本流程、Windows 系统代理探测。

---

## 3. 未开始

| # | 项 | 说明 |
|---|---|---|
| N1 | 投票（建/读/参与） | 冷门 |
| N2 | 位置与联系人名片 | 冷门 |
| N3 | 聊天文件夹**管理** | 只读列表已有 |
| N4 | 图片压缩 / 尺寸检查 | 发大图前可加 |
| N5 | 语音转写（ASR） | **不做进本扩展**；原生支持音频输入的多模态模型（如 Gemini）已于 v0.45.0 自动直听语音条，纯文本模型如需转写后续可由独立 ASR 插件接入 |
| N6 | 草稿门（`replyMode: review`） | 配置项在，逻辑未实现；选它等同直发 |
| N7 | 24h+ 长跑压测 | 观察重连 / 重复事件 / 内存 |
| N8 | 管理员删他人消息的权限路径 | 现在靠 Telegram 报错 |

---

## 4. 建议顺序

1. **V1–V7 真机过一遍**（尤其是纯系统代理无 TUN 模式下的登录与收发、论坛话题与超级群）
2. N7 长跑观察（挂一晚上看日志有没有重复事件 / 内存涨）
3. N1–N4 按需补
4. N5 ASR 单独插件

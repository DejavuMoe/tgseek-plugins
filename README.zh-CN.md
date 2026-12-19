# tgseek 官方插件商店

[English](README.md)

在 tgseek 管理后台打开「扩展 → 插件市场」，即可浏览和安装官方插件与任务模板。

- **许可证**：[MIT](LICENSE)，Copyright (c) 2026 DejavuMoe。
- **默认分支**：`master`。目录中的 URL 基于 `https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/`。

## 目录结构

- `plugins/<id>/plugin.json` — 插件清单。`schemaVersion: 2` 表示 v0.4.0 的 TypeScript ESM 插件；`schemaVersion: 1` 为旧版声明式清单（过渡期仍会被索引）。
- `plugins/<id>/src/index.ts` — v2 插件源码（清单中的 `entry`）。只能导入 `@tgseek/sdk`、`cordis`、`zod` 及自身文件；原生 `.node` 扩展会被拒绝。
- `skills/<id>/SKILL.md` — `SKILL.md` 技能包（`kind: "skill"`、`schemaVersion: 2`），带 SHA-256 索引进 `marketplace.json`，可在 tgseek `v0.4.2+` 的插件市场一键安装。目前目录里没有技能包（见[已停止维护的项目](#已停止维护的项目)）。
- `retired.json` — 已停止维护的项目。构建时会把这份列表写进 `marketplace.json` 的 `retired` 字段。
- `deprecated.json` — 仍可使用、但已有后继插件的项目。构建时会在 `marketplace.json` 中给它们标上 `deprecated: true` 和 `replacedBy`（见[已弃用的项目](#已弃用的项目)）。
- `dist/<id>/<sha256>.mjs` — 由 v2 插件构建、按内容哈希命名的 ESM 产物。需提交，请勿手动编辑。
- `marketplace.json` — 自动生成的目录（索引 `schemaVersion: 2`）。每项记录清单的 SHA-256；v2 项另含 `bundleUrl` / `bundleSha256`。
- `scripts/schema.ts` — v2 `plugin.json` 契约；`scripts/build-plugins.ts` — 构建与索引流水线。
- `lib/` — 共享工具（加密、WebSocket、Markdown 方言转换），由插件源码导入并打包进各插件，不会单独加载。
- `test/` — `bun test` 测试：清单与产物、Webhook 签名、消息归一化、发送、管理与入群验证（覆盖全部频道）。`test/sdk-mock.ts` 代替 `@tgseek/sdk`、`cordis` 与 `zod`。

## 官方插件

| 插件 | 类型 | 功能 |
| --- | --- | --- |
| `channel-telegram` | 频道 | `2.9.0` 需要 tgseek ≥ 0.6.26。通过 SDK `2.8.0`，机器人可发送音频标题和表演者，在聊天和话题中显示正在输入、录音或上传的状态，并为音频、视频、动图和文件上传 JPEG 或 PNG 缩略图。[Telegram 建议使用 JPEG](https://core.telegram.org/bots/api#sendaudio)，也可能忽略上传的缩略图。从 `2.7.0` 起报告群里的服务消息（入群、退群、置顶、改名或换头像、视频聊天、话题），标出关联频道的自动转发和以关联频道身份发的消息（`getChat` 的 `linked_chat_id`，每个群十分钟最多查一次），并能封禁以会话身份发言的频道（`banChatSenderChat`），供 tgseek 的群规则按群删除服务消息和以其他频道身份发的消息、取消置顶关联频道的帖子。长轮询或 Webhook（`X-Telegram-Bot-Api-Secret-Token`）；私聊中 `sendMessageDraft` 流式输出（250 ms 节流，不支持时退回“正在输入”；可用 `draftStopButton` 开启停止按钮，即 `can_stop`/`keep_on_stop`；从 `2.2.0` 起会把“已停止”告诉核心，tgseek `v0.6.3+` 随即停止生成，并把已写出的部分作为回复）；群隐私模式未关闭时上报配置提示（`2.2.0` 起，tgseek `v0.6.3+` 显示）；`2.6.0` 起实例字段 `unpinChannelPosts` 会把关联频道同步到讨论群、被 Telegram 自动置顶的帖子取消置顶（不调用模型，不需要定时任务；机器人需要置顶消息的权限）；内联按钮；入群申请与验证；用户头像与简介拉取（`getUserProfile`）；完整群管；富媒体发送（图片、语音、音频、视频、动图、文件、贴纸）、表情回应与投票；接收表情回应（`message_reaction`，见[表情回应作为反馈](#表情回应作为反馈)）；入站图片以及语音/音频/视频/文件/贴纸附件（仅在内存中按需下载，上限 20 MiB）；论坛话题；从 `2.3.0` 起设置机器人的命令菜单（`setMyCommands`，由 tgseek `v0.6.4+` 填入核心与插件的命令）；原生工具 `tg_send_location`、`tg_send_dice`、`tg_delete_messages`、`tg_ban_sender_chat`、`tg_set_chat_info`、`tg_set_chat_permissions`、`tg_manage_invite_link`、`tg_manage_admin`、`tg_manage_topic`、`tg_send_checklist`；从 `2.4.0` 起还有 `tg_sticker`（查看一个贴纸包，按序号或表情发送其中一张；别人发来的贴纸会带上所属贴纸包的名字）。 |
| `channel-discord` | 频道 | `2.2.3` 需要核心 ≥ 0.6.26。音视频说明会显示标题，音频还会显示表演者。输入、录音和上传都显示为「正在输入」。Gateway（心跳、恢复、Intents）及 Ed25519 验签的 Interactions 端点；编辑预览消息实现流式；按钮；`GUILD_MEMBER_ADD` 入群验证；禁言（Timeout 或隔离角色）、封禁、踢出、锁频道；附件；接收表情回应（`MESSAGE_REACTION_ADD` / `_REMOVE`）；子区与论坛。 |
| `channel-feishu` | 频道 | `2.2.3` 需要核心 ≥ 0.6.26。回复的音视频消息会显示标题、作者和封面。MP4 可附带 JPEG 或 PNG 封面。此通道不发送活动状态。长连接（protobuf 帧）或事件 Webhook（Verification Token、Encrypt Key、签名）；CardKit 流式卡片，不可用时退回编辑卡片；卡片按钮；`im.chat.member.user.added_v1` 入群验证；群管；图片；接收机器人自己消息上的表情回应（`im.message.reaction.created_v1` / `deleted_v1`）；话题。 |
| `channel-slack` | 频道 | `2.2.4` 需要核心 ≥ 0.6.26。核心提供标题时，Slack 用它作为文件显示标题，音频还会在曲名前显示表演者。在 Slack AI 助手线程中，机器人拥有可选的 `assistant:write` 权限范围时，输入、录音和上传状态通过 `assistant.threads.setStatus` 显示。Socket Mode 或 Events/Interactivity 请求地址（HMAC-SHA256，五分钟时间窗）；`chat.update` 流式；Block Kit 按钮；`member_joined_channel` 入群验证；群管；私有文件；接收表情回应（`reaction_added` / `reaction_removed`）；`thread_ts` 线程。 |
| `channel-onebot` | 频道 | OneBot v11（QQ：NapCat、Lagrange、LLOneBot、go-cqhttp）：正向 WebSocket、反向 WebSocket（校验 Token）或 HTTP POST（HMAC-SHA1 `X-Signature`）；按钮以数字回复代替；入群验证；`set_group_ban`/`set_group_whole_ban`/`set_group_kick`/`delete_msg`；CQ 码与消息段图片；引用上下文。 |
| `channel-wecom` | 频道 | 企业微信（WeCom）：智能机器人长连接（`wss://openws.work.weixin.qq.com`，`aibot_respond_msg` 流式回复、模板卡片按钮、`aibot_send_msg` 主动推送、AES-256-CBC 图片解密）或自建应用加密 XML 回调 + REST API（`qyapi.weixin.qq.com`）。 |
| `channel-weixin` | 频道 | 个人微信（微信 ClawBot，基于腾讯官方 iLink Bot API `ilinkai.weixin.qq.com`）：管理后台内联二维码扫码绑定、HTTP 长轮询（`getupdates`）、`context_token` 回复、输入状态提示与 AES-128-ECB 加密图片。2.1.1 版在投递前保存游标，重启时避免重复投递，但可能跳过该批尚未处理的消息。 |
| `edge-tts` | 语音合成 | 需要核心 ≥ 0.6.23。`edge` 提供方通过宿主 WebSocket 将文本发往 `speech.platform.bing.com`，返回 MP3 音频，无需 API 密钥。可设置默认音色 `defaultVoice`（默认 `zh-CN-XiaoxiaoNeural`）、语速 `rate`（−50 到 +100%）和音高 `pitch`（−50 到 +50 Hz）。请求指定语速时优先使用请求值。 |
| `feed-watch` | 任务 | RSS / Atom 订阅的新条目，以及公开 GitHub 仓库的新版本发布（见[订阅监视](#订阅监视feed-watch)）。 |
| `github-watch` | 任务 | GitHub 安全告警，可选 AI 研判。 |
| `http-json-watch` | 任务 | 监视任意 HTTP API 的 JSON 字段。 |
| `kb-sync` | 知识库 | 需要核心 ≥ 0.6.4。把网页、GitHub 文档目录和 Notion 页面同步进知识库，并按计划刷新（见[知识同步](#知识同步kb-sync)）。 |
| `webhook-ingress` | 工具 | 需要核心 ≥ 0.5.3。接收外部监控（Uptime Kuma、Changedetection、Grafana、脚本）发来的带鉴权 Webhook，用来唤醒长期目标或推送通知（`webhook_create`、`webhook_list`、`webhook_recent`、`webhook_delete`）。 |

平台限制如实处理，不做掩饰：

- **WebSocket 传输与网页代理。** 在 tgseek `v0.4.2+` 上，Discord Gateway、Slack Socket Mode、飞书长连接、企业微信智能机器人长连接与 OneBot 正向 WebSocket 均通过 `ctx.ws.connect()` 遵循 `ProxyRouter` 策略（`proxy`、`inherit`、`direct`）。在没有 `ctx.ws` 的旧版 `v0.4.0`–`v0.4.1` 核心上，它们会退回直连并在 `proxy` 模式下拒绝启动（失败即关闭）。
- **企业微信（WeCom）** 机器人没有群管或编辑/撤回消息接口。`aibot` 长连接模式支持流式输出与模板卡片按钮；`app` 自建应用模式为加密 XML 回调 + REST Markdown 回复，不支持流式与按钮。
- **QQ（OneBot）** 不能编辑消息、没有按钮：回复分段发送、不做流式；选项以 `1. …` 列出，用户回复数字即可（也可私聊机器人回复）。被禁言的 QQ 成员无法作答，所以入群验证默认使用“软禁言”（撤回其其他消息）；`verifyMuteMode: hard` 则调用 `set_group_ban`。QQ 没有限时封禁：封禁即踢出、拒绝再次申请，并在期限内再次入群时自动踢出。
- **Slack 与飞书** 不允许机器人禁言成员：禁言期间隐藏（Slack）或撤回（飞书）该成员的消息。封禁为踢出加名单，名单内成员再次入群会被移出。Discord 封禁没有期限。

## 表情回应作为反馈

从 `2.1.0` 版起（需要 tgseek `v0.6.2+`），`channel-telegram`、`channel-discord`、`channel-slack` 和 `channel-feishu` 会把消息上的表情回应交给 tgseek。tgseek 只把它们当作反馈：在机器人的某条回复上点 👍 或 👎，而且点的人是这条回复所针对的人或者主人，就算作学习用的反馈。其他表情回应一律忽略，也不会保存。

各平台需要做的事：

| 插件 | 平台侧要做什么 |
| --- | --- |
| `channel-telegram` | 群聊：把机器人设为管理员（Telegram 只把群里的表情回应发给身为管理员的机器人）。私聊：无需操作。插件在长轮询和 Webhook 模式下都会自己向 Telegram 订阅 `message_reaction` 更新。匿名管理员的回应、自定义表情和付费回应不会转交。 |
| `channel-discord` | 无需操作。两个表情回应 Intent（`GUILD_MESSAGE_REACTIONS`、`DIRECT_MESSAGE_REACTIONS`）不是特权 Intent，机器人连接时会自动申请，所以 Developer Portal 里没有要打开的开关，也不用重新邀请机器人。机器人能看到的频道里的表情回应都会收到。 |
| `channel-slack` | 给 Bot Token 加上权限范围 `reactions:read`，在 **Event Subscriptions** 里订阅机器人事件 `reaction_added` 和 `reaction_removed`（Socket Mode 同样需要），然后把应用重新安装到工作区。肤色会被去掉（`+1::skin-tone-2` 按 `+1` 处理）。 |
| `channel-feishu` | 订阅事件 `im.message.reaction.created_v1`（后台显示为“消息被reaction”）和 `im.message.reaction.deleted_v1`（“消息被取消reaction”），开通权限 `im:message.reactions:read`（查看消息表情回复）或 `im:message:readonly`（获取单聊、群组消息）中的任意一项，然后创建并发布新的应用版本。飞书的表情回应事件只给出消息、不给出所在会话，所以插件会在内存里记住自己最近发出的 5 000 条消息各自所在的会话：其他消息上的回应，以及实例上次启动之前发出的回复上的回应，都不会转交。 |

## @ 之后的命令

`channel-telegram` `2.6.0`、`channel-discord` `2.1.4`、`channel-slack` `2.1.2`、`channel-feishu` `2.1.2` 和 `channel-onebot` `2.0.2` 会告诉 tgseek：消息开头 @ 机器人之后的内容是什么（`textAfterMention`，`@tgseek/sdk` `2.2.1`）。读取这个字段的 tgseek 核心（`v0.6.6` 之后的版本）会把 `@机器人 /stop` 以及紧跟在 @ 之后的其他斜杠命令当作命令来回答；旧版核心会忽略这个字段。每个插件都依据平台自己的标记来确定 @ 的位置（Telegram 的实体、Discord 和 Slack 的提及标记、飞书的提及记录、OneBot 的 `at` 段），不会拿机器人的名字去比对文本。`channel-wecom` 不需要改动：它本来就会去掉群消息开头的 @。

## 订阅监视（feed-watch）

`feed-watch`（`1.0.3`）在**自动化**里提供两个任务模板，每种来源一个。不另设时间时每天 09:00 运行；第一次运行只记录基线并说明这一点，之后只报告新内容，没有新内容时不发消息。

| 模板 | 设置 | 报告内容 |
| --- | --- | --- |
| `feed-watch-rss`（RSS / Atom） | `url`（订阅地址）、`title`（可选的报告标题）、`maxItems`（每次报告列出的条目数，1–50，默认 15） | RSS 2.0 或 Atom 订阅的新条目及链接。非 `http(s)` 链接只显示为文字。返回的内容不是订阅时，本次运行失败，原基线保持不变。 |
| `feed-watch-releases`（GitHub 版本发布） | `repo`（`owner/name`）、`includePrereleases`（默认关闭）、`title`（可选） | 公开仓库新发布的版本（从不包括草稿），附标签、日期和发布说明的前三行。不带令牌读取 `api.github.com`。 |

不需要任何凭据。插件的网络权限是 `*`，因为每个任务的订阅地址由你自己选择。

## 知识同步（kb-sync）

`kb-sync`（`1.0.0`，需要 tgseek `v0.6.4+`）在知识库的**同步来源**页签中增加三种来源。每个来源写入哪个文件夹、多久运行一次都由你决定；tgseek 负责转换、索引和引用文档，并且只有在某次运行完整读取了整个来源、而文档已不在其中时才会删除它。只要有任何部分失败（某页读不到、达到上限、触发限流），之前的文档都会保留。

| 来源 | 设置 | 凭据（保管库类型） | 限制 |
| --- | --- | --- | --- |
| **网页**（`web`） | `pages`（页面地址）、`sitemap`（一个 `sitemap.xml`；站点地图索引只往下跟一层）、`pathPrefix`（只取该路径下的站点地图条目，例如 `/docs/`）、`maxPages`（默认 100，最多 500） | — | 只读取你填写的地址所在的主机：指向其他主机的站点地图条目和跳转都会跳过。只收 `content-type` 为 HTML 的页面（服务器没有给出类型时才检查内容开头）。请求时带上 `If-None-Match` / `If-Modified-Since`，未变化的页面返回 304，不会重新下载。超过 2 MiB 的页面会跳过（知识库里已有的副本保留），不算失败。不读取 gzip 压缩的站点地图（`.xml.gz`）。返回 404 或 410 的页面视为已删除。 |
| **GitHub 仓库**（`github`） | `repo`（`owner/name`）、`ref`（分支、标签或提交；留空为默认分支）、`path`（文件夹，默认 `docs`；留空为整个仓库）、`extensions`（默认 `.md`、`.mdx`、`.txt`）、`maxFiles`（默认 200，最多 500）、`tokenSecret`（可选） | `github_token`（可选；对该仓库内容有只读权限的细粒度令牌） | 只用 GET 读取 REST API：先读 git 树，再只下载自上次运行以来内容有变化的文件，因此仓库没有变化时一次运行只需一两个请求（不带令牌每小时可用 60 个）。跳过超过 1 MiB 的文件（知识库里已有的副本保留）、二进制文件、符号链接和子模块。 |
| **Notion 页面**（`notion`） | `tokenSecret`、`pages`（根页面的 ID 或链接，最多 20 个）、`maxDepth`（子页面层数，0–5，默认 2）、`maxPages`（默认 100，最多 500） | `notion_token`（必填；只开启 **Read content** 能力的内部集成，并在 Notion 中连接到每个根页面） | 转换段落、标题、列表、待办、折叠块、引用、标注、代码、分隔线、公式、表格和链接；图片和文件不导入（它们的地址会过期）。Notion 只通过 POST 请求提供数据库行和工作区搜索，而插件不能发送 POST：子数据库只列出名称、不导入，每个根页面都必须手动列出。请求速度限制为每秒三个；自上次运行后未编辑的页面不会重新读取。 |

在**系统与安全 → 凭据保管库**中以上表的类型保存令牌，允许使用方 `plugin:kb-sync`，再在来源中填写凭据的**名称**。插件只是把它附加到请求上，自己从不读取明文；令牌不会出现在文档、请求地址或日志中。

## 已弃用的项目

目前没有已弃用但仍可安装的项目。

弃用一个项目的做法：在 `deprecated.json` 里加上 `{ "id", "replacedBy" }`，然后重新构建。构建会检查二者都在目录中，且替代项本身没有被弃用或停止维护。

## 已停止维护的项目

下面这些项目不再维护，已从目录中移除。已经安装的副本可以继续使用；tgseek `v0.6.1+` 会在**扩展**页面把它标记为已停止维护，并建议卸载。更早的版本只是不再在市场里列出它。

| 项目 | 类型 | 替代方式 |
| --- | --- | --- |
| `chat-notes` | 插件 | 核心自带的记忆和知识库（`memory_save`、`kb_write`）。 |
| `rss-watch` | 插件 | 已合并到 `feed-watch` 的模板 `feed-watch-rss` |
| `release-watch` | 插件 | 已合并到 `feed-watch` 的模板 `feed-watch-releases` |
| `web-toolkit` | 插件 | 无：模型自己就能处理 JSON 路径和时区，其余可以用沙箱。 |
| `code-review`、`daily-briefing`、`log-triage`、`tech-translator` | 技能 | 在**智能体与权限 → 技能**里自己编写，或者让机器人根据自己的工作提出技能。 |

**迁移到 `feed-watch`。** 任务及其状态属于创建它的插件，无法迁移：重新创建的任务会先发一条新的基线报告（多一条消息），之后照常只报告新内容。

1. 从插件市场安装 `feed-watch`，保留已安装的旧插件。
2. 对每个 `rss-watch` 或 `release-watch` 任务，用 `feed-watch` 中对应的模板以相同的设置、时间和目标会话新建任务。
3. 删除旧任务，然后卸载 `rss-watch` 和 `release-watch`。

停用一个项目的做法：删除它的目录，在 `retired.json` 里加上 `{ "id", "kind", "reason" }`（`reason` 为 `discontinued`、带 `replacedBy` 的 `merged`，或 `builtin`），然后重新构建。

## 通道实例与凭据配置

通道实例配置里**不直接存放明文 Token**。所有密钥都保存在 **系统与安全 → 凭据保险箱** 中，实例表单只引用凭据**名称**。通道插件读取凭据时，核心会同时校验两项：

1. **授权使用方**：凭据必须授权给 `channel:<实例编号>`（在「通道 → 新建实例」表单中选择凭据或点「新建凭据…」时，保存会自动完成授权）。
2. **凭据类型（`kind`）**：必须与该通道插件清单 `permissions.secrets` 声明的类型完全一致（见下表；新建实例时点「新建凭据…」会自动预填对应类型）。

| 插件 | 默认接入模式 | 凭据字段 | 对应的保险箱 `kind` | 配置要点 |
| --- | --- | --- | --- | --- |
| `channel-telegram` | `polling` 长轮询（无需公网地址） | `tokenSecret`（必填）<br>`webhookSecret`（可选，Webhook 模式） | `telegram_bot_token`<br>`telegram_webhook_secret` | 从 `@BotFather` 获取 Bot Token；使用 `webhook` 模式时需填 `publicUrl`（管理后台的 `https://` 公网域名）。 |
| `channel-discord` | `gateway`（无需公网地址） | `tokenSecret`（必填） | `discord_bot_token` | 在 Discord Developer Portal 开启 **Message Content Intent**（如需入群验证，再开启 **Server Members Intent**）。 |
| `channel-feishu` | `websocket` 长连接（无需公网地址） | `appSecretSecret`（必填）<br>`verificationTokenSecret`（Webhook）<br>`encryptKeySecret`（Webhook） | `feishu_app_secret`<br>`feishu_verification_token`<br>`feishu_encrypt_key` | 另需填写 `appId` 与 `domain`（`feishu` 或 `lark`）。Webhook 模式至少配置 Verification Token 或 Encrypt Key 之一。 |
| `channel-slack` | `socket` Socket Mode（无需公网地址） | `botTokenSecret`（`xoxb-`，必填）<br>`appTokenSecret`（`xapp-`，Socket Mode）<br>`signingSecret`（Events API 模式） | `slack_bot_token`<br>`slack_app_token`<br>`slack_signing_secret` | Socket Mode 需要同时配置 `botTokenSecret` 与 `appTokenSecret`；`events` 模式需要 `botTokenSecret` 与 `signingSecret`。 |
| `channel-onebot` | `reverse` 反向 WebSocket（`/ws/channel/<id>`） | `accessTokenSecret`（`reverse` 必填；`forward`/`http` 可选）<br>`signatureSecret`（`http` 必填） | `onebot_access_token`<br>`onebot_secret` | `reverse` 模式下，在 NapCat / Lagrange / LLOneBot 中把反向 WS 地址指向 `ws(s)://<域名>/ws/channel/<实例编号>` 并填好 Access Token。 |
| `channel-wecom` | `aibot` 智能机器人长连接（无需公网地址） | `botSecretSecret`（`aibot` 必填）<br>`corpSecretSecret`、`callbackTokenSecret`、`encodingAesKeySecret`（`app` 必填） | `wecom_bot_secret`<br>`wecom_corp_secret`、`wecom_callback_token`、`wecom_encoding_aes_key` | 默认 `aibot` 模式在企业微信后台开启「智能机器人 → API 模式 → 使用长连接」，填写 `botId` 和 `botSecretSecret` 即可。`app` 自建应用模式需填 `corpId`、`agentId` 并将接收消息 URL 设为 `https://<域名>/webhooks/channel/<实例编号>`。 |
| `channel-weixin` | HTTP 长轮询（`ilinkai.weixin.qq.com`，无需公网地址） | `tokenSecret`（可选——留空即可直接在后台扫码绑定） | `weixin_bot_token` | 新建实例时 `tokenSecret` 留空并启动，在「通道」卡片中用手机微信扫描内联二维码确认即可绑定 ClawBot。 |

保存并启动实例后，在 **通道 → 所有者身份** 中点击「生成配对码」，用对应平台账号私聊机器人发送 `/pair XXXX-XXXX`，即可绑定为该实例的所有者。

## v2 `plugin.json`

```json
{
  "schemaVersion": 2,
  "id": "my-plugin",
  "kind": "plugin",
  "version": "1.0.0",
  "minCoreVersion": "0.4.0",
  "risk": "safe",
  "category": "utility",
  "name": "My Plugin",
  "description": "What it does.",
  "author": "you",
  "entry": "src/index.ts",
  "permissions": { "channel": [], "tools": [], "storage": [], "network": [], "secrets": [], "automation": [] },
  "configSchema": { "type": "object", "properties": {} }
}
```

`kind` 可选 `plugin`、`template`、`skill`；`risk` 可选 `safe`、`standard`、`elevated`；`category` 可选 `channel`、`security`、`monitoring`、`productivity`、`utility`、`general`。`permissions` 的六个域必须全部提供（无权限用 `[]`）；`configSchema` 为可选的 JSON Schema。

权限条目遵循 SDK 2.7。`storage` 可用 `plugin`、`chat`、`chat-history`、`memory`；`automation` 可用 `interval`、`webhook`、`notify`、`observe:message`、`event:member`、`event:reaction`、`llm`、`provider:search`、`provider:kb-import`、`provider:tts`、`provider:stt`、`provider:image`（后三项需要核心 ≥ 0.6.21）、`skills`、`learning-signal`、`playbook:<id>` 和 `command:<name>`（小写字母、数字和 `_`，最多 32 个字符，且不能是核心自带的命令，如 `help`、`pair`）。`risk` 低于权限所需等级时构建会拒绝：用到凭据、通道或 `observe:message` 须为 `elevated`；网络访问、Webhook、通知、事件、模型调用、提供方、技能、学习信号、命令、聊天记录与记忆至少为 `standard`。

## 构建命令

```bash
bun run scripts/build-plugins.ts           # 将 v2 插件构建到 dist/ 并重写 marketplace.json
bun run scripts/build-plugins.ts --check   # 校验产物与 marketplace.json 是否为最新
bun run scripts/build-index.ts [--check]   # 上述命令的别名
```

产物使用 `bun build --target=bun --format=esm --external @tgseek/sdk --external cordis --external zod` 构建，以 SHA-256 命名，同一插件的旧产物会被清理。CI 运行 `--check` 与测试。请将源码、`dist/`、`retired.json`、`deprecated.json` 与 `marketplace.json` 一起提交并推送，随后更新 tgseek 的子模块指针。

## 开发

```bash
mise install                    # 按 mise.toml 安装 bun、pnpm、node
pnpm install --frozen-lockfile  # 仅开发依赖（类型、TypeScript、测试用 zod）
pnpm run build                  # bun run scripts/build-plugins.ts
pnpm run check                  # 产物与 marketplace.json 为最新
pnpm test                       # bun test（使用 test/sdk-mock.ts）
pnpm run typecheck              # 对照真实 SDK 做 tsc 检查：需作为 tgseek 子模块检出（../src/sdk）
```

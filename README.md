# tgseek Official Marketplace

[简体中文](README.zh-CN.md)

Open **Extensions → Marketplace** in the tgseek Web Admin Console to browse and install official plugins and task templates.

- **License**: [MIT](LICENSE), Copyright (c) 2026 DejavuMoe.
- **Default branch**: `master`. Catalog URLs resolve against `https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/`.

## Layout

- `plugins/<id>/plugin.json` — plugin manifest. `schemaVersion: 2` marks a v0.4.0 TypeScript ESM plugin; `schemaVersion: 1` is a legacy declarative manifest (still indexed during the transition).
- `plugins/<id>/src/index.ts` — v2 plugin source (the manifest `entry`). Import only `@tgseek/sdk`, `cordis`, `zod` and your own files; native `.node` addons are rejected.
- `skills/<id>/SKILL.md` — `SKILL.md` skill packs (`kind: "skill"`, `schemaVersion: 2`), indexed with SHA-256 into `marketplace.json` for one-click install on tgseek `v0.4.2+`. The catalog holds none at the moment (see [Retired items](#retired-items)).
- `retired.json` — items that are no longer maintained. The build copies the list into `marketplace.json` as `retired`.
- `deprecated.json` — items that still work but have a successor. The build marks them `deprecated: true` with `replacedBy` in `marketplace.json` (see [Deprecated items](#deprecated-items)).
- `dist/<id>/<sha256>.mjs` — content-addressed ESM bundles built from v2 plugins. Committed; never edit by hand.
- `marketplace.json` — generated catalog (index `schemaVersion: 2`). Each item carries the SHA-256 of its manifest, and v2 items also `bundleUrl` / `bundleSha256`.
- `scripts/schema.ts` — the v2 `plugin.json` contract; `scripts/build-plugins.ts` — build and index pipeline.
- `lib/` — shared helpers (crypto, WebSocket, Markdown dialects) imported by plugin sources and bundled into each plugin; never loaded on its own.
- `test/` — `bun test` suites: manifests and bundles, webhook signatures, normalization, outbound, moderation and verification of every channel. `test/sdk-mock.ts` stands in for `@tgseek/sdk`, `cordis` and `zod`.

## Official plugins

| Plugin | Kind | What it does |
| --- | --- | --- |
| `channel-telegram` | channel | `2.9.0` requires tgseek ≥ 0.6.26. With SDK `2.8.0`, the bot sends audio titles and performers, shows typing, recording and upload activity in chats and topics, and uploads JPEG or PNG thumbnails for audio, video, animations and documents. [Telegram recommends JPEG](https://core.telegram.org/bots/api#sendaudio) and may ignore a supplied thumbnail. From `2.7.0` it reports group service messages (joined, left, pinned, title or photo changed, video chats, topics), marks a linked channel's automatic forwards and posts sent as the linked channel (`getChat` `linked_chat_id`, asked once per group every ten minutes), and bans a sender chat (`banChatSenderChat`), so tgseek's group rules can remove service messages and posts sent as another channel and unpin the linked channel's posts per group. Long polling or webhook (`X-Telegram-Bot-Api-Secret-Token`); `sendMessageDraft` streaming in private chats (250 ms throttle, falls back to typing; optional stop button via `draftStopButton`, `can_stop`/`keep_on_stop`; from `2.2.0` a press is passed on, and tgseek `v0.6.3+` stops generating and keeps the partial text as the reply); reports group privacy mode as a set-up hint (from `2.2.0`, shown by tgseek `v0.6.3+`); inline buttons; from `2.6.0` the instance field `unpinChannelPosts` unpins a linked channel's posts that Telegram pins in the discussion group by itself (no model call, no scheduled job; the bot needs the right to pin messages); join requests and verification; user profile/avatar lookup (`getUserProfile`); full moderation; rich media upload (photo, voice, audio, video, animation, document, sticker), reactions and polls; inbound reactions (`message_reaction`, see [Reactions as feedback](#reactions-as-feedback)); inbound images plus voice/audio/video/document/sticker attachments loaded lazily in memory (20 MiB cap); forum topics; from `2.3.0` the bot's command menu (`setMyCommands`, filled by tgseek `v0.6.4+` with its own and its plugins' commands); native tools `tg_send_location`, `tg_send_dice`, `tg_delete_messages`, `tg_ban_sender_chat`, `tg_set_chat_info`, `tg_set_chat_permissions`, `tg_manage_invite_link`, `tg_manage_admin`, `tg_manage_topic`, `tg_send_checklist`; from `2.4.0` `tg_sticker` (list a sticker set, send one of its stickers by number or emoji; a sticker someone sends carries its set's name). |
| `channel-discord` | channel | `2.2.3` requires core ≥ 0.6.26. Captions show audio and video titles and audio performers. Typing, recording and uploads all use the typing indicator. Gateway (heartbeat, resume, intents) plus an Interactions endpoint verified with Ed25519; streaming by editing a preview; buttons; `GUILD_MEMBER_ADD` verification; timeouts or a quarantine role, bans, kicks, channel locks; attachments; inbound reactions (`MESSAGE_REACTION_ADD` / `_REMOVE`); threads and forums. |
| `channel-feishu` | channel | `2.2.3` requires core ≥ 0.6.26. Replies show audio and video titles, performers and cover thumbnails. MP4 uploads can include JPEG or PNG covers. The driver does not send activity indicators. Long connection (protobuf frames) or Events webhook (Verification Token, Encrypt Key, signature); CardKit streaming with a card-edit fallback; card buttons; `im.chat.member.user.added_v1` verification; moderation; images; inbound reactions on the bot's own messages (`im.message.reaction.created_v1` / `deleted_v1`); topics. |
| `channel-slack` | channel | `2.2.4` requires core ≥ 0.6.26. Uploads use the title supplied by the core as the file display title. Audio titles include the performer when available. In Slack AI assistant threads, typing, recording and upload status uses `assistant.threads.setStatus` when the bot has the optional `assistant:write` scope. Socket Mode or Events/Interactivity request URLs (HMAC-SHA256, five-minute window); streaming via `chat.update`; Block Kit buttons; `member_joined_channel` verification; moderation; private files; inbound reactions (`reaction_added` / `reaction_removed`); `thread_ts` threads. |
| `channel-onebot` | channel | OneBot v11 (QQ via NapCat, Lagrange, LLOneBot, go-cqhttp): forward WebSocket, reverse WebSocket (token checked) or HTTP POST (HMAC-SHA1 `X-Signature`); numbered replies for buttons; join verification; `set_group_ban`/`set_group_whole_ban`/`set_group_kick`/`delete_msg`; CQ and segment images; reply context. |
| `channel-wecom` | channel | WeCom (企业微信): AI Bot WebSocket long connection (`wss://openws.work.weixin.qq.com`, streaming `aibot_respond_msg`, template card buttons, proactive `aibot_send_msg`, AES-256-CBC image decryption) or Self-built App encrypted XML webhook + REST API (`qyapi.weixin.qq.com`). |
| `channel-weixin` | channel | Personal WeChat (微信 ClawBot) via Tencent official iLink Bot API (`ilinkai.weixin.qq.com`): inline QR code binding in the Web Admin Console, HTTP long polling (`getupdates`), `context_token` replies, typing indicator and AES-128-ECB encrypted images. Version 2.1.1 saves the cursor before delivery. A restart avoids replay but can skip the rest of a batch. |
| `edge-tts` | speech synthesis | Requires core ≥ 0.6.23. The `edge` provider sends text to `speech.platform.bing.com` over the host WebSocket and returns MP3 audio. No API key needed. Set `defaultVoice` (default `zh-CN-XiaoxiaoNeural`), `rate` (−50 to +100%) and `pitch` (−50 to +50 Hz). A requested speed overrides `rate`. |
| `feed-watch` | playbook | New entries of an RSS or Atom feed, and new releases of a public GitHub repository (see [Feed Watch](#feed-watch)). |
| `github-watch` | playbook | GitHub security alerts with optional AI triage. |
| `http-json-watch` | playbook | Watches a JSON value of any HTTP API. |
| `kb-sync` | knowledge base | Requires core ≥ 0.6.4. Keeps web pages, a GitHub documentation folder and Notion pages in the knowledge base, refreshed on a schedule (see [Knowledge Sync](#knowledge-sync)). |
| `webhook-ingress` | tools | Requires core ≥ 0.5.3. Authenticated inbound webhooks from external monitors (Uptime Kuma, Changedetection, Grafana, scripts) that wake persistent goals or post a notification (`webhook_create`, `webhook_list`, `webhook_recent`, `webhook_delete`). |

Platform limits are handled honestly rather than hidden:

- **WebSocket transports and the web proxy.** On tgseek `v0.4.2+`, all five WebSocket channel transports (Discord Gateway, Slack Socket Mode, Feishu long connection, WeCom AI Bot long connection and OneBot forward WebSocket) use `ctx.ws.connect()` and follow the instance's `ProxyRouter` policy (`proxy`, `inherit`, `direct`) just like HTTP. On older `v0.4.0`–`v0.4.1` cores without `ctx.ws`, they fall back to direct sockets and refuse `proxyMode: "proxy"` (fail closed).
- **WeCom (企业微信)** bots have no group moderation or message edit/delete APIs. `aibot` mode supports streaming and template card buttons; `app` (Self-built App) mode is webhook + REST Markdown without streaming or buttons.
- **QQ (OneBot)** cannot edit messages or show buttons: replies arrive in segments without streaming, and options are listed as `1. …` for the user to answer with the number (also privately to the bot). A muted QQ member cannot answer, so new members under verification are muted softly by default (their other messages are recalled); `verifyMuteMode: hard` uses `set_group_ban`. QQ has no timed ban: a ban kicks, refuses rejoin requests and re-kicks while it lasts.
- **Slack and Feishu** have no member mute for bots: a mute hides (Slack) or recalls (Feishu) the member's messages until it ends. Bans are kicks plus a list that removes the member again on rejoin. Discord bans have no expiry.

## Reactions as feedback

From version `2.1.0` (tgseek `v0.6.2+`), `channel-telegram`, `channel-discord`, `channel-slack` and `channel-feishu` pass reactions on messages to tgseek. tgseek uses them only as feedback: a 👍 or 👎 on one of the bot's replies, by the person the reply was for or by an owner, counts as feedback for learning. Every other reaction is ignored and not stored.

What each platform needs:

| Plugin | What to do on the platform |
| --- | --- |
| `channel-telegram` | Groups: make the bot an administrator (Telegram sends reactions in groups only to bots that are administrators). Private chats: nothing. The plugin asks Telegram for `message_reaction` updates itself, in polling and in webhook mode. Reactions of anonymous administrators, custom emoji and paid reactions are not passed on. |
| `channel-discord` | Nothing. The two reaction intents (`GUILD_MESSAGE_REACTIONS`, `DIRECT_MESSAGE_REACTIONS`) are not privileged and are requested when the bot connects, so there is no Developer Portal switch to turn on and no need to invite the bot again. The bot gets reactions in the channels it can see. |
| `channel-slack` | Add the bot token scope `reactions:read`, subscribe to the bot events `reaction_added` and `reaction_removed` under **Event Subscriptions** (needed in Socket Mode too), then reinstall the app to the workspace. Skin tones are dropped (`+1::skin-tone-2` arrives as `+1`). |
| `channel-feishu` | Subscribe to the events `im.message.reaction.created_v1` (listed as 消息被reaction) and `im.message.reaction.deleted_v1` (消息被取消reaction), grant one of the permissions `im:message.reactions:read` (查看消息表情回复) or `im:message:readonly` (获取单聊、群组消息), then create and publish a new app version. Feishu's reaction events name the message but not its chat, so the plugin remembers in memory the chat of the last 5 000 messages it sent: reactions on other messages, and on replies sent before the instance last started, are not passed on. |

## A command after a mention

`channel-telegram` `2.6.0`, `channel-discord` `2.1.4`, `channel-slack` `2.1.2`, `channel-feishu` `2.1.2` and `channel-onebot` `2.0.2` tell tgseek what follows a mention of the bot that a message begins with (`textAfterMention`, `@tgseek/sdk` `2.2.1`). A tgseek core that reads it (the release after `v0.6.6`) answers `@Bot /stop`, or any other slash command right after the mention, as the command; an older core ignores the field. Each plugin takes the mention from the platform's own mark (Telegram's entity, Discord's and Slack's mention markup, Feishu's mention record, OneBot's `at` segment), never from the bot's name in the text. `channel-wecom` needs no change: it already removes the mention a group message begins with.

## Feed Watch

`feed-watch` (`1.0.3`) offers two job templates under **Automation**, one per kind of source. Both run daily at 09:00 unless you choose another schedule; the first run records a baseline and says so, later runs report only what is new and stay silent when nothing is.

| Template | Settings | What it reports |
| --- | --- | --- |
| `feed-watch-rss` (RSS / Atom) | `url` (the feed), `title` (optional report title), `maxItems` (entries listed per report, 1–50, default 15) | New entries of an RSS 2.0 or Atom feed, with links. Links other than `http(s)` are shown as plain text. A response that is not a feed fails the run and keeps the old baseline. |
| `feed-watch-releases` (GitHub releases) | `repo` (`owner/name`), `includePrereleases` (default off), `title` (optional) | New published releases of a public repository (drafts never), each with its tag, date and the first three lines of its notes. Reads `api.github.com` without a token. |

No secret is needed. The plugin's network permission is `*` because you choose the feed of each job.

## Knowledge Sync

`kb-sync` (`1.0.0`, tgseek `v0.6.4+`) adds three kinds of source to the **Sync sources** tab of the knowledge base. You choose the folder each source fills and how often it runs; tgseek converts, indexes and cites the documents, and removes a document only when a run read the whole source and the document was no longer there. Any partial failure (a page that could not be read, a cap reached, a rate limit) keeps every earlier document.

| Source | Settings | Secret (vault kind) | Limits |
| --- | --- | --- | --- |
| **Web pages** (`web`) | `pages` (addresses), `sitemap` (a `sitemap.xml`; a sitemap index is followed one level deep), `pathPrefix` (only sitemap entries under this path, such as `/docs/`), `maxPages` (default 100, at most 500) | — | Reads only the hosts of the addresses you entered: sitemap entries and redirects to other hosts are skipped. A page is taken when its `content-type` is HTML (its first bytes are checked only when the server sends no type). Pages are asked for with `If-None-Match` / `If-Modified-Since`, so an unchanged page answers 304 and is not downloaded again. A page larger than 2 MiB is skipped (a copy already in the knowledge base stays) without counting as a failure. Gzipped sitemaps (`.xml.gz`) are not read. A page answered with 404 or 410 is treated as removed. |
| **GitHub repository** (`github`) | `repo` (`owner/name`), `ref` (branch, tag or commit; default branch when empty), `path` (folder, default `docs`; empty for the whole repository), `extensions` (default `.md`, `.mdx`, `.txt`), `maxFiles` (default 200, at most 500), `tokenSecret` (optional) | `github_token` (optional; a fine-grained token with read access to the repository's contents) | Reads the REST API with GET only: the git tree, then only the files whose content changed since the last run, so a run of an unchanged repository costs one or two requests (60 an hour are allowed without a token). Files over 1 MiB (a copy already in the knowledge base stays), binary files, symbolic links and submodules are skipped. |
| **Notion pages** (`notion`) | `tokenSecret`, `pages` (root page ids or links, up to 20), `maxDepth` (levels of child pages, 0–5, default 2), `maxPages` (default 100, at most 500) | `notion_token` (required; an internal integration with only the **Read content** capability, connected to each root page in Notion) | Converts paragraphs, headings, lists, to-dos, toggles, quotes, callouts, code, dividers, equations, tables and links; images and files are left out (their addresses expire). Notion offers database rows and workspace search only through POST requests, which a plugin cannot send: child databases are named, not imported, and every root page must be listed. Requests are paced to three a second; a page not edited since the last run is not read again. |

Store a token in **System & Security → Credential vault** with the kind above, allow the consumer `plugin:kb-sync`, and enter the secret's **name** in the source. The plugin attaches it to its requests without ever reading it; it never appears in a document, a request address or a log line.

## Deprecated items

No installable items are currently deprecated.

To deprecate an item: add `{ "id", "replacedBy" }` to `deprecated.json` and rebuild. The build checks that both are in the catalog and that the replacement is neither deprecated nor retired.

## Retired items

These items are no longer maintained and have left the catalog. A copy that is already installed keeps working; tgseek `v0.6.1+` marks it as retired on the **Extensions** page and suggests uninstalling it. Older versions simply stop listing it in the marketplace.

| Item | Kind | Instead |
| --- | --- | --- |
| `chat-notes` | plugin | The core's memory and knowledge base (`memory_save`, `kb_write`). |
| `rss-watch` | plugin | Merged into `feed-watch`, template `feed-watch-rss` |
| `release-watch` | plugin | Merged into `feed-watch`, template `feed-watch-releases` |
| `web-toolkit` | plugin | Nothing: models handle JSON paths and time zones on their own, and the sandbox covers the rest. |
| `code-review`, `daily-briefing`, `log-triage`, `tech-translator` | skill | Write your own under **Agent & RBAC → Skills**, or let the bot propose skills from its own work. |

**Moving to `feed-watch`.** A plugin's jobs and their state belong to that plugin, so they cannot be carried over: a recreated job starts with a new baseline report (one extra message), after which it reports only new entries again.

1. Install `feed-watch` from the marketplace while the old plugins are still installed.
2. For each `rss-watch` or `release-watch` job, create a job from the matching `feed-watch` template with the same settings, schedule and target chat.
3. Delete the old jobs, then uninstall `rss-watch` and `release-watch`.

To retire an item: delete its directory, add `{ "id", "kind", "reason" }` to `retired.json` (`reason` is `discontinued`, `merged` with `replacedBy`, or `builtin`) and rebuild.

## Channel setup & Vault secrets

Channel instances never store raw tokens in their settings. Each credential lives in the credential vault (**System & Security → Credential vault**) and is referenced by **name** in the instance form. Two conditions must match for a channel plugin to read a secret:

1. **Consumer**: the secret must allow `channel:<instanceId>` (the **Channels → New instance** form grants this automatically when you pick a secret or choose **Create a new secret…**).
2. **Secret kind**: the secret's `kind` must match one of the kinds declared in the plugin's `permissions.secrets` (see the table below).

| Plugin | Default mode | Secret field(s) | Required Vault `kind` | Notes |
| --- | --- | --- | --- | --- |
| `channel-telegram` | `polling` (no public URL needed) | `tokenSecret` (required)<br>`webhookSecret` (optional, webhook mode) | `telegram_bot_token`<br>`telegram_webhook_secret` | Get the Bot Token from `@BotFather`. For `webhook` mode, set `publicUrl` to your console's `https://` origin. |
| `channel-discord` | `gateway` (no public URL needed) | `tokenSecret` (required) | `discord_bot_token` | Enable **Message Content Intent** (and **Server Members Intent** for join verification) in the Discord Developer Portal. |
| `channel-feishu` | `websocket` long connection (no public URL needed) | `appSecretSecret` (required)<br>`verificationTokenSecret` (webhook)<br>`encryptKeySecret` (webhook) | `feishu_app_secret`<br>`feishu_verification_token`<br>`feishu_encrypt_key` | Also fill in `appId` (and `domain`: `feishu` or `lark`). Webhook mode requires at least one of Verification Token or Encrypt Key. |
| `channel-slack` | `socket` Socket Mode (no public URL needed) | `botTokenSecret` (`xoxb-`, required)<br>`appTokenSecret` (`xapp-`, Socket Mode)<br>`signingSecret` (Events API mode) | `slack_bot_token`<br>`slack_app_token`<br>`slack_signing_secret` | Socket Mode needs both `botTokenSecret` and `appTokenSecret`; `events` mode needs `botTokenSecret` and `signingSecret`. |
| `channel-onebot` | `reverse` WebSocket (`/ws/channel/<id>`) | `accessTokenSecret` (`reverse` required; `forward`/`http` optional)<br>`signatureSecret` (`http` required) | `onebot_access_token`<br>`onebot_secret` | In `reverse` mode, point NapCat/Lagrange/LLOneBot to `ws(s)://<host>/ws/channel/<instanceId>` with the access token. |
| `channel-wecom` | `aibot` WebSocket long connection (no public URL needed) | `botSecretSecret` (`aibot` required)<br>`corpSecretSecret`, `callbackTokenSecret`, `encodingAesKeySecret` (`app` required) | `wecom_bot_secret`<br>`wecom_corp_secret`, `wecom_callback_token`, `wecom_encoding_aes_key` | In `aibot` mode (default), enable **API Mode → Long Connection** on your WeCom AI Bot and fill in `botId` + `botSecretSecret`. In `app` mode, fill in `corpId`, `agentId` and point the callback URL to `https://<host>/webhooks/channel/<instanceId>`. |
| `channel-weixin` | HTTP long polling (`ilinkai.weixin.qq.com`, no public URL needed) | `tokenSecret` (optional — leave empty to scan QR code in the console) | `weixin_bot_token` | Create an instance, leave `tokenSecret` empty, start it, and scan the inline QR code shown in **Channels** with mobile WeChat to bind ClawBot. |

After saving and starting the instance, go to **Channels → Owner identities**, generate a pairing code, and send `/pair XXXX-XXXX` to the bot in a private chat to bind yourself as owner of that instance.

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

`kind` is `plugin`, `template` or `skill`; `risk` is `safe`, `standard` or `elevated`; `category` is `channel`, `security`, `monitoring`, `productivity`, `utility` or `general`. All six `permissions` domains are required (use `[]` for none); `configSchema` is an optional JSON Schema.

Permission entries follow SDK 2.7. `storage` takes `plugin`, `chat`, `chat-history` and `memory`; `automation` takes `interval`, `webhook`, `notify`, `observe:message`, `event:member`, `event:reaction`, `llm`, `provider:search`, `provider:kb-import`, `provider:tts`, `provider:stt`, `provider:image` (the last three require core ≥ 0.6.21), `skills`, `learning-signal`, `playbook:<id>` and `command:<name>` (lower-case letters, digits and `_`, at most 32 characters, not one of the core's own commands such as `help` or `pair`). The build refuses a `risk` below what the permissions need: `elevated` for secrets, a channel or `observe:message`; at least `standard` for network access, webhooks, notifications, events, model calls, providers, skills, learning signals, commands, chat history and memory.

## Build commands

```bash
bun run scripts/build-plugins.ts           # bundle v2 plugins into dist/ and rewrite marketplace.json
bun run scripts/build-plugins.ts --check   # verify bundles and marketplace.json are current
bun run scripts/build-index.ts [--check]   # alias of the above
```

Bundles are produced with `bun build --target=bun --format=esm --external @tgseek/sdk --external cordis --external zod`, named by their SHA-256, and stale bundles of the same plugin are removed. CI runs `--check` and the tests. Commit and push sources, `dist/`, `retired.json`, `deprecated.json` and `marketplace.json` together, then update the submodule pointer in tgseek.

## Development

```bash
mise install                    # bun, pnpm, node from mise.toml
pnpm install --frozen-lockfile  # dev dependencies only (types, TypeScript, zod for tests)
pnpm run build                  # bun run scripts/build-plugins.ts
pnpm run check                  # bundles and marketplace.json are current
pnpm test                       # bun test (uses test/sdk-mock.ts)
pnpm run typecheck              # tsc against the real SDK: needs this repo as the tgseek submodule (../src/sdk)
```

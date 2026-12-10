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
- `dist/<id>/<sha256>.mjs` — content-addressed ESM bundles built from v2 plugins. Committed; never edit by hand.
- `marketplace.json` — generated catalog (index `schemaVersion: 2`). Each item carries the SHA-256 of its manifest, and v2 items also `bundleUrl` / `bundleSha256`.
- `scripts/schema.ts` — the v2 `plugin.json` contract; `scripts/build-plugins.ts` — build and index pipeline.
- `lib/` — shared helpers (crypto, WebSocket, Markdown dialects) imported by plugin sources and bundled into each plugin; never loaded on its own.
- `test/` — `bun test` suites: manifests and bundles, webhook signatures, normalization, outbound, moderation and verification of every channel. `test/sdk-mock.ts` stands in for `@tgseek/sdk`, `cordis` and `zod`.

## Official plugins

| Plugin | Kind | What it does |
| --- | --- | --- |
| `channel-telegram` | channel | Requires core ≥ 0.6.2. Long polling or webhook (`X-Telegram-Bot-Api-Secret-Token`); `sendMessageDraft` streaming in private chats (250 ms throttle, falls back to typing; optional stop button via `draftStopButton`, `can_stop`/`keep_on_stop`; from `2.2.0` a press is passed on, and tgseek `v0.6.3+` stops generating and keeps the partial text as the reply); reports group privacy mode as a set-up hint (from `2.2.0`, shown by tgseek `v0.6.3+`); inline buttons; join requests and verification; user profile/avatar lookup (`getUserProfile`); full moderation; rich media upload (photo, voice, audio, video, animation, document, sticker), reactions and polls; inbound reactions (`message_reaction`, see [Reactions as feedback](#reactions-as-feedback)); inbound images plus voice/audio/video/document/sticker attachments loaded lazily in memory (20 MiB cap); forum topics; native tools `tg_send_location`, `tg_send_dice`, `tg_delete_messages`, `tg_ban_sender_chat`, `tg_set_chat_info`, `tg_set_chat_permissions`, `tg_manage_invite_link`, `tg_manage_admin`, `tg_manage_topic`, `tg_send_checklist`. |
| `channel-discord` | channel | Requires core ≥ 0.6.2. Gateway (heartbeat, resume, intents) plus an Interactions endpoint verified with Ed25519; streaming by editing a preview; buttons; `GUILD_MEMBER_ADD` verification; timeouts or a quarantine role, bans, kicks, channel locks; attachments; inbound reactions (`MESSAGE_REACTION_ADD` / `_REMOVE`); threads and forums. |
| `channel-feishu` | channel | Requires core ≥ 0.6.2. Long connection (protobuf frames) or Events webhook (Verification Token, Encrypt Key, signature); CardKit streaming with a card-edit fallback; card buttons; `im.chat.member.user.added_v1` verification; moderation; images; inbound reactions on the bot's own messages (`im.message.reaction.created_v1` / `deleted_v1`); topics. |
| `channel-slack` | channel | Requires core ≥ 0.6.2. Socket Mode or Events/Interactivity request URLs (HMAC-SHA256, five-minute window); streaming via `chat.update`; Block Kit buttons; `member_joined_channel` verification; moderation; private files; inbound reactions (`reaction_added` / `reaction_removed`); `thread_ts` threads. |
| `channel-onebot` | channel | OneBot v11 (QQ via NapCat, Lagrange, LLOneBot, go-cqhttp): forward WebSocket, reverse WebSocket (token checked) or HTTP POST (HMAC-SHA1 `X-Signature`); numbered replies for buttons; join verification; `set_group_ban`/`set_group_whole_ban`/`set_group_kick`/`delete_msg`; CQ and segment images; reply context. |
| `channel-wecom` | channel | WeCom (企业微信): AI Bot WebSocket long connection (`wss://openws.work.weixin.qq.com`, streaming `aibot_respond_msg`, template card buttons, proactive `aibot_send_msg`, AES-256-CBC image decryption) or Self-built App encrypted XML webhook + REST API (`qyapi.weixin.qq.com`). |
| `channel-weixin` | channel | Personal WeChat (微信 ClawBot) via Tencent official iLink Bot API (`ilinkai.weixin.qq.com`): inline QR code binding in the Web Admin Console, HTTP long polling (`getupdates`), `context_token` replies, typing indicator and AES-128-ECB encrypted images. |
| `github-watch` | playbook | GitHub security alerts with optional AI triage. |
| `http-json-watch` | playbook | Watches a JSON value of any HTTP API. |
| `release-watch` | playbook | New releases of a GitHub repository. |
| `rss-watch` | playbook | New entries of an RSS or Atom feed. |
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

## Retired items

These items are no longer maintained and have left the catalog. A copy that is already installed keeps working; tgseek `v0.6.1+` marks it as retired on the **Extensions** page and suggests uninstalling it. Older versions simply stop listing it in the marketplace.

| Item | Kind | Instead |
| --- | --- | --- |
| `chat-notes` | plugin | The core's memory and knowledge base (`memory_save`, `kb_write`). |
| `web-toolkit` | plugin | Nothing: models handle JSON paths and time zones on their own, and the sandbox covers the rest. |
| `code-review`, `daily-briefing`, `log-triage`, `tech-translator` | skill | Write your own under **Agent & RBAC → Skills**, or let the bot propose skills from its own work. |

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

## Build commands

```bash
bun run scripts/build-plugins.ts           # bundle v2 plugins into dist/ and rewrite marketplace.json
bun run scripts/build-plugins.ts --check   # verify bundles and marketplace.json are current
bun run scripts/build-index.ts [--check]   # alias of the above
```

Bundles are produced with `bun build --target=bun --format=esm --external @tgseek/sdk --external cordis --external zod`, named by their SHA-256, and stale bundles of the same plugin are removed. CI runs `--check` and the tests. Commit and push sources, `dist/`, `retired.json` and `marketplace.json` together, then update the submodule pointer in tgseek.

## Development

```bash
mise install                    # bun, pnpm, node from mise.toml
pnpm install --frozen-lockfile  # dev dependencies only (types, TypeScript, zod for tests)
pnpm run build                  # bun run scripts/build-plugins.ts
pnpm run check                  # bundles and marketplace.json are current
pnpm test                       # bun test (uses test/sdk-mock.ts)
pnpm run typecheck              # tsc against the real SDK: needs this repo as the tgseek submodule (../src/sdk)
```

# Telegram channel (long polling)

A free text channel over the Telegram Bot API. The app calls `getUpdates` outbound, so no public webhook, tunnel or open port is needed. Module: `src/telegram/index.js`.

## Setup (user steps)

1. In Telegram, talk to @BotFather, run `/newbot`, copy the token. Creating a bot is free.
2. Find your numeric user id (for example by messaging a user-info bot) and put it in `TELEGRAM_OWNER_IDS`.
3. Set `TELEGRAM_ENABLED=true`, `TELEGRAM_BOT_TOKEN=...`, `TELEGRAM_OWNER_IDS=12345,67890` in `.env`, restart.
4. Open a private chat with your bot and send a message.

Telegram does not bill for bot messages (free tier is about 30 messages per second overall, see the FAQ). No cost is incurred by this channel.

## Documentation verified on 2026-12-18

Read from https://core.telegram.org/bots/api and https://core.telegram.org/bots/faq:

| Item | Verified |
|---|---|
| getUpdates `offset` | Must be highest received `update_id` + 1; calling with a higher offset confirms earlier updates. Unconfirmed updates are kept at most 24 hours. |
| getUpdates `timeout` | Long polling seconds; default 0 is short polling "for testing only". We use 25. |
| getUpdates `allowed_updates` | Filter list; omitted keeps the previous setting. We send `['message']` every call. |
| getUpdates `limit` | 1 to 100 (we use 100). |
| Webhook conflict | getUpdates does not work while a webhook is set; `deleteWebhook` switches back. `drop_pending_updates` is optional; we pass `false` so queued messages are kept. |
| sendMessage `text` | 1 to 4096 characters after entities parsing. We chunk at 4096 and send with no `parse_mode`. |
| Error shape | `{ok:false, error_code, description, parameters?}`; `parameters.retry_after` is the flood-control wait in seconds (defined in ResponseParameters). |
| Rate limits (FAQ) | Single chat: at most about 1 message per second (bursts tolerated, sustained excess gives 429). Group: 20 per minute. Bulk: about 30 per second. The FAQ gives no backoff guidance for 429; we honor `retry_after`. |
| getMe | Tests the token, takes no parameters. The 2026-11-22 changelog (Bot API 10.5) says it now returns `BotFullInfo`; we read only `username` and `is_bot`, which are not affected by the type change as far as the visible text shows. |

Not confirmed from the fetched text (the page is about 640k characters and was read only in part): the exact duration of a `sendChatAction` status (commonly 5 seconds, so we repeat every 4 seconds). Re-check the `sendChatAction` section if this matters.

## Behavior

- Startup: `getMe` verifies the token. `status.verified` is true only after success; only the bot username is kept, never the token. Then `deleteWebhook` (without dropping pending updates) and the polling loop starts.
- Authorization: only `chat.type === 'private'`, `from.is_bot !== true`, `from.id` in `TELEGRAM_OWNER_IDS` and `chat.id === from.id`. Anyone else gets no reply at all and an audit event `{type:'telegram_rejected', reason}` without message content or ids.
- Ignored: edited messages (not requested via `allowed_updates`), non-text, blank text, text over 4000 characters (audit `telegram_ignored`).
- Dedupe by `update_id`. Offset is stored before an update is handled (at-most-once), so a crash never repeats an agent turn that may have had side effects. The cost: an update in flight at a crash is lost, never duplicated.
- Agent call: `agent.run({conversationId: 'telegram:<userId>', text})`. A `typing` chat action repeats every 4 s while it runs.
- Replies: plain text, chunked to 4096 on blank-line, then newline, then space boundaries (hard cut only if none; surrogate pairs kept whole), at most 10 chunks (the last is marked `[truncated]`), about 1.1 s apart.
- Failure policy: HTTP 429 on send waits `retry_after` (capped at 120 s) and repeats, up to 3 attempts, because Telegram did not send. Any network error, timeout or 5xx on send is never retried: audit `telegram_send_uncertain` or `telegram_send_failed`, remaining chunks are dropped. `getUpdates` errors back off 1 s doubling to 60 s; 429 waits `retry_after`; 401/404 marks the token rejected and stops polling; 409 is reported as a conflict.
- Network surface: only `https://api.telegram.org/bot<token>/<method>` via POST with `redirect: 'error'`. The token is redacted from every status, error and audit string.
- `stop()` aborts the in-flight poll and any wait; it waits up to 2 s for a running turn, then returns.

## Lead integration list

Config (`src/config.js`, add to `loadConfig`):

- `TELEGRAM_ENABLED` (bool, default false) -> `telegramEnabled`
- `TELEGRAM_BOT_TOKEN` (string) -> `telegramBotToken` (validate `^\d+:[A-Za-z0-9_-]{20,}$` when enabled)
- `TELEGRAM_OWNER_IDS` (comma separated positive integers) -> `telegramOwnerIds` (array of numbers; required non-empty when enabled)
- Suggested warning when enabled: messages pass through Telegram's servers (not end-to-end encrypted).
- Add the token pattern to any secret-redaction lists and `.env.example` (empty values).

Store (`src/store.js`): add `telegram: { offset: 0 }` to state (tolerate absence in old files), plus

- `getTelegramOffset()` returns the integer (0 if unset)
- `setTelegramOffset(n)` persists it through the normal `mutate`

Also add `'telegram_rejected'`-style types needs no change: the audit allowlist already keeps `type`, `reason`, `status`, `error`, `conversationId`.

Server wiring (`src/server.js`):

```js
import { createTelegram } from './telegram/index.js';
const telegram = createTelegram({ config, store, agent });
await telegram.start();          // after the agent exists; no-op when disabled/unconfigured
// shutdown: await telegram.stop();
// status JSON: telegram: telegram.status()
// reminder worker: await telegram.sendToOwner(text)  // false if disabled or unverified
```

Status shape: `{enabled, configured, verified, running, botUsername, ownerCount, offsetPersistent, lastPollAt, lastError, consecutiveErrors, processed, rejected, warnings[]}`.

The connector registry needs nothing: the channel calls the agent directly.

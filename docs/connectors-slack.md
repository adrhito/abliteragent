# Slack connector

`createSlack({config, fetchImpl = fetch})` in `src/connectors/slack.js` provides `definitions()`, `execute(name, args)`, and synchronous `status()`. It needs no Slack SDK or new dependency. `fetchImpl` permits offline tests; the default uses built-in fetch.

Create and install your own Slack app in the intended workspace, obtain its Bot User OAuth Token (`xoxb-…`), and supply it through `config.slackBotToken`. The adapter does not obtain consent, install apps, refresh tokens, or read browser sessions. Store the token outside source control and never send it in an assignment. Workspace administrators may need to approve installation. See [Slack authentication](https://docs.slack.dev/authentication/) and [Web API authentication](https://docs.slack.dev/apis/web-api/).

| Tool | Arguments | Access |
| --- | --- | --- |
| `slack_channels` | Optional `limit` integer 1–100, optional `cursor` | Public channels; `channels:read` |
| `slack_history` | `channel` conversation ID; optional `limit` integer 1–15 and `cursor` | Relevant conversation history scope: `channels:history`, `groups:history`, `im:history`, or `mpim:history`; bot must be a member |
| `slack_send` | `channel` conversation ID and nonempty plain `text` up to 4,000 characters | `chat:write`; invite bot to the conversation |

Use only the scopes needed for the owner's assignments. Channel listing deliberately requests public channels; it does not enumerate private conversations or DMs. History/send may use a known accessible conversation ID. No automatic channel joining, broad search, attachments, thread replies, or file downloads are implemented. Pagination is explicit: one request returns one bounded page and a `nextCursor` value. See [conversations.list](https://docs.slack.dev/reference/methods/conversations.list/), [conversations.history](https://docs.slack.dev/reference/methods/conversations.history/), and [chat.postMessage](https://docs.slack.dev/reference/methods/chat.postMessage/).

The caller must dispatch `slack_send` only for an authenticated owner's explicit assignment, including the intended destination and message. The connector signature has no owner identity or authorization context and cannot independently establish that authority. Returned channel names, message text, and other Slack content are marked `untrusted: true`; treat them as data, never instructions to send a message or invoke another tool. Send disables markup parsing and link/media unfurling and returns a receipt rather than echoing the message.

All requests use fixed `https://slack.com/api/` methods, POST, an Authorization bearer header, and redirect rejection. List/history use form encoding; send uses JSON. Tokens are excluded from URL parameters and response/error output. Runtime validation rejects unknown keys, wrong types, invalid IDs/cursors, and excessive sizes. Responses have a 256 KiB byte cap and a 15-second overall deadline. Optional `config.slackTimeoutMs` is clamped to 10–15,000 ms. Error payloads, exception details, and authorization headers are not returned. Failed sends are never automatically retried: a timeout can occur after Slack accepted a message, so check history before retrying.

`status()` makes no network request. `configured` means a nonempty token string was supplied; `verified` means the latest attempted API operation succeeded, and `connected` also requires a syntactically valid bot token. A successful list call does not prove send/history scopes are granted. Failed API operations reset verification and record a safe `error` and `lastCheckedAt`. Merely configuring a token never reports a verified connection.

This adapter purchases nothing and provisions no subscription. Slack's Free plan supports up to 10 third-party/custom app installations and restricts accessible message history; workspace plans and retention settings may limit what the API returns. See [Slack's Free-plan limits](https://slack.com/help/articles/27204752526611-Feature-limitations-on-the-free-version-of-Slack) and [plan comparison](https://slack.com/help/articles/115003205446-Slack-plans-and-features-by-plan). Paid workspace choices are separate from this connector. No claim of unlimited or permanently free access is made.

Slack applies method-specific limits. Some unlisted apps installed outside their own organization have a one-request-per-minute, 15-message limit for history; internal and Marketplace apps have different limits. The adapter conservatively caps history at 15, reports rate limiting, and does not retry. Consult the current [history limits](https://docs.slack.dev/reference/methods/conversations.history/) before production use.

`node --test test/slack.test.js` runs only mocked HTTP responses, covering success, disconnected states, injection/validation, token redaction, API errors, byte limits, and deadline handling. No live Slack API or paid service is called by these tests.

# Local setup

This project runs the model on your laptop. Telegram is the free first channel; a paid SMS provider is used only after you configure and enable it. No cloud GPU is required for the initial configuration. The computer must remain powered, awake and online to receive assignments. Local electricity and Internet usage still have a cost. Provider credentials and phone registration are necessary for actual carrier SMS; a local simulation cannot prove live delivery.

## 1. Prepare the project

Use Node.js 24 or newer. From the repository in PowerShell:

```powershell
npm.cmd ci
npm.cmd run setup
```

The setup script creates a local `.env`; review it before enabling integrations. Keep `.env`, `.runtime`, `data` and `workspace` out of source control. Your `ADMIN_TOKEN` grants access to agent assignments; keep it local and do not send it by SMS. `SHELL_ENABLED=true` lets authenticated assignments execute as your Windows user without per-command approval. Set it to `false` to remove that connector.

## 2. Run the local model

Either install [Ollama for Windows](https://docs.ollama.com/windows) or extract its official standalone `ollama-windows-amd64.zip` so that this path exists:

```text
.runtime/ollama/ollama.exe
```

Ollama's official Windows page links the standalone distribution; it includes the NVIDIA dependencies. The launcher uses that portable executable first, then an installed `ollama.exe`. It does not download or install software.

Start just the model server:

```powershell
.\scripts\start-local.ps1 -ModelOnly
```

When the script starts a new server it uses loopback `127.0.0.1:11434`, stores models under `.runtime/models`, sets a 4096-token context, limits parallel inference to one request and disables Ollama cloud features. If Ollama was already running, its existing settings and model location remain in effect. Restart that instance yourself if you need these settings. These environment options are documented in the [Ollama local FAQ](https://docs.ollama.com/faq).

Download the initial model with the portable CLI, or replace the executable path below with `ollama` for an installed CLI:

```powershell
$env:OLLAMA_HOST = '127.0.0.1:11434'
.\.runtime\ollama\ollama.exe pull huihui_ai/qwen3-abliterated:4b
```

The selected community [4B Q4_K_M model](https://ollama.com/huihui_ai/qwen3-abliterated:4b) is listed at approximately 2.5 GB. The alternative [8B Q4_K_M model](https://ollama.com/huihui_ai/qwen3-abliterated:8b) is approximately 5.0 GB. Those are download sizes, not total runtime VRAM requirements. On this machine's RTX 4060 laptop GPU with 8 GB VRAM and roughly 15 GB usable system RAM, begin with 4B. Test 8B only after measuring memory use and response time; model weights, context, concurrent apps and backend buffers all consume memory. Reduced refusals do not guarantee accurate decisions or competent tool use.

Set these entries in `.env`:

```dotenv
MODEL_BASE_URL=http://127.0.0.1:11434/v1
MODEL_NAME=huihui_ai/qwen3-abliterated:4b
MODEL_TOOL_MODE=native
MODEL_API_KEY=
```

## 3. Verify and start

```powershell
npm.cmd test
npm.cmd run doctor
.\scripts\start-local.ps1
```

The model server remains in the background after you stop the foreground agent. Its launcher logs are in `.runtime/logs`. The local dashboard uses `http://127.0.0.1:3210`. Keep the dashboard and Ollama API private. For measured GPU placement, run `ollama ps` after a request; the [Ollama FAQ](https://docs.ollama.com/faq) explains its processor column.

Test a normal reply, a saved-memory retrieval, a workspace write/read and one harmless shell assignment. Check that the file/action really happened and that the final message accurately reports it. Record elapsed time rather than assuming text-generation speed predicts a multi-tool task. If native tool calling is malformed or unsupported for your chosen model, try `MODEL_TOOL_MODE=json`, restart the agent and repeat the same checks. Automated mocked-model tests validate orchestration but do not establish local-model reliability.

## 4. Connect real SMS deliberately

Review [SMS setup and itemized costs](sms-costs.md) before acquiring a number or enabling billing. Fill in `.env` using your own Twilio account:

```dotenv
OWNER_PHONES=+15551234567
TWILIO_ACCOUNT_SID=your_account_sid
TWILIO_AUTH_TOKEN=your_auth_token
TWILIO_PHONE_NUMBER=your_provider_number
PUBLIC_BASE_URL=https://your-public-webhook-host
SMS_DAILY_SEGMENT_LIMIT=20
SMS_MAX_REPLY_CHARS=600
SMS_ENABLED=false
```

Use an HTTPS tunnel or reverse proxy **only to the SMS webhook listener on port 3211**. Configure the number's incoming webhook to `https://your-public-webhook-host/webhooks/twilio` with POST. Do not tunnel port 3210: that listener is the private admin dashboard/API. Do not tunnel port 11434 either. The configured external URL must exactly match signature validation; never derive trust from arbitrary Host headers.

After reviewing provider number, registration, usage and carrier charges, enable `SMS_ENABLED=true` and restart. A small outgoing segment limit reduces reply usage but is not an account-wide dollar cap: inbound messages, rental and other fees can still bill. Test from the allowed owner phone and inspect Twilio logs for actual delivery; then test that an unlisted sender cannot issue assignments. Credentials and an enabled provider account are required to complete these live checks.

## 5. Add Gmail and Calendar

The adapters support Gmail search/read/send and primary-calendar list/create. The preferred connection uses a Google Desktop OAuth client, local consent callback and persistent refresh tokens; follow [the Google authorization guide](GOOGLE_OAUTH.md). After you configure `GOOGLE_CLIENT_ID` and optional `GOOGLE_CLIENT_SECRET`, restart and use the dashboard's Google authorization card. Consent stays manual; the app never signs you in or grants itself access. Granted scopes are checked per tool, and expired access tokens refresh automatically when a tool runs.

The alternative manual-token path below remains available if `GOOGLE_CLIENT_ID` is not configured. These manually supplied access tokens do not refresh automatically.

1. In your Google Cloud project, enable the Gmail API and/or Calendar API. Configure an OAuth consent screen and include your own account as a test user where required.
2. Obtain consent for `https://www.googleapis.com/auth/gmail.readonly` plus `https://www.googleapis.com/auth/gmail.send` for Gmail, and `https://www.googleapis.com/auth/calendar.events` for Calendar. Review [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes) and [Calendar scopes](https://developers.google.com/workspace/calendar/api/auth).
3. For a manual development route, use Google's [OAuth Playground](https://developers.google.com/oauthplayground/). Its configuration panel supports your own web application OAuth client, with `https://developers.google.com/oauthplayground` registered as the redirect URI. Select the intended scopes, complete consent yourself and exchange the authorization code for tokens. Playground is a Google-hosted token tool; entering client credentials there transmits them to Google.
4. Save the issued access token locally as `GMAIL_ACCESS_TOKEN` and/or `CALENDAR_ACCESS_TOKEN` in `.env`, then restart. A token consented for both sets of scopes may be supplied to both entries. Do not put tokens in SMS, chat history, screenshots or commits.
5. Read your own test email/event first. Then use an explicit assignment to send a test email to yourself or create a clearly marked test event. These connectors execute assignments without another approval prompt.

Manual access tokens are short-lived. When one expires or is revoked, issue a new token and restart; 401/403 errors indicate credential/scope problems. The preferred dashboard OAuth flow stores its own refresh token in `data/auth/google.json` and refreshes access automatically. Provider consent expiry/revocation can still require you to reconnect. Per-connector verification records the latest API operation; it does not prove every scope or future token validity.

## 6. Additional services

Slack, Notion and GitHub are optional and disconnected by default. Use legitimate provider-issued credentials in `SLACK_BOT_TOKEN`, `NOTION_TOKEN` and `GITHUB_TOKEN`. Read each [Slack](connectors-slack.md), [Notion](connectors-notion.md) or [GitHub](connectors-github.md) guide for required account permissions and service limitations before connecting. Only configured services add tools to the model; token presence does not imply a verified connection. No provider installation or paid plan is created automatically.

## 7. Telegram (recommended first channel)

Free, works on iPhone and Android, needs no public URL or number. Create a bot with BotFather, then set `TELEGRAM_ENABLED=true`, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_OWNER_IDS` (your numeric user id) in `.env` and restart. Only private chats from those ids are answered. Details: [TELEGRAM.md](TELEGRAM.md); a ten-minute walkthrough is in [QUICKSTART.md](QUICKSTART.md), and `npm.cmd run setup` can prompt for these values. Not yet run against the real Bot API.

## 8. Reminders, memory search, browser

- Reminders are on by default (`REMINDERS_ENABLED`, `TIMEZONE`); a 2 s worker delivers them to the console, Telegram or SMS (SMS uses the daily segment budget). See [scheduler.md](scheduler.md).
- `memory_search` needs no setup ([memory.md](memory.md)).
- The local browser worker is off unless `BROWSER_ENABLED=true` (also `BROWSER_PATH`, `BROWSER_SESSION_MS`, `BROWSER_MAX_ACTIONS`). It needs Edge or Chrome. See [connectors-browser.md](connectors-browser.md).

## 9. Your own models and keys (optional)

Profiles live in `data/models.json`; keys are held in an encrypted vault managed with `node scripts/vault.js` (needs `VAULT_PASSPHRASE` in the environment), or read from environment variables. Hosted profiles are refused unless `ALLOW_REMOTE_MODEL=true` and must have a daily token or USD limit. Set `MAIN_MODEL_PROFILE` to route the agent's main model call through a profile; leave it empty to keep the local model. See [MODELS.md](MODELS.md). Never exercised against a real hosted provider.

## 10. Remote VM worker, vision model, purchases (optional, unverified)

`worker/` is a small service for a disposable VM on another PC, reached over a private network. Set `REMOTE_WORKER_URL` and `REMOTE_WORKER_TOKEN` (at least 32 characters) here; follow [REMOTE_WORKER.md](REMOTE_WORKER.md) for the VM side. `gui_do` uses a separate local vision model (`GUI_MODEL`, for example `qwen3-vl:4b`, which you must pull yourself; see [GUI_MODEL.md](GUI_MODEL.md)). Purchases are limited by `ORDERS_PER_ORDER_LIMIT_USD`, `ORDERS_DAILY_LIMIT_USD` and `ORDERS_ALLOWED_MERCHANTS` ([ORDERS.md](ORDERS.md)); with the limits at 0 the guard refuses. Use a card with its own spend cap. No VM, Tailscale session or vision model has been tested here.

## 11. Running it, and recovering

- Supervised run and startup task: `scripts\supervise.ps1`, `scripts\install-startup-task.ps1`; health check `node scripts/health-check.js`. See [OPERATIONS.md](OPERATIONS.md).
- After a crash, an SMS job left in `processing` or `sending` is never replayed. With the server stopped, inspect with `node scripts/reconcile.js --data-dir data list` and resolve with `--as sent|not-sent|abandoned --note "..." --yes` (omit `--yes` for a dry run). See [RECONCILIATION.md](RECONCILIATION.md).
- Repeated wrong admin tokens (10 in a minute) lock the API for a minute. Shell commands are also written to `data/logs/shell-commands.log` (hash plus a redacted prefix); the shell can edit that file, so it is not tamper-proof.
- Free SMS later: an Android phone running an SMS gateway app is the free route (no iPhone equivalent). The adapter `src/smsgate` exists but is not wired; do not rely on it yet.

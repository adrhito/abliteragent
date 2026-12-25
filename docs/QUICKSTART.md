# Quickstart: about 10 minutes on Windows

You will run a private AI assistant on your own PC and talk to it from Telegram. The model runs locally; nothing is sent to a paid AI provider.

## 1. Install the tools (about 4 minutes, plus the model download)

1. **Node.js 24 or newer**: install the LTS/current build from <https://nodejs.org>. Check with `node --version` in PowerShell.
2. **Ollama**: install from <https://ollama.com/download/windows>.
3. Pull the model (about 2.5 GB, one time):

   ```powershell
   ollama pull huihui_ai/qwen3-abliterated:4b
   ```

## 2. Get the project and run setup

From the project folder in PowerShell:

```powershell
npm.cmd ci
npm.cmd run setup
```

Setup asks a few questions. Press Enter to accept each default.

| Question | Safe default | Notes |
| --- | --- | --- |
| Local model name | the 4B model above | Must match what you pulled |
| Enable Telegram? | no | Say yes after step 4 below, or re-run later |
| Shell tool | yes | **Runs commands as your Windows user with no per-command approval.** Only your Telegram id or the dashboard token can send it work. Say no if you do not want that. |
| Timezone | your PC's | Used for reminders |
| Remote worker URL | blank | Only if you set up a second PC (docs/REMOTE_WORKER.md) |

Setup writes `.env` with a fresh random admin token. It never overwrites an existing `.env`; if one exists it writes `.env.new` for you to compare. Bot tokens and ids are typed at hidden prompts. Never pass keys as command-line arguments; setup refuses them. At the end it offers to run the doctor check.

## 3. Start and open the dashboard

```powershell
npm.cmd run doctor
.\scripts\start-local.ps1
```

Leave that window open. Browse to <http://127.0.0.1:3210> and sign in with `ADMIN_TOKEN` from `.env` (open the file in Notepad and copy the value; keep it private).

## 4. Create the Telegram bot (free)

1. In Telegram, search for **@BotFather** (blue check) and send `/newbot`.
2. Pick a display name, then a username ending in `bot`.
3. BotFather replies with a token like `123456789:AA...`. That is your bot token; treat it like a password.
4. Message **@userinfobot**; it replies with your numeric id. That is your owner id. Only ids listed here can give the bot work; everyone else is ignored.
5. Run `npm.cmd run setup` again and answer yes to Telegram, pasting the token and id at the hidden prompts. Because `.env` exists, the result is `.env.new`. Copy its `TELEGRAM_*` lines into `.env`, delete `.env.new`, and restart the agent (Ctrl+C, then `.\scripts\start-local.ps1`).
6. Open your new bot in Telegram, press Start, and send "hello".

## What costs money and what does not

| Free | May cost money |
| --- | --- |
| Local model through Ollama | Your electricity and internet |
| Telegram bot | SMS through Twilio (off by default; number rental and per-message fees) |
| Dashboard, reminders, memory, workspace | Any remote model provider, only if you explicitly allow one |
| Gmail, Calendar, Slack, Notion, GitHub (your own accounts, optional) | Purchases via the worker are disabled unless you set spending limits |

Nothing billable turns on unless you enable it in `.env`.

## Stop it

- Press **Ctrl+C** in the agent window to stop the assistant.
- Ollama keeps running in the background. Quit it from the system tray, or run `taskkill /IM ollama.exe /F`.
- To revoke the Telegram bot, send `/revoke` to @BotFather.

If something fails, run `npm.cmd run doctor`; it names the setting to fix without printing secrets. More detail is in `docs/SETUP.md`.

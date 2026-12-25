# Abliteragent

A personal AI agent you text, running **any local model you choose**, including abliterated ones. It acts in its own Linux sandbox on your computer. No paid model API and no cloud account.

[![Texting the agent from Telegram](docs/media/demo-telegram.gif)](docs/media/demo-telegram.mp4)

**Setup, start to finish** (waits cut):

![The setup wizard, from git clone to pairing your phone](docs/media/setup.gif)

## Let your AI agent set it up

If you use a coding agent on your computer, paste this to it:

```
Clone https://github.com/adrhito/abliteragent and follow its AGENTS.md to set it up for me.
```

It installs and starts everything, then asks you to do the few things only you can do, such as creating your Telegram bot.

## Set it up yourself

You need:

- [Docker Desktop](https://www.docker.com/products/docker-desktop/) (Windows, macOS) or Docker Engine (Linux), running.
- [Node.js](https://nodejs.org/) 24 or newer.
- About 16 GB of memory and 15 GB of free disk. An NVIDIA GPU is optional; without one, replies are slower.

```
git clone https://github.com/adrhito/abliteragent.git
cd abliteragent
```

Then double-click `install.cmd` (Windows) or run `sh install.sh` (macOS, Linux). A short wizard asks which models you want, how you text it, whether to connect mail, and how often it should ask before acting. The first run also downloads the model.

Stuck? `npm run vm:check` says what is ready and what to do next.

## Text it

1. In Telegram, open @BotFather, send `/newbot` and copy the token.
2. Give the token to the wizard, or run `npm run vm:telegram` any time.
3. Send your bot the six-digit code it shows you. That pairs your phone, and nobody else gets answers.

It only answers while your computer is on and Docker is running. You can also chat in the dashboard at http://127.0.0.1:3210 (run `npm run vm:dashboard` in the abliteragent folder to open it already signed in, or `npm run vm:token` to print the login token and paste it). In Telegram, `/live` shows its sandbox screen as a picture that keeps refreshing.

Other ways to text it: iMessage through a Mac ([docs/IMESSAGE.md](docs/IMESSAGE.md)), or SMS through [Telnyx](docs/TELNYX.md), Twilio or an [Android phone](docs/SMS_ANDROID.md). SMS through a provider costs money ([docs/sms-costs.md](docs/sms-costs.md)).

## Choose your model

Any Ollama tag, Hugging Face GGUF or local `.gguf` file works. These are ready to pick in the wizard:

| Preset | Model | Kind | Download |
|---|---|---|---|
| `tiny` | huihui_ai/qwen3-abliterated:1.7b | abliterated | 1.1 GB |
| `fast` (default) | huihui_ai/qwen3-abliterated:4b-instruct-2507-q4_K_M | abliterated | 2.5 GB |
| `smart` | huihui_ai/qwen3-abliterated:8b | abliterated | 5.0 GB |
| `llama` | huihui_ai/llama3.2-abliterate:3b | abliterated | 2.2 GB |
| `vision` | huihui_ai/qwen3-vl-abliterated:4b | abliterated, reads screenshots | 3.3 GB |
| `standard` | qwen3:4b-instruct-2507-q4_K_M | standard | 2.5 GB |
| `standard-8b` | qwen3:8b | standard | 5.2 GB |
| `standard-llama` | llama3.2:3b | standard | 2.0 GB |

```
npm run vm:model -- standard                 # a preset
npm run vm:model -- mistral:7b               # any Ollama tag
npm run vm:add -- hf.co/user/repo:Q4_K_M     # Hugging Face GGUF or a .gguf path
```

From your phone: `/model` lists them, `/model <name>` switches, `/model add <name>` downloads one.

**Abliterated or standard?** An abliterated model has had its refusal behaviour removed from the weights. A standard model keeps the refusals it was trained with. The agent works the same way with either and does not filter replies. Models that handle tool calls well make much better agents.

## Mail and calendar (optional)

- **Gmail, quickest:** turn on 2-Step Verification, create a [Google app password](https://myaccount.google.com/apppasswords) and give it to the wizard, or send your bot `/connect gmail`.
- **Gmail and Calendar with "Sign in with Google":** you create a free Google OAuth client once ([docs/GOOGLE_OAUTH.md](docs/GOOGLE_OAUTH.md)), then send `/connect gmail google`.
- **Calendar, read only:** paste your calendar's private iCal link.

## What it can do

- Browse the web in a real Chromium browser, and run code and files, inside its sandbox.
- Watch it work in the dashboard's live view, and get screenshots and files on your phone.
- Reminders, memory, goals and background jobs.
- Read and send mail, check your calendar, and message you first when something matters.
- Sign in to websites with logins kept in an encrypted vault.
- Optional Slack, Notion and GitHub connectors ([docs/connectors.md](docs/connectors.md)).

The full list, including what is left out on purpose: [docs/FEATURES.md](docs/FEATURES.md).

**You control how much it asks.** `/mode` chooses between asking before messages, posts and purchases (the default), before anything sensitive, before everything, or never ([docs/APPROVALS.md](docs/APPROVALS.md)).

## Day to day

```
npm run vm:status          # is it running?
npm run vm:logs -- agent   # watch what the agent is doing
npm run vm:shell           # a shell inside the sandbox
npm run vm:down            # stop; data and models are kept
npm run vm:reset -- --yes  # DELETES the sandbox disk, logins, memory and models
```

## How it is built

Three Docker containers: `ollama` runs the model, `worker` is the Linux machine the agent acts in, and `agent` is the assistant (dashboard, messaging, tool loop). Only the dashboard is published, and only on `127.0.0.1`. See [docs/VM.md](docs/VM.md). It also runs on Google Colab or AWS ([docs/CLOUD.md](docs/CLOUD.md)).

## Honest limits

- Small local models make mistakes. Expect to rephrase. Measured tool-calling results: [docs/MODEL_BENCHMARK.md](docs/MODEL_BENCHMARK.md).
- The sandbox is a container, not a hardware VM. Anything you sign in to inside it, or give it keys for, is reachable by the agent, and web pages can try to trick it.
- Tested on Windows with an NVIDIA GPU. Not tested on macOS, Linux hosts or AMD GPUs.

## Documentation

Everything else is indexed in [docs/](docs/README.md).

## Development

```
npm install
npm test
```

## License

[MIT](LICENSE)

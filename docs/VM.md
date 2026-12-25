# Run it in its own Linux machine (clone and go)

Everything the agent does happens inside a private Linux sandbox on your own computer. Nothing is installed on your host except Docker.

```
git clone <this repo> && cd abliteragent
npm install            # only for the launcher scripts
npm run vm:up          # builds the sandbox, downloads the default model, starts everything
npm run vm:dashboard   # opens the dashboard already signed in
npm run vm:token       # prints the dashboard login token
```
Open http://127.0.0.1:3210 and paste the token.

## What is running
| Container | Role |
|---|---|
| `ollama` | Runs the model locally. Uses your NVIDIA GPU if Docker can see it (auto-detected), otherwise the CPU. The model stays loaded, so replies start immediately. |
| `worker` | The machine the agent acts in: Debian Linux, a shell, files, Chromium on a virtual display (`Xvfb`), and `xdotool` desktop control. Browser logins and files live in Docker volumes and survive restarts. |
| `agent` | The assistant: dashboard, Telegram/SMS connectors, tool loop. Its own shell tool is off; it works through the worker. |

Only the dashboard is published, and only on `127.0.0.1`. The model server and the worker have no host ports. The containers drop all Linux capabilities, cannot gain new ones, and the worker has a memory and process cap.

Requirements: Docker Desktop (Windows, macOS) or Docker Engine (Linux). Windows Home works because Docker Desktop uses WSL2. For GPU speed on Windows/Linux install the current NVIDIA driver (Docker Desktop and the NVIDIA Container Toolkit handle the rest).

## Choosing the model
Each person picks their own. List the presets, or give any Ollama tag:
```
npm run vm:models
npm run vm:model -- tiny                         # fastest, about 1.1 GB
npm run vm:model -- fast                         # default, abliterated Qwen3 4B Instruct
npm run vm:model -- smart                        # abliterated Qwen3 8B, fits 8 GB VRAM
npm run vm:model -- llama3.2:3b                  # any other local model, abliterated or not
npm run vm:up -- --model fast --gpu off          # first start with options
```
The choice is saved as `MODEL_NAME` in `.env`. Presets live in `src/presets.json`; edit that file to add your own. A model that cannot call tools well can be switched to JSON tool mode with `MODEL_TOOL_MODE=json` in `.env`.

Abliterated models are the ones with refusal behaviour removed. A plain model you pick will keep its own refusals; that is the model's behaviour, not something this project changes.

Measured on an RTX 4060 laptop (8 GB): the default model answers a tool-using request in about 1.7 s once warm, entirely on the GPU. Context is 12k tokens (`CONTEXT_LENGTH` in `.env` to change it); Ollama's 4k default overflows the agent prompt.

## Day to day
```
npm run vm:status      npm run vm:logs -- agent      npm run vm:shell   (a shell inside the worker)
npm run vm:down        # stop; data and models are kept
npm run vm:reset -- --yes   # delete the sandbox disk, browser logins, memory and models
```
Telegram, SMS gateway and other settings go in `.env` exactly as in `docs/QUICKSTART.md`; the agent container reads them. `HOST`, `MODEL_BASE_URL` and `REMOTE_WORKER_URL` are set by the compose file and cannot be overridden from `.env`.

## Changing ports / more memory
`DASHBOARD_PORT=3310` and `WORKER_MEM_LIMIT=6g` can be set in `.env` or the environment.

## What this is not
It is a container sandbox, not a hardware VM: it shares the host kernel (inside Docker Desktop's own WSL2 virtual machine on Windows/macOS). It limits what a misbehaving model can touch on your computer; it does not make the agent harmless on the internet. Anything you log in to inside the worker's browser, or give the agent keys for, is reachable by the agent. Use accounts and cards you are comfortable letting it use.

## Keeping your computer fast

The sandbox is built to stay out of your way:

- The model leaves GPU and RAM after 30 idle minutes (`MODEL_KEEP_ALIVE=-1` keeps it loaded). The next message reloads it in a few seconds.
- Each container has a memory and CPU cap with a low CPU weight, so your own apps win under load: worker 2 GB / 1.5 CPUs (`WORKER_MEM_LIMIT`, `WORKER_CPUS`), agent 384 MB, model server 6 GB (`OLLAMA_MEM_LIMIT`). Context is 12k tokens (`CONTEXT_LENGTH`).
- Chromium runs without a GPU process, with two renderers at most, and closes itself after 5 idle minutes.
- On Windows, Docker's Linux VM can hold on to RAM. `npm run vm:lite` writes a `.wslconfig` that caps it (about 40% of your RAM, half your CPU threads) and lets it give memory back. Close Docker Desktop and run `wsl --shutdown` once to apply it.

## Text messages (SMS)

`npm run vm:sms` asks for your Twilio Account SID, Auth Token, Twilio number and your own number, saves them, starts a free HTTPS tunnel container, and from then on the agent points your Twilio number at the tunnel by itself, even after restarts. The agent only answers your own number. `npm run vm:sms -- off` turns it off. Twilio bills per message and number; a trial account works for your own verified number.

## Logging in to sites

Save a login by texting the bot `/addaccount <name>` (site, username, password, optional authenticator key). The password is stored in the encrypted vault, your message is deleted, and the model never sees it. Ask "log in to netflix" any time. If the site wants a one-time code, the bot messages you for it, you reply with the code (or "done" after tapping Approve on your phone), and it finishes the login on the same page.

## Gmail and Calendar: sign in with Google

Text the bot `/connect gmail`. It replies with a Google sign-in link; tap Allow on Google's own page and you are done (mail and calendar,
no password or app password). The first time only, it asks you to paste a Google OAuth **Client ID and secret** (a free "Desktop app"
client you create once in Google Cloud Console; steps are in `docs/GOOGLE_OAUTH.md`). They are stored in the encrypted vault.
If you open the link on your phone the last page will not load: copy its address and paste it to the bot.
While the Google app is in Testing mode Google ends the sign-in about weekly; the bot then texts you a fresh one-tap link.

## Logging in to any site

Send one message: `log into netflix user me@x.com password hunter2` (I delete it). After that `log into netflix` signs in whenever you want,
and tasks use the saved login by themselves. If a code is needed the bot asks you for it. If it cannot tell whether a login worked it sends a screenshot.

## Conversation window

`npm run window` opens a small window on your computer showing what you and the assistant say, updating live. It is read-only and only reachable from this computer.

# Setting this up for someone (instructions for an AI agent)

You are setting up Abliteragent on the computer of the person you are working for. Do the steps yourself
and ask them only for what is listed under "Only the person can do".

## Ground rules

- Ask before installing software on their computer, and say what it is and how large.
- Never ask them to paste a bot token or password into your chat, and never read `.env`. They type secrets
  at the hidden prompts in their own terminal.
- Do not run `npm run vm:reset`: it deletes their data.

## Steps

1. `npm run vm:check -- --json` (no install needed). Follow its `next` field, and tell them any `warnings`.
2. If Node.js 24+ or Docker is missing, offer to install it (Windows: `winget install OpenJS.NodeJS.LTS` and
   `winget install Docker.DockerDesktop`; macOS: `brew install node` and `brew install --cask docker`), then
   have them open Docker Desktop once and accept its terms. Check that the Node version is 24 or newer.
3. `npm install --no-fund --no-audit`
4. `node scripts/vm.js setup --yes --no-telegram --no-mail`
   This builds the sandbox and downloads the default model (about 2.5 GB). It can take 10 minutes or more.
   On a computer with little memory add `--model tiny`.
5. Ask them to run `npm run vm:telegram` in their own terminal. It asks for the bot token and pairs their phone.
6. `npm run vm:check -- --json` should now show `running: true` and `telegram: true`.
7. Tell them to send their bot "hi", then "what can you do". The first reply can take a minute.

## Only the person can do

- Create the bot: in Telegram, open @BotFather and send `/newbot`.
- Type the token into `npm run vm:telegram` and send the pairing code from their phone.
- Accept Docker Desktop's terms.
- Sign in to Google, if they want mail and calendar: they send `/connect gmail` to the bot and follow its app password steps.

## Tell them afterwards

- It only answers while the computer is on and Docker Desktop is running. In Docker Desktop, turn on
  "Start Docker Desktop when you sign in".
- The model can act in its sandbox browser with any login they give it, and small models make mistakes.
  `/mode` controls when it asks before acting.

## If something fails

`npm run vm:status`, `npm run vm:logs -- agent`, and [docs/VM.md](docs/VM.md).

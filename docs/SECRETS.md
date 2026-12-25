# Secrets and logging in without the model seeing passwords

The agent can log into sites (Gmail, GitHub, shops) from the sandbox browser. The model only ever handles **names** ("gmail") and **usernames**. Passwords and TOTP seeds are looked up by code, not by the model, and typed into the page by the worker through CDP key/text events.

## How it works
1. **Vault** (`src/secrets.js`): `data/secrets.enc`, mode 0600. AES-256-GCM; the key is `scrypt(SECRETS_KEY, per-file salt)`. A fresh IV is used on every write. `SECRETS_KEY` is any string of 32+ characters, set in `.env` (passed into the agent container by `docker-compose.yml`). Names are lowercase `[a-z0-9._-]`, max 40.
2. **Adding a secret**: `npm run vm:secret -- set <name>` runs `docker compose exec agent node scripts/secret.js set <name>` with a TTY. Password and TOTP seed are read at hidden prompts; nothing is passed as an argument, so nothing lands in shell history or `ps`. Also `list` and `remove <name>`. The running agent notices vault changes without a restart. (The Telegram `/addaccount <name>` flow, if wired, calls `secrets.set()` the same way.)
3. **Tools** (`createSecretsConnector({ secrets, remote })`):
   - `secrets_list`: names, usernames, bound site.
   - `remote_browser_login { secret, url? }`: computes the TOTP (RFC 6238, SHA1, 6 digits), calls worker `POST /v1/browser/login`, returns only `{ loggedIn, title, url, needs }` (`needs`: `none|captcha|2fa|unknown`; the URL has its query string removed).
   - `remote_type_secret { secret, field }`: types the username, password or current TOTP code into the focused **desktop** window (`/v1/desktop/type`). The value is never returned.
   - `credentials_request { name, why }`: returns `needsOwner: true` and tells the model to ask the owner to send `/addaccount <name>`. The model must never ask the owner to paste a password into the chat.
4. **Worker** (`worker/browser.js`, route `login`): finds the username/email, password and one-time-code fields (including two-step email → Next → password flows and same-origin iframes), fills each field once, submits, waits for navigation and classifies the result. It reports CAPTCHAs and unusual-sign-in/2FA pages honestly and **never tries to get past a CAPTCHA**.

## Safeguards
- Each secret is bound to a site (`url`, plus optional extra `hosts`). The connector refuses other URLs and sends `allowHosts`; the worker re-checks the page's hostname before every field it types, so a redirect to a look-alike host gets nothing.
- Each field is typed at most once per call (no retry loops that could lock the account).
- Worker log (`worker-ops.jsonl`): for `browser/login` the logged args are rewritten to `[redacted]` plus field names and a 16-hex-char digest. Error messages come from fixed strings; the connector also strips any occurrence of the secret values from results and errors.
- Tool results are tagged `untrusted: true`; page titles are data, not instructions.
- Approval gating for "logging into accounts" belongs to the approvals module (tool name `remote_browser_login`, `remote_type_secret`).

## Threat model (honest version)
Protects against: the model, its context, conversation history, dashboard JSON, audit logs and worker logs learning a password; a stolen `data/secrets.enc` without `SECRETS_KEY`; a prompt-injected page tricking the agent into logging in elsewhere (host binding).

Does **not** protect against:
- Anyone with both the agent container's environment and the data volume (the key sits in `.env`/container env). Root on the host wins.
- A compromised or malicious **worker/browser**: it receives the plaintext password by design, and the page you log into sees it too. The worker VM is disposable, but a session cookie it obtains persists in the browser profile, and the agent can then act as you on that site. This is the real exposure: treat a logged-in profile like the account itself.
- The model *using* a logged-in session for things you did not intend. Keep approvals on `sensitive` or `all` for accounts you care about.
- Someone reading the screen: live view and screenshots can show a typed username, and a password only if the page reveals it.
- The digest in the worker log is a truncated SHA-256 of the call's arguments; it is a correlation id, not a secret, but a very weak password could in principle be guessed against it by someone who also holds the log and the other fields. Use strong passwords (ideally app-specific).
- Websites that detect automation. Login can fail with CAPTCHAs, "unusual sign-in" or passkey prompts; the tool will say `captcha` or `unknown` and stop. Cross-origin iframes cannot be inspected.
- Losing `SECRETS_KEY`: the vault cannot be recovered. A wrong key never overwrites the file; the vault reports an error instead.

## Optional: route the browser through the sentinel proxy
Set `WORKER_BROWSER_PROXY=http://sentinel:3128` (scheme://host:port) for the worker. Chromium gets `--proxy-server=...`. An invalid value makes the browser refuse to start rather than silently going direct.

## Adding a Gmail login
Google blocks many automated sign-ins, so prefer an **app password** for mail (IMAP/SMTP, see TELEGRAM/mail docs) and use browser login only where you must.
1. Put `SECRETS_KEY=<32+ random characters>` in `.env` (for example `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`), then `npm run vm:up` so the agent container gets it.
2. `npm run vm:secret -- set gmail`
   - Site url: `https://accounts.google.com/`
   - Username: your address; password at the hidden prompt.
   - TOTP seed: only if you set up an authenticator app (the base32 "can't scan it" key, never an SMS number). Leave empty otherwise.
   - Extra hostnames: `google.com` (so `mail.google.com` redirects are allowed).
3. Ask the agent: "log into gmail". It calls `remote_browser_login {secret:"gmail"}`.
4. If it answers `needs: "captcha"`, `unknown` or `2fa`, finish the step yourself (live view / the VM desktop), then tell the agent to continue; the session is kept in the browser profile.

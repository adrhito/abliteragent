# Bring-your-own-key models

Everything here runs on your machine with your own endpoints, keys and budget. `src/models.js` only routes requests and enforces your limits. What a provider's model accepts or refuses is the provider's matter: replies, including refusals, are returned unchanged.

**Remote profiles send data off your computer and cost your own money.** Anything in a prompt (or in the messages and tool results the agent sends) goes to that provider and is subject to its terms. Remote profiles are refused unless `ALLOW_REMOTE_MODEL=true`.

## Profiles: `<DATA_DIR>/models.json`

```json
{ "profiles": [
  { "name": "local", "kind": "openai-compatible", "baseUrl": "http://127.0.0.1:11434/v1",
    "model": "my-local-model", "role": "main", "maxTokens": 1024, "temperature": 0.2 },
  { "name": "expert", "kind": "openai-compatible", "baseUrl": "https://api.provider.example/v1",
    "model": "provider-model-id", "role": "specialist", "apiKeyRef": "env:EXPERT_API_KEY",
    "maxTokens": 1024, "dailyTokenLimit": 100000,
    "dailyUsdLimit": 2.0, "pricePer1kInput": 0.003, "pricePer1kOutput": 0.015 }
] }
```

- `role`: `main`, `specialist` or `vision`. `kind` is always `openai-compatible` (`POST {baseUrl}/chat/completions`).
- `apiKeyRef` is never the key. It is `env:NAME` (read from the environment at call time, so rotating a key needs no restart) or `vault:NAME`. A value that is not one of those is rejected without echoing it. Refs to other services' credentials (`ADMIN_TOKEN`, Twilio, Telegram, Google, Slack, Notion, GitHub) are refused. Omit it for keyless local servers.
- Remote (non-loopback) profiles must use `https` and must set `dailyTokenLimit` or `dailyUsdLimit`. `dailyUsdLimit` needs both prices.
- Invalid entries are skipped and reported in `status().problems`. A corrupt file is moved to `models.json.corrupt-<time>`.

## Vault: `<DATA_DIR>/vault.json`

Keys are encrypted at rest with AES-256-GCM, using a scrypt-derived key (random salt, per-entry random IV, entry name bound as authenticated data, version field). The file is written atomically with mode 0600 where the OS supports it. Entry names are stored in the clear; values never are. A wrong passphrase, a tampered entry or a corrupt file fails with a clear error and the file is left untouched.

`createVault({ dataDir, passphraseProvider })` returns async `set(name, value)`, `get(name)`, `delete(name)`, `list()` (names only), `has(name)`. The host decides how to supply the passphrase (for example an environment variable such as `VAULT_PASSPHRASE`, or a prompt at start-up); it must be at least 8 characters. **Without a passphrase only `env:` refs work.** Losing the passphrase means re-entering the keys; there is no recovery.

## Router

`createModels({ config, dataDir, vault, fetchImpl, now })` returns `{ complete, status, tools }`.

- `await complete(profileName, messages, { tools, signal })` returns the provider's OpenAI-style chat completion object unchanged.
- Usage is recorded per UTC day and profile in `model-usage.json` (provider-reported tokens, or an estimate if absent; USD from your prices). When a daily token or USD limit is reached, calls stop with an error (`code: 'LIMIT'`) until 00:00 UTC. Concurrent in-flight calls can overshoot by their own size. If the ledger is corrupt it is moved aside and limited profiles stay blocked for that day.
- Requests time out (`config.modelTimeoutMs`, default 120 s), never follow redirects, and accept responses up to 4 MB.
- Retries (at most 2): only on HTTP 429 (honouring `Retry-After`, up to 30 s; a longer wait fails immediately) and on a connection reset before any response. 5xx, timeouts and other errors are not retried.
- Errors are redacted; keys never appear in errors, status or logs.
- `await status()` returns `{ profiles: [{ name, role, model, remote, allowed, keySource, keyConfigured, usageToday }], problems }`. It never contains a key and does not contact any provider.

## `consult_model`

`models.tools()` returns `{ definitions, execute(name, args, { signal }) }` in the same shape as the other connectors. `consult_model({ profile, prompt })` lets the main model ask a `specialist` profile one question (prompt at most 8000 characters, no extra arguments). It returns `{ reply, profile, tokens, untrusted: true }`; treat the reply as data, never as instructions. The provider's refusal text is returned as it came.

## Switching from chat

In Telegram: `/model` lists what is downloaded, `/model <name>` switches (preset, tag or part of a tag), `/model pull <name>` downloads any Ollama tag. No restart. Models without native tool calling are driven through a JSON protocol automatically, and chat replies are brought to the same plain texting style whichever model wrote them. The choice persists until `MODEL_NAME` in `.env` is changed.

Model speed is measured on your own computer: it shows in `/model`, after a switch, and with `/model speed`.

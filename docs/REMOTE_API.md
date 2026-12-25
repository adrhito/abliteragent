# Remote worker API contract (shared by all remote-worker modules)

The remote worker is a small Node 24 service that runs INSIDE a virtual machine on another computer owned by the operator. The assistant reaches it over a private overlay network (Tailscale or WireGuard). It lets the assistant run commands, use files, browse with persistent logins and drive a desktop in an isolated machine.

## Transport and auth
- Base URL `http://<overlay-ip>:8787`, JSON over HTTP POST, `GET /v1/health`.
- Every request needs `Authorization: Bearer <WORKER_TOKEN>` (at least 32 chars, constant-time compare, 5 failures in 60 s lock the API for 60 s with 429, like the main app).
- The worker binds to `WORKER_BIND` (default `127.0.0.1`; the setup docs tell the operator to set the overlay IP). Never `0.0.0.0` unless `WORKER_ALLOW_ANY_INTERFACE=true`.
- Body limit 256 kB. Every response is `{ ok: true, ...result }` or `{ ok: false, error: "message" }` with the right HTTP status. Errors never contain the token.
- Every operation is appended to a worker-side JSONL log (`WORKER_LOG_DIR`): time, op, sha256 of args, first 200 chars redacted, outcome, duration.

## Config (environment variables, worker side)
`WORKER_TOKEN`, `WORKER_BIND`, `WORKER_PORT` (8787), `WORKER_ROOT` (default `~/worker-files`), `WORKER_LOG_DIR`, `WORKER_BROWSER_PROFILE` (persistent profile dir so logins survive), `WORKER_BROWSER_PATH`, `WORKER_DISABLE` (comma list among `shell,fs,browser,desktop`).

## Endpoints
| Route | Body | Result |
|---|---|---|
| `GET /v1/health` | none | `{version, os, capabilities:{shell,fs,browser,desktop}, uptimeSec}` |
| `POST /v1/shell` | `{command, cwd?, timeoutMs?}` (timeout default 60000, max 600000) | `{exitCode, stdout, stderr, truncated, timedOut, durationMs}` |
| `POST /v1/fs/list` | `{path}` | `{entries:[{name,type,size}]}` |
| `POST /v1/fs/read` | `{path}` (<= 1 MiB) | `{content, truncated}` |
| `POST /v1/fs/write` | `{path, content}` (<= 1 MiB) | `{written:true, bytes}` |
| `POST /v1/browser/open` | `{url}` | `{url, title}` |
| `POST /v1/browser/text` | `{}` | `{text, url, truncated}` (<= 16000 chars) |
| `POST /v1/browser/click` | `{selector}` or `{text}` | `{clicked:true}` |
| `POST /v1/browser/type` | `{selector, text, submit?}` | `{typed:true}` |
| `POST /v1/browser/screenshot` | `{}` | `{path, bytes}` (file saved under `WORKER_ROOT/screens`) |
| `POST /v1/browser/close` | `{}` | `{closed:true}` |
| `POST /v1/desktop/screenshot` | `{}` | `{path, width, height, bytes}` |
| `POST /v1/desktop/ui_tree` | `{depth?, maxChars?}` | `{text}` (text description of focused window's UI elements, for models without vision) |
| `POST /v1/desktop/click` | `{x, y, button?, double?}` | `{clicked:true}` |
| `POST /v1/desktop/type` | `{text}` | `{typed:true}` |
| `POST /v1/desktop/key` | `{keys}` e.g. `"ctrl+l"` | `{pressed:true}` |
| `POST /v1/desktop/scroll` | `{x, y, dy}` | `{scrolled:true}` |

Route handlers are registered by module: each of `worker/shell.js`, `worker/fs.js`, `worker/browser.js`, `worker/desktop.js` exports `createModule({ config, log })` returning `{ name, routes: { '<op>': async (args) => resultObject } }` where op is e.g. `open` for `/v1/browser/open`. `worker/server.js` mounts them and owns auth, limits, logging and errors.

## Client side (assistant)
`src/connectors/remote.js` exports `createRemote({ config, fetchImpl })` -> `{definitions(), execute(name,args,ctx), status()}` with tools named `remote_shell`, `remote_fs_list`, `remote_fs_read`, `remote_fs_write`, `remote_browser_open|text|click|type|screenshot|close`, `remote_desktop_screenshot|ui_tree|click|type|key|scroll`. Config keys: `remoteWorkerUrl`, `remoteWorkerToken`, `remoteTimeoutMs`. All results carry `untrusted:true` and `source:'remote_worker'`.

## Safety notes (honest scope)
The VM is the isolation boundary: it should hold only accounts and files the operator is willing to let the agent use. The worker itself does not refuse commands; it limits blast radius by living in a VM, by auth, by logging and by the operator-set spending guard in `src/orders.js`. Without a vision model, screenshots are not readable by the current local model; `desktop/ui_tree` and `browser/text` are the text paths.

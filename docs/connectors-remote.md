# Remote worker connector

`src/connectors/remote.js` lets the assistant use a worker running inside a virtual machine on another computer (contract: `docs/REMOTE_API.md`). The VM is the isolation boundary: give it only accounts and files the agent may use.

## Configuration

| Config key | Env var (suggested) | Meaning |
|---|---|---|
| `remoteWorkerUrl` | `REMOTE_WORKER_URL` | `http(s)://host:8787` of the worker |
| `remoteWorkerToken` | `REMOTE_WORKER_TOKEN` | Bearer token, at least 32 chars, no whitespace |
| `remoteTimeoutMs` | `REMOTE_TIMEOUT_MS` | Per-request timeout, default 90000 (shell calls use their own `timeoutMs` plus 10 s) |
| `remoteAllowPublicUrl` | `REMOTE_ALLOW_PUBLIC_URL` | `true` allows a non-private host; default false |
| `remoteMaxResponseBytes` | `REMOTE_MAX_RESPONSE_BYTES` | Optional, default 2 MiB |

Without URL and token the connector is disabled (`status().configured === false`, no tools).

## URL policy

Scheme must be http or https, no embedded credentials, and the host must be loopback, RFC1918, Tailscale CGNAT (`100.64.0.0/10`), Tailscale ULA (`fd7a:115c:a1e0::/48`), or a `*.ts.net` name, unless `remoteAllowPublicUrl` is true. Redirects are refused.

## Behaviour

- Tools: `remote_shell`, `remote_fs_list|read|write`, `remote_browser_open|text|click|type|screenshot|close`, `remote_desktop_screenshot|ui_tree|click|type|key|scroll`. Schemas are strict (`additionalProperties:false`, length and range caps) and arguments are checked before any request.
- `definitions()` is synchronous and lists only tools whose capability (`shell`, `fs`, `browser`, `desktop`) the worker reported in `GET /v1/health`. Health is probed lazily and cached for 30 s; call `await remote.refresh()` to force it. `execute` probes too and refuses a tool the worker does not offer.
- Results carry `untrusted:true` and `source:'remote_worker'`. Worker errors come back as tool errors (`Remote worker error: ...`). Transport failures give fixed local messages.
- `status()` reports `connected/reachable/verified` true only after a successful health check; `capabilities` come from it; `error` is redacted. The token never appears in results, errors or status.
- Spending hook: `remote_browser_click` accepts an optional `purchase {merchant, amountUsd, description}`. It is not sent to the worker; `orders.authorize(purchase)` is awaited first (a throw refuses the click, no worker call is made) and its return value is attached to the result as `approval`. A purchase with no `orders` dependency is refused.

## Wiring (done by the owner of `index.js`)

```js
import { createRemote } from './remote.js';
const remote = createRemote({ config, fetchImpl, orders });
additionalConnectors.push(remote);        // status().configured gates definitions
```
Add the token to the `secrets` set. Call `remote.refresh()` at startup (and before building tool definitions) so tools appear.

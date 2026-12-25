# Browser connector

A bounded browser worker for pages that need JavaScript. It drives the already-installed Microsoft Edge or Google Chrome headless over the Chrome DevTools Protocol (Node's built-in `WebSocket` and `child_process`; no new dependencies). It is **disabled by default**.

## Tools

| Tool | Result |
| --- | --- |
| `browser_open({url})` | `{url, title, untrusted:true}`; starts the single session if none is running |
| `browser_text()` | visible text, at most 16000 characters, `untrusted:true` |
| `browser_click({selector})` | real mouse events at the element centre |
| `browser_type({selector, text})` | focuses the element and inserts text (at most 2000 characters; text is never echoed) |
| `browser_screenshot()` | `{path, bytes}` only; PNG written under the private temp dir, never returned inline |
| `browser_close()` | ends the session and deletes the profile and screenshots |

Everything read from a page is untrusted data, never instructions.

## Status

`status()` returns `state`: `disabled` (`BROWSER_ENABLED` not true), `unavailable` (no Edge/Chrome found) or `ready`; `active` while a session runs. It never launches anything.

## Configuration (for `src/config.js`)

| Config key | Suggested env | Default |
| --- | --- | --- |
| `browserEnabled` | `BROWSER_ENABLED=true` | `false` |
| `browserPath` | `BROWSER_PATH` | auto-detect (absolute path to msedge/chrome) |
| `browserIdleMs` | `BROWSER_IDLE_MS` | 120000 |
| `browserSessionMs` | `BROWSER_SESSION_MS` | 300000 |
| `browserActionTimeoutMs` | `BROWSER_ACTION_TIMEOUT_MS` | 15000 |
| `browserMaxActions` | `BROWSER_MAX_ACTIONS` | 30 |
| `browserStartupMs`, `browserSettleMs` | optional | 20000, 300 |

Integer values are clamped. Auto-detection checks `Program Files`, `Program Files (x86)` and `%LOCALAPPDATA%` for Edge, then Chrome.

## Isolation

- A fresh profile under `os.tmpdir()/abliter-browser-*` per session; the user's real profile, cookies and extensions are never used. The directory is removed on close, timeout or exit.
- Headless, `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`; the port is read from `DevToolsActivePort`, and the connector refuses any non-loopback endpoint. The browser gets a minimal environment, not the agent's secrets.
- Downloads denied, permissions (geolocation, notifications, camera, microphone, ...) denied, new windows/popups closed (`--block-new-web-contents` plus `Target.targetCreated` closing), JS dialogs dismissed, file choosers intercepted.
- One session, serialized actions, per-action timeout, idle and absolute timeouts, and an action cap. A timeout or limit kills the browser process tree (`taskkill /T /F` on Windows; also on process exit).

## URL policy

Same rules as `web_fetch`: http/https only, no credentials, ports 80/443 only, every hostname resolved and rejected if any address is private or reserved (`isPublicAddress`). It is enforced on `browser_open`, and via `Fetch.requestPaused` on **every** request the page makes (redirect hops and subresources, so a page cannot pull from your LAN). `Page.frameNavigated` re-checks the main frame; a violation navigates to `about:blank` and later actions refuse until `browser_open` is called again. Subresources may use `data:`/`blob:`; top-level navigation may not.

## Known limits

- Chrome resolves DNS itself after our check, so a DNS-rebinding host could in principle differ between check and use. Requests are re-checked each time (30 s cache), which narrows but does not eliminate this.
- `Fetch` does not intercept page WebSockets/EventSource/WebRTC; a document-start script disables `WebSocket`, `EventSource` and `window.open` as best effort only.
- A logged-in session is not supported (the profile is throwaway), by design.
- Screenshots are saved but not shown to the model; they disappear when the session closes.

## Tests

`node --test test/browser.test.js` uses a fake launcher and a loopback fake CDP server (no real browser). Set `BROWSER_E2E=1` to also run a smoke test against the installed browser with a test-only policy override (`allowPorts`, `isPublicAddress` constructor options, not reachable from config).

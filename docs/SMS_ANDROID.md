# SMS through your own Android phone (SMSGate)

Researched 2026-12-18 from the project's own docs. No phone was used; nothing below was exercised on hardware. "V" = read on the cited page, "U" = unverified / not stated there.

## Candidate

[SMS Gateway for Android (capcom6/android-sms-gateway, "SMSGate")](https://github.com/capcom6/android-sms-gateway), docs at <https://docs.sms-gate.app/>.

| Item | Status | Finding |
|---|---|---|
| Licence | V | Apache-2.0 ([repo](https://github.com/capcom6/android-sms-gateway), [docs](https://docs.sms-gate.app/)). |
| Cost | V | App is free; you pay your carrier's normal SMS rates/plan. No account needed in local mode. |
| Modes | V | Local (server on the phone, port 8080), Cloud (`api.sms-gate.app`, account auto-created), Private (your own backend). [Local](https://docs.sms-gate.app/getting-started/local-server/). |
| Auth, local mode | V | HTTP Basic only (JWT is not available locally). Cloud/private: Basic (legacy) or JWT Bearer. [API](https://docs.sms-gate.app/integration/api/). |
| Send | V/U | Local docs show `POST http://<phone>:8080/message` with `{"textMessage":{"text":..},"phoneNumbers":[..]}`. The general docs use `/3rdparty/v1/messages`. Optional `id`, `withDeliveryReport`, `simNumber`, `priority`. The send response body is **U** (not documented in pages read); the code tolerates a missing body and reads `id` if present. Path is configurable (`smsGateSendPath`, default `/message`). [Sending](https://docs.sms-gate.app/features/sending-messages/). |
| States | V | `Pending, Cancelling, Cancelled, Processed, Sent, Delivered, Failed`. |
| Duplicate `id` behaviour | U | Docs recommend unique ids for idempotency but do not say what a duplicate does. We never rely on it; we never resend. |
| Webhook events | V | `sms:received`, `sms:sent`, `sms:delivered`, `sms:failed`, mms/data variants, `system:ping`. Register with `POST /webhooks` (one event per registration, Basic auth). [Webhooks](https://docs.sms-gate.app/features/webhooks/). |
| `sms:received` payload | V | Envelope `{deviceId, event, id, webhookId, payload}`; payload `{messageId, message, sender, recipient, simNumber, receivedAt}`. `messageId` is *content-based*. |
| Signature | V | `X-Signature` = hex HMAC-SHA256 of (raw body + `X-Timestamp` value), `X-Timestamp` = Unix seconds; key set in app Settings > Webhooks > Signing Key; docs advise a ~5 min window. Whether a retry carries a fresh timestamp is **U**. |
| Webhook retry | V | Needs 2xx within 30 s; exponential backoff from 10 s, 14 retries by default (~2 days). |
| Webhook transport | V | The phone itself calls your URL. HTTPS required except `http://127.0.0.1`; private IPs need certificates from the project's CA; an "Insecure" build variant allows cleartext (not recommended). Local-mode phone API itself is shown over plain `http`. |
| Rate limits | V | None imposed by the API; configured in-app (Settings > Messages: random delay, per-minute/hour/day limits, working hours; priority >= 100 bypasses). Android/carrier-side limits are **U**. |
| Battery/permissions | V | Foreground service + wake lock (more battery); disable battery optimisation; vendors kill background apps ([dontkillmyapp.com](https://dontkillmyapp.com)). Android 15+: SEND_SMS may be greyed out and must be enabled by hand; Play Protect may block the sideloaded APK (install only from official GitHub releases). [FAQ](https://docs.sms-gate.app/faq/general/). Requires Android 6.0+. |
| Reliability of "Sent" | V | `Sent` = handed to the radio, `Delivered` = carrier report; neither is a guarantee. |
| iPhone | V | **No equivalent.** The project is Android only and its docs do not mention iOS. iOS does not allow third-party apps to send or read SMS programmatically; the usual alternative is iMessage/Shortcuts automation, which is not a gateway and is not covered here (U). |

Alternatives were not evaluated in depth; SMSGate was the only one researched this session.

## How `src/smsgate/index.js` maps onto it

- Inbound: `handleWebhook({headers, rawBody})` verifies `X-Signature` over the raw body bytes plus `X-Timestamp` (constant-time, +-300 s by default, `smsGateTimestampSkewSeconds`), then the owner allowlist (`ownerPhones`), then stores job `gate-<envelope id>` **before** returning 200. Duplicate ids are ignored permanently by the store. The envelope `id` is used rather than the content-based `messageId` so that two identical texts a day apart are not merged; this assumes retries reuse the envelope `id` (U).
- STOP/HELP-style keywords are acknowledged and never become jobs (same list as the Twilio path; the phone's carrier, not the app, handles real opt-out).
- Worker: same states (`queued, processing, prepared, sending, sent, failed, budget_exceeded`) and the same atomic `reserveAndMarkSending`, segments from `estimateSmsSegments`. A transport error, timeout or 5xx leaves the job `sending` ("uncertain", never retried). A definite 400/401/403/404/422 marks it `failed` and releases the reservation once. `sent` means the phone accepted the request, not that a carrier delivered it; `sms:sent/delivered/failed` callbacks only add `deliveryState`.
- Outbound requests use `redirect:'error'`, a 15 s timeout, and the URL policy: `https` anywhere, or `http` only to loopback/LAN/`100.64/10` overlay addresses/`.local`; no credentials in the URL. Secrets (password, token, signing key, base64 Basic value) are redacted from status, errors and audit.

## Config keys

`smsGateEnabled`, `smsGateUrl` (e.g. `http://192.168.1.50:8080`), `smsGateUser` + `smsGatePassword` (or `smsGateToken` as Bearer), `smsGateWebhookSecret` (the same value as the app's Signing Key; required), optional `smsGateSendPath`, `smsGateTimestampSkewSeconds`. Shared: `ownerPhones`, `smsDailySegmentLimit`, `smsMaxReplyChars`, `smsMaxInboundChars`.

## Network exposure

Serve the webhook route (`/webhooks/smsgate`) **only on the separate webhook listener bound to the LAN or an overlay network (e.g. Tailscale/WireGuard)**, never the public internet and never the dashboard listener. The phone is the only caller. Because the phone requires HTTPS for webhooks (U for private-IP certificate setup), put a TLS-terminating reverse proxy with a certificate the phone trusts in front of it, or use the project's CA flow from the webhooks page. Keep the phone's local-server port (8080) firewalled from the internet as well.

## Not verifiable without a phone

Real send response body and success status code, duplicate-`id` behaviour, whether retried webhooks keep the same envelope `id` and timestamp, the `/message` versus `/messages` local path on the current app build, certificate setup for a private-IP webhook, behaviour under battery restrictions, carrier-side throttling, and whether the signing key is honoured exactly as documented.

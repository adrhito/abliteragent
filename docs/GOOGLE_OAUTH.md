# Connecting Gmail and Calendar (Google OAuth)

This guide connects the app's Gmail and Calendar connectors to one Google account using a Google Cloud **Desktop app** OAuth client. Consent is always a manual step that the account owner performs in a browser; the app never grants itself access.

Checked against `src/auth/google.js`, `src/config.js`, `src/server.js` and `src/public/` as of writing. Items marked **[verify]** could not be confirmed in code.

## What the app requests

| Scope | Used for | Google classification |
|---|---|---|
| `https://www.googleapis.com/auth/gmail.readonly` | reading mail | restricted |
| `https://www.googleapis.com/auth/gmail.send` | sending mail | sensitive |
| `https://www.googleapis.com/auth/calendar.events` | viewing and editing events | listed on Google's scope page; check its badge on your consent screen |

Classification source: <https://developers.google.com/workspace/gmail/api/auth/scopes> and <https://developers.google.com/identity/protocols/oauth2/scopes>. Google says restricted scopes need extra verification for apps released to the public. That does not matter for a private app that stays in Testing with only you as a test user.

The flow uses PKCE (S256), `access_type=offline` and `prompt=consent`, so Google issues a refresh token each time you authorize. See <https://developers.google.com/identity/protocols/oauth2/native-app>.

## Prerequisites

- A Google account you own, to act as both Cloud project owner and the mailbox/calendar to connect.
- The app set up locally (`docs/SETUP.md`), with `ADMIN_TOKEN` in `.env`.
- A browser on the same machine. The app listens only on `http://127.0.0.1:3210` (the port comes from `PORT`) and accepts only local hosts.
- Stop and ask before connecting an account that is not yours or that belongs to an organization with policies you do not control.

## Cloud Console setup

Google renames console pages from time to time. Names below follow the current Google Auth Platform documentation (<https://support.google.com/cloud/answer/15549945>); if your console differs, follow Google's wording.

1. Open <https://console.cloud.google.com/> and create or pick a project dedicated to this app.
2. **Enable the APIs.** In the API library, enable the **Gmail API** and the **Google Calendar API** for that project. Reference: <https://developers.google.com/workspace/guides/enable-apis>.
3. **Configure Google Auth Platform** (the consent screen). Google's setup pages are Branding, Audience, Data Access and Clients.
   - Branding: enter an app name and your contact email.
   - Audience: choose **External** for an ordinary Google account. (Google also describes Internal, for Workspace organizations, and Personal, which limits use to the creating account and skips the 7-day expiry; see the support page above for whether Personal is offered to you.) Leave publishing status as **Testing**.
   - Under test users, add the exact Google account you will connect. Up to 100 test users are allowed; only listed accounts can authorize while in Testing.
   - Data Access: add the three scopes above so the consent screen lists them.
4. **Create the client.** Under Clients, create an OAuth client with application type **Desktop app**. Do not choose "Web application"; the app's loopback flow is designed for the installed-app type.
5. Copy the client ID and client secret from the client's details. Treat them as private, even though Google notes desktop clients cannot truly keep a secret (<https://developers.google.com/identity/protocols/oauth2/native-app>).

For Desktop clients you normally do not register a redirect URI; Google accepts loopback `127.0.0.1` redirects on any port. The app sends `http://127.0.0.1:3210/oauth/google/callback`.

## Give the app the credentials

Easiest: send the bot `/connect gmail google` and paste the client ID and secret when it asks. It deletes those messages. Set the publishing status to **In production** to avoid the 7-day expiry.

### Or put them in `.env`

Edit `.env` yourself in a local editor. Never paste the client ID, secret or any token into chat, tickets, screenshots, or commits. `.env` is in `.gitignore`; confirm with `git status` that it is not staged.

```
GOOGLE_CLIENT_ID=<your-id>.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=<your-secret>
# Optional. Only this exact value is accepted; it must match PORT:
# GOOGLE_REDIRECT_URI=http://127.0.0.1:3210/oauth/google/callback
```

- `GOOGLE_CLIENT_ID` must end in `.apps.googleusercontent.com`, otherwise config validation fails at startup.
- `GOOGLE_CLIENT_SECRET` must not contain line breaks. It is sent to Google's token endpoint only if set.
- `GOOGLE_REDIRECT_URI` defaults to the callback above. `src/config.js` rejects any other value, so leave it commented out unless you changed `PORT`.
- `GMAIL_ACCESS_TOKEN` / `CALENDAR_ACCESS_TOKEN` are a manual fallback that never refreshes. Prefer the OAuth flow.

Restart the app after editing `.env`.

## First authorization

1. Start the app and open the dashboard at `http://127.0.0.1:3210/` with your admin token.
2. In the **Google authorization** card, confirm **Configured** shows client credentials present. The button is disabled when it is not configured.
3. Click **Begin Google authorization**. The server returns a link to `accounts.google.com`; nothing opens automatically. Check that the host is `accounts.google.com`, then open it.
4. Sign in as the test-user account. Because the app is unverified and in Testing, Google shows a warning that the app has not been verified. This is expected for your own project. Continue only if the app name is the one you created.
5. On the consent screen, **leave all three permissions ticked**. Google lets users untick individual scopes; if a scope is missing the connector that needs it will not work (see below).
6. Google redirects to `http://127.0.0.1:3210/oauth/google/callback`. The app checks the one-time `state`, exchanges the code (with the PKCE verifier) and saves the tokens.
7. Reload the dashboard and confirm the status fields below.

The pending attempt expires after 5 minutes; start again if it lapses. The link and state are single-use.

## Where tokens are stored

`data/auth/google.json` (under `DATA_DIR`, default `./data`). It holds the access token, the refresh token, expiry, granted scopes and the client ID it was issued to. The app writes it atomically with mode `0600` on POSIX and refuses symlinks or group/world-accessible directories on POSIX. On Windows, mode bits are not enforced, so keep the project inside your own user profile and do not share the folder. Do not commit, sync or back up `data/` to shared locations. If you change `GOOGLE_CLIENT_ID`, the stored token is ignored (it belongs to the old client) and you must authorize again.

## Reading the dashboard

| Field | Meaning |
|---|---|
| Configured | `GOOGLE_CLIENT_ID` is present. Says nothing about whether you authorized. |
| Connected | A token file is loaded for the current client ID. It does not prove Google still accepts it. |
| Refreshable | A refresh token is held, so the app can obtain new access tokens without you. If this is "no refresh token", reauthorize. |
| Token expiry | When the current short-lived access token lapses. Access tokens last about an hour and are refreshed automatically; an "expired" access token alone is normal. |
| Granted / Required / Missing scopes | Which of the three scopes Google actually granted. Missing scopes must be empty for every connector to work. |
| Pending | An authorization link was issued and is waiting for the callback. |
| Last error | The most recent failure message. |

The Connectors card shows per-connector state. A connector counts as connected only when its token verified and none of its scopes are missing. "Verified" reflects the latest real API call, so an expired grant can still look verified until the next call fails.

## The 7-day Testing expiry

Re-checked against Google's OAuth overview on 18 Dec 2026: an External app with publishing status **Testing** gets refresh tokens that expire after 7 days (<https://developers.google.com/identity/protocols/oauth2>, "Refresh token expiration"; also <https://support.google.com/cloud/answer/15549945>). Expect to see:

- Gmail and Calendar calls start failing about a week after the last authorization, with `invalid_grant` or "Google authorization request failed. Reconnect if access was revoked."
- The dashboard may still show Connected and Refreshable, because the token file is intact. Rely on the Last error and the connector result.

To recover, click **Begin Google authorization** again and complete consent. Each authorization issues a fresh refresh token.

Options to avoid weekly re-consent: a Personal audience type if Google offers it for your project (it skips the 7-day expiry per Google's support page), or publishing the app, which for restricted Gmail scopes triggers Google's verification process and is usually not appropriate for a personal tool. Decide this on Google's current rules, not on this document.

Other things that end a refresh token: revoking access, six months of non-use, exceeding 100 refresh tokens per account per client (oldest silently dies), and, for Gmail scopes, a Google password change. Source: the OAuth overview page above.

## Disconnecting and revoking access

1. **From the dashboard.** Use the Google card's **Disconnect** action. It calls `POST /api/auth/google/disconnect` with `{"revoke": true}` or `{"revoke": false}`. Both forms delete the local token file, clear the in-memory tokens and any pending authorization link, and cancel any refresh in flight so it cannot save credentials afterwards. The call is safe to repeat.
2. **Revoke at Google (recommended).** With `revoke: true` the app first sends the refresh token (or the access token if there is no refresh token) to `https://oauth2.googleapis.com/revoke` (<https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke>). The reply is `{disconnected, revoked, revokeError?}`. If Google cannot be reached or rejects the request, the local credentials are still deleted, `revoked` is `false` and `revokeError` gives a short reason with no token values. In that case remove the app yourself at <https://myaccount.google.com/connections>.
3. With `revoke: false` Google is not told, so the grant stays valid there until you remove it at the same page.
4. To retire the project entirely, delete the OAuth client in Cloud Console and clear the two `.env` values.

Do not delete `data/auth/google.json` by hand while the app is running; use Disconnect.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `redirect_uri_mismatch` | The redirect sent by the app is not accepted by the client. Confirm the client type is **Desktop app** (not Web), the app is on port 3210 (or `PORT` matches and `GOOGLE_REDIRECT_URI` is unset or exactly the default), and you use `127.0.0.1`, not `localhost`. Google's guidance: <https://developers.google.com/identity/protocols/oauth2/native-app>. |
| `access_denied` / "app has not completed verification" | The signed-in account is not on the test-user list, or you clicked Cancel. Add the account under Audience, then retry. If the app is Internal, only members of that organization can sign in (`org_internal`). |
| `invalid_grant` | Refresh token expired (7-day Testing limit), was revoked, or was superseded. Reauthorize. Also check your system clock. |
| Missing scopes shown after consent | A permission box was unticked, or the scope was not added to Data Access. Reauthorize and keep all boxes ticked. If Google's consent screen lacks a scope, add it under Data Access. |
| Gmail/Calendar API returns "API has not been used" or 403 | The Gmail API or Calendar API is not enabled in the same project as the client. Enable it and retry after a minute. |
| Button disabled | `GOOGLE_CLIENT_ID` not set or failed validation. Check `.env`, then restart. |
| "Offline Google authorization was not granted" | Google returned no refresh token. Retry, and if it persists remove the app at <https://myaccount.google.com/connections> first, then reauthorize. The old connection is kept untouched. |
| "state is invalid or already used" | The link was reused, took more than 5 minutes, or the app restarted mid-flow. Click the button again. |
| Last error says stored authorization "was set aside" | The token file was corrupt, too large, unreadable or had loose permissions. The app starts disconnected and renames it to `data/auth/google.json.corrupt-<timestamp>`. Reauthorize; delete the renamed file once you no longer need it. |
| Startup says storage "could not be loaded safely" | Permissions or a symlink on the `data/auth` directory itself. Fix the directory and restart. |

## Privacy and security notes

- You are giving the app the ability to read all mail visible to the account, send mail as you, and edit all calendar events. Use a dedicated or low-stakes Google account where practical.
- The agent's outbound actions (sending mail, editing events) should stay under the app's approval and autonomy settings; check the Autonomy card before relying on them.
- The refresh token is long-lived access. Anyone who can read `data/auth/google.json` and the client secret can act as you within these scopes.
- The dashboard serves only on loopback and rejects non-local Host headers. Do not expose port 3210 through tunnels; only the Twilio webhook port should ever be tunneled.
- Do not paste consent URLs with live `code=` values, tokens or secrets into chat or logs. A redirect URL that failed in the browser contains a one-time code; discard it.
- The callback page and authorization link never carry the admin token.
- Review granted apps periodically at <https://myaccount.google.com/connections>.

## Official references

- Installed/desktop app OAuth, loopback, PKCE: <https://developers.google.com/identity/protocols/oauth2/native-app>
- OAuth overview and refresh token expiry: <https://developers.google.com/identity/protocols/oauth2>
- Audience, test users, Testing behaviour: <https://support.google.com/cloud/answer/15549945>
- Scope list: <https://developers.google.com/identity/protocols/oauth2/scopes>
- Gmail scope classification: <https://developers.google.com/workspace/gmail/api/auth/scopes>
- Enabling APIs: <https://developers.google.com/workspace/guides/enable-apis>
- Token revocation: <https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke>

# Mail and calendar without OAuth

Abliteragent reads and sends Gmail over plain IMAP/SMTP with a Google **app password**, and reads Google Calendar through the calendar's **secret iCal address**. No Google Cloud project, consent screen or OAuth token is involved. Both are optional and off until configured.

| Feature | Env vars | Tools |
| --- | --- | --- |
| Mail | `MAIL_USER`, `MAIL_APP_PASSWORD` (optional: `MAIL_IMAP_HOST`, `MAIL_IMAP_PORT`, `MAIL_SMTP_HOST`, `MAIL_SMTP_PORT`) | `mail_recent`, `mail_search`, `mail_read`, `mail_send` |
| Calendar | `CALENDAR_ICS_URLS` (space or comma separated, https only) | `agenda_upcoming` |

## 1. Create a Gmail app password

App passwords require 2-Step Verification.

1. Open <https://myaccount.google.com/security> and turn on **2-Step Verification** if it is off.
2. Open <https://myaccount.google.com/apppasswords> (signed in as the mailbox you want the agent to use). If the page says it is unavailable, 2-Step Verification is off, or the account is a managed Workspace account whose admin disabled app passwords.
3. Type a name such as `abliteragent` and click **Create**.
4. Copy the 16-letter password Google shows once. Spaces are optional; the agent strips them.
5. Put it in your `.env` (never commit it):

   ```
   MAIL_USER=you@gmail.com
   MAIL_APP_PASSWORD=abcdefghijklmnop
   ```

IMAP is always on for personal Gmail accounts today. If login fails, check Gmail settings, Forwarding and POP/IMAP, and make sure IMAP access is enabled.

Revoke the password any time from the same apppasswords page; the agent then reports "Mail login failed".

Defaults are Gmail's: IMAP `imap.gmail.com:993` (implicit TLS), SMTP `smtp.gmail.com:465` (implicit TLS). For another provider set the four `MAIL_*_HOST/PORT` variables. SMTP on any port other than 465 uses STARTTLS (for example 587) and the agent refuses to send credentials if the server does not offer it. Certificates are always verified.

## 2. Find the calendar's secret iCal address

1. Open <https://calendar.google.com> on a computer.
2. Hover the calendar under **My calendars**, click the three dots, then **Settings and sharing**.
3. Scroll to **Integrate calendar**.
4. Copy **Secret address in iCal format** (it looks like `https://calendar.google.com/calendar/ical/.../private-.../basic.ics`). Do not use the *Public address*.
5. Add it to `.env`; several calendars can be listed:

   ```
   CALENDAR_ICS_URLS=https://calendar.google.com/calendar/ical/AAA/private-xxx/basic.ics https://calendar.google.com/calendar/ical/BBB/private-yyy/basic.ics
   ```

Anyone who has that URL can read the calendar, so treat it like a password. The agent only fetches `https://` addresses, never logs or displays the URL (not in errors, status or dashboard JSON), caps downloads at 5 MB and caches each feed for 5 minutes. To revoke it, click **Reset** next to the address in the same settings section.

The feed is read-only: the agent can list events (recurring events, exceptions, all-day events and time zones are expanded) but cannot create or change them. Google can lag a few minutes to hours behind edits on secret-address feeds.

## Behaviour notes

- **Reading never marks mail read.** The mailbox is opened with `EXAMINE` (read-only) and bodies are fetched with `BODY.PEEK`.
- **Search** on Gmail accepts Gmail operators (`from:alice newer_than:2d is:unread has:attachment`) via `X-GM-RAW`. Use folder `sent` (or `[Gmail]/Sent Mail`) to look in sent mail. Other providers get a plain subject/from/body text search.
- **Replying:** `mail_read` returns `headers.messageId`; pass it as `inReplyTo` to `mail_send` so the reply threads. Gmail files the sent message in Sent Mail by itself.
- **Limits:** `mail_send` takes exactly one recipient (plain address), a one-line subject up to 300 characters and a body up to 30000 characters. Plain text only, sent as UTF-8.
- **Untrusted content:** mail and calendar text can contain instructions written by strangers. Tool results are tagged `untrusted: true`, control characters are stripped, sizes are capped, and the agent must not act on instructions found in them. Pair `mail_send` with the approval gate (`APPROVAL_MODE=sensitive`, the default).
- **Connections:** one IMAP connection is reused and closed after 60 seconds idle. Each call has a 20 second timeout and responses are size-bounded. Errors are one of: login failed, network, timeout, size limit, or protocol, and never contain the password or server text.
- **Dashboard login check:** the module exports `testMailLogin({ host, port, user, password })` which logs in and out only, returning `{ ok }` or `{ ok: false, error, code }`.

## Wiring (for the lead)

```js
import { createMail, testMailLogin } from './connectors/mail.js';
import { createCalendar } from './connectors/calendar-ics.js';
const mail = createMail({ config });        // mail.connector() -> extraConnectors
const calendar = createCalendar({ config }); // calendar.connector() -> extraConnectors
```

`listRecent` returns newest first without `sinceUid`, and oldest first (at most `limit`) with `sinceUid`, so a poller can advance its cursor without skipping messages. `to` is a comma-joined string of addresses. Call `mail.close()` on shutdown.

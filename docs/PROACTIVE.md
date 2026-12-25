# Proactive mode: the agent messages you first

The proactive engine (`src/proactive.js`, with inbox scoring in `src/triage.js`) checks your calendar and mailbox once a minute and sends you a message when something deserves it. It uses Telegram (or SMS) through the shared `notify` function. It works with plain rules; a local model is optional and only refines the result.

## What it watches

**Calendar heads-up.** You get a message 30 minutes before each timed event. Events whose title mentions interview, flight, boarding, exam, deadline, appointment, doctor, dentist, court, surgery, presentation or demo also get a notice one day before and two hours before. Each event gets each notice only once, even across restarts. All-day events are left to the briefing.

**Inbox triage.** Every new unread message is scored from 0 to 3:

- **3, act now:** security alert, failed payment, flight change or cancellation. Sent immediately, even in quiet hours, but only from a **trusted sender** (see below). Unknown senders max out at 2.
- **2, needs attention today:** interview, job offer, recruiter, deadline or past-due notice, invoice due, delivery problem, a real person asking you a question or asking for a reply. Sent outside quiet hours.
- **1 or 0:** goes into the daily briefing, or is ignored. Newsletters, `List-Unsubscribe` mail, no-reply senders, promotions and bulk mail are pushed down.

If a local model is connected, it can lower a score, raise it by one step, and rewrite the reason. It can never make a message urgent on its own, and anything it returns that is not strict JSON is ignored.

**Daily briefing** at `BRIEFING_TIME` (in `TIMEZONE`): today's agenda, tomorrow's first event, important unread mail, follow-ups and goals that are due. If there is nothing to say, no message is sent (in chatty mode you get a short "nothing today" note). If the engine was down and misses the time by more than four hours, that day's briefing is skipped.

**Follow-ups.** A message from a real person that you have not read for more than two days gets one nudge. Chatty mode adds an evening wrap-up (20:00) and a daily goal check-in (13:00).

**Trusted sender.** Urgency 3 needs one of: the address is in `config.trustedSenders`; you wrote to it (sent folder) or replied to it (\Answered) in the last 90 days; or the message has an `Authentication-Results` DKIM/SPF pass aligned with the sender's domain *and* that domain is already known (an address at that domain is in your contacts, or it is in `config.trustedDomains`). Free-mail domains (gmail.com and similar) never count as a domain signal, and mail you merely received never counts as history.

## Modes (`PROACTIVE_MODE`)

| Mode | What you get |
| --- | --- |
| `off` | Nothing. |
| `minimal` | Urgent mail (score 3) and the 30-minute calendar heads-up only. No briefing, no follow-ups. |
| `balanced` (default) | Everything above except the chatty extras. |
| `chatty` | Balanced, plus evening wrap-up, goal check-ins and a short briefing note on empty days. |

## Quiet hours and limits

- `QUIET_HOURS` (default `23:00-07:00`, can cross midnight, or `off`): non-urgent items are held, not dropped. When quiet hours end they arrive as one combined message. Calendar heads-ups for events that have already started are discarded instead. Score-3 mail from trusted senders and briefings are not held.
- At most 6 notifications per hour (`config.proactiveRateLimit` changes this). Extras are held and sent together in a single digest once the limit allows.
- Urgent mail has its own hard cap of 3 per hour, even in quiet hours; further urgent items are queued like normal ones.
- At most 2 mail notifications per sender address per day; the rest stay in the briefing only.
- SMS fallback (the notifier's `urgent` flag) is only used for urgency 3 from a trusted sender.

## What is safe about it

Mail is treated as untrusted. A notification shows the sender's **address** (the display name only next to it, and dropped if it looks like an address or link), the subject and a snippet of at most 160 characters. Zero-width and bidi characters are removed, and links never appear: every URL, markdown link and bare domain is replaced by the domain in brackets, like `[example.com]`. Unknown senders are marked "(unverified sender)". Notifications are sent with `plain: true`. The engine never follows instructions found in a message, and the model prompt marks the message as data. Errors shown in `status()` have addresses, URLs, long tokens and the mail password removed.

## First run and restarts

State lives in `data/proactive-state.json` (written atomically, private permissions). On the first run, only mail from the last 24 hours is considered; older mail is quietly marked as seen so you are not flooded. A corrupt state file is moved aside (`.corrupt-<time>`) and the engine starts fresh. Failed deliveries are retried on the next minute, up to three times.

## For developers

```js
const proactive = createProactive({ config, store, mail, calendar, notify, classify, goals });
proactive.start();            // 1-minute unref'd timer, first tick immediately
await proactive.tick();       // safe to call any time; concurrent calls share one run
await proactive.triggerBriefing();
proactive.status();           // mode, last runs, counts, held, next briefing, redacted last error
proactive.stop();
```

`mail` and `calendar` are optional and may be late-bound proxies (or getter functions): they are resolved and `configured` is re-checked on every tick, so connecting Gmail or a calendar at runtime starts the watcher without a restart. Pass the proxies themselves, not `mail?.configured ? mail : null`. One with `configured === false` is skipped. `notify(text, { urgent, kind })` should resolve to `false` (or throw) when delivery failed. `kind` is one of `mail`, `calendar`, `briefing`, `followup`, `wrapup`, `goal`, `digest`. Optional config keys: `calendarLeadMinutes`, `proactiveRateLimit`, `wrapupTime`, `goalCheckTime`, `trustedSenders`, `trustedDomains` (arrays or comma-separated).

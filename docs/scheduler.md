# Reminder scheduler (`src/scheduler.js`)

Standalone, durable reminders. No dependencies beyond Node. Not yet wired into the server.

## Interface

```js
const s = await createScheduler({ dataDir, now = Date.now, timezone = 'UTC' });
s.loadError            // string|null: set when reminders.json was corrupt (quarantined as reminders.json.corrupt-<ts>)
await s.create({ text, dueAt | inMinutes | local (+timezone), conversationId?, channel: 'console'|'sms' })
s.list({ status })     // pending|delivering|delivered|failed|cancelled|all
await s.cancel(id)     // pending only
s.due()                // pending and dueAt <= now
s.stuck()              // 'delivering' reminders needing operator reconciliation
await s.markDelivering(id) / markDelivered(id) / markFailed(id, error)
await s.tick({ deliver }) // -> { delivered, failed, stuck, skipped }
s.tools()              // { definitions, handlers, execute(name, args, { conversationId }) }
```

Tools: `reminder_create` (`text`, `in_minutes` | `due_at` | `local_datetime` + `timezone`, `channel`), `reminder_list`, `reminder_cancel`. Schemas use `additionalProperties: false`; `execute` rejects unknown, missing, or mistyped arguments.

## Behavior

- Storage: `<dataDir>/reminders.json`, written to a temp file (mode 0600, fsync) then renamed.
- Limits: 200 pending, text 1-500 chars, due within 366 days, not more than 60 s in the past.
- `dueAt` strings need an explicit offset or `Z`. Wall-clock times go through `local` with an IANA timezone (default: the scheduler's). Times that fall in a DST gap or overlap are rejected, not guessed.

## At-most-once delivery

`tick` writes status `delivering` to disk **before** calling `deliver(reminder)`. After the callback it records `delivered`, or `failed` if it threw. A crash in between leaves `delivering`; that reminder is never retried automatically and never returned by `due()`. `stuck()` lists them (and `tick` reports their ids). The operator checks whether the message arrived, then calls `markDelivered(id)` or `markFailed(id, 'reason')`. A failed reminder is not retried; create a new one.

## SMS cost and integration hook (for the lead)

Every SMS reminder consumes the outgoing SMS segment budget (see `docs/sms-costs.md`). The scheduler does not touch the budget. The server's `deliver` callback must go through the existing atomic budget reservation in `src/sms/index.js` / `src/store.js` for `channel: 'sms'`:

```js
deliver: async r => {
  if (r.channel === 'sms') await sendSmsWithBudget(r.text);  // reserve budget atomically, then send; throw if over budget
  else console.log(r.text);
}
```

Throwing on budget exhaustion marks the reminder `failed` with the reason, which is safe. Suggested wiring: `setInterval(() => scheduler.tick({ deliver }), 30_000)` with `unref()`, log `scheduler.loadError` and `stuck()` at startup, and merge `scheduler.tools().definitions` and `execute` into the tool registry, passing the current `conversationId`. Require the owner's SMS destination to come from config, never from reminder text.

# Reconciling interrupted SMS jobs

The app never replays jobs left in `processing` or `sending`, because a retry could repeat a tool action or bill twice. `scripts/reconcile.js` lets an operator close them out after checking the provider's delivery log by hand. It never contacts a provider and never reserves budget.

**Stop the server first.** The script opens the store through `createStore`, so it takes the same `store.lock`. If the server (or anything else) holds it, the script exits with code 4 and the lock message. Do not delete `store.lock` to get around this.

## Commands

```
node scripts/reconcile.js --data-dir <dir> list [--show-text]
node scripts/reconcile.js --data-dir <dir> resolve <jobId> --as sent|not-sent|abandoned --note "..." [--release-budget] [--yes]
```

- `list` shows id, status, createdAt, segments and error for `processing`, `sending`, `prepared` and `budget_exceeded` jobs. Phone numbers, message bodies and responses appear only with `--show-text`.
- `resolve` is a dry run unless `--yes` is given. It only accepts jobs in `processing`, `sending`, `budget_exceeded`, or `prepared` with an error. Anything else is refused (exit 1).
- `--as sent` sets status `sent`. `--as not-sent` and `--as abandoned` set `failed`. The job also gets `reconciledAs`, `reconciledAt` and `reconcileNote`, and an `sms_reconciled` audit event carries the note.
- Exit codes: 0 ok, 1 refused or not found, 2 usage error, 3 missing store method, 4 store locked or unreadable.

## Budget release (`--release-budget`, `not-sent` only)

Needs a store primitive that does not exist yet. The script checks for it and exits 3 without changing anything if it is missing.

**Lead must add to `src/store.js`:**

```js
releaseSmsReservation({ jobId }) // one mutate() call
// job missing                      -> throw 'SMS job not found.'
// no reservedDate or reservedSegments < 1 -> return 'no_reservation'
// job.reservationReleased          -> return 'already_released'
// else usage[reservedDate] = Math.max(0, usage[reservedDate] - reservedSegments);
//      job.reservationReleased = true; return 'released'
```

Doing it in a single mutation makes it atomic and idempotent. The script calls it first, then updates the job status, so a crash between the two can be repeated safely. Note `JOB_STATUSES` and `updateSms` already allow the extra fields the script writes.

## Limits

Without a `getSmsJob(id)` store method, the script finds a job through `recentJobs(100)`, so only the 100 newest jobs can be resolved. Adding `getSmsJob` removes that limit; the script uses it when present.

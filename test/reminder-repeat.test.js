import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { parseReminder } from '../src/reminder-intent.js';
import { createScheduler } from '../src/scheduler.js';

const options = { timezone: 'UTC', now: Date.parse('2026-12-24T10:00:00Z') }; // a Thursday
const parsed = text => parseReminder(text, options).args;

test('dates and repeats are understood', () => {
  assert.equal(parsed('remind me on January 5 to renew the lease').local_datetime, '2027-01-05T09:00');
  assert.equal(parsed('remind me on the 28th at 3 to pay rent').local_datetime, '2026-12-28T15:00');
  assert.deepEqual(parsed('remind me every day at 9 to drink water'), { text: 'drink water', local_datetime: '2026-12-25T09:00', repeat: 'daily' });
  assert.deepEqual(parsed('remind me every monday at 5pm to take out trash'), { text: 'take out trash', local_datetime: '2026-12-28T17:00', repeat: 'weekly' });
  assert.equal(parsed('remind me every thursday at 8pm to call dad').local_datetime, '2026-12-24T20:00');
  assert.equal(parsed('remind me every weekday at 8am to stretch').local_datetime, '2026-12-25T08:00');
  assert.equal(parsed('remind me every night to lock up').local_datetime, '2026-12-24T21:00');
  assert.match(parseReminder('remind me every 2 hours to stand', options).ask, /daily, on weekdays/);
  assert.match(parseReminder('remind me on february 30 to x', options).ask, /does not exist/);
});

test('a repeating reminder comes back after it is delivered, and cancelling ends it', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'abl-repeat-'));
  let clock = Date.parse('2026-12-24T10:00:00Z');
  const scheduler = await createScheduler({ dataDir, now: () => clock, timezone: 'UTC' });
  try {
    await scheduler.create({ text: 'stretch', local: '2026-12-25T08:00', repeat: 'weekdays', channel: 'telegram' });
    clock = Date.parse('2026-12-25T08:00:30Z'); // Friday
    const sent = [];
    await scheduler.tick({ deliver: async r => sent.push(r.text) });
    const [next] = scheduler.list({ status: 'pending' });
    assert.deepEqual([sent, next.dueAt, next.repeat], [['stretch'], '2026-12-28T08:00:00.000Z', 'weekdays']);
    await scheduler.cancel(next.id);
    assert.equal(scheduler.list({ status: 'pending' }).length, 0);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

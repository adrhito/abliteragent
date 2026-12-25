import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScheduler, localToEpoch } from '../src/scheduler.js';

const T0 = Date.parse('2026-06-01T12:00:00Z');
async function setup(t, clock = { t: T0 }) {
  const dir = await mkdtemp(join(tmpdir(), 'sched-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const open = () => createScheduler({ dataDir: dir, now: () => clock.t, timezone: 'America/New_York' });
  return { dir, clock, open, s: await open() };
}

test('persists across reopen and leaves no temp files', async t => {
  const { s, open, dir } = await setup(t);
  const r = await s.create({ text: 'call mom', inMinutes: 10 });
  const s2 = await open();
  assert.equal(s2.loadError, null);
  assert.deepEqual(s2.list({ status: 'pending' }), [r]);
  assert.deepEqual((await readdir(dir)).sort(), ['reminders.json']);
});

test('corrupt file is quarantined and reported', async t => {
  const { s, dir, open } = await setup(t);
  await s.create({ text: 'x', inMinutes: 5 });
  await writeFile(join(dir, 'reminders.json'), '{not json');
  const s2 = await open();
  assert.match(s2.loadError, /quarantined/);
  assert.equal(s2.list().length, 0);
  assert.ok((await readdir(dir)).some(f => f.startsWith('reminders.json.corrupt-')));
  await s2.create({ text: 'y', inMinutes: 5 });
  assert.equal(JSON.parse(await readFile(join(dir, 'reminders.json'), 'utf8')).reminders.length, 1);
});

test('structurally invalid file is quarantined too', async t => {
  const { dir, open } = await setup(t);
  await writeFile(join(dir, 'reminders.json'), JSON.stringify({ version: 1, reminders: [{ id: 'a' }] }));
  assert.match((await open()).loadError, /quarantined/);
});

test('due, tick delivers once, failures are recorded not retried', async t => {
  const { s, clock } = await setup(t);
  const a = await s.create({ text: 'a', inMinutes: 1 });
  const b = await s.create({ text: 'b', inMinutes: 2 });
  assert.deepEqual(s.due(), []);
  clock.t += 3 * 60_000;
  const order = [];
  const res = await s.tick({ deliver: async r => { order.push(r.id); if (r.id === b.id) throw new Error('boom'); } });
  assert.deepEqual(order, [a.id, b.id]);
  assert.deepEqual(res.delivered, [a.id]);
  assert.deepEqual(res.failed, [b.id]);
  assert.equal(s.list({ status: 'failed' })[0].error, 'boom');
  let calls = 0;
  await s.tick({ deliver: async () => { calls++; } });
  assert.equal(calls, 0);
});

test('crash during delivery never re-sends; surfaced as stuck', async t => {
  const { s, clock, open } = await setup(t);
  const r = await s.create({ text: 'a', inMinutes: 1 });
  clock.t += 120_000;
  let sends = 0;
  // simulate crash: deliver is called, process "dies" before markDelivered (state persisted as delivering)
  await s.markDelivering(r.id);
  sends++;
  const s2 = await open();
  assert.deepEqual(s2.due(), []);
  assert.equal(s2.stuck()[0].id, r.id);
  const res = await s2.tick({ deliver: async () => { sends++; } });
  assert.equal(sends, 1);
  assert.deepEqual(res.stuck, [r.id]);
  await assert.rejects(s2.markDelivering(r.id));
  await s2.markDelivered(r.id);
  assert.equal(s2.stuck().length, 0);
});

test('delivering is persisted before deliver runs', async t => {
  const { s, clock, open, dir } = await setup(t);
  await s.create({ text: 'a', inMinutes: 1 });
  clock.t += 120_000;
  await s.tick({ deliver: async () => {
    const onDisk = JSON.parse(await readFile(join(dir, 'reminders.json'), 'utf8'));
    assert.equal(onDisk.reminders[0].status, 'delivering');
  } });
  assert.equal((await open()).list({ status: 'delivered' }).length, 1);
});

test('concurrent tick is skipped', async t => {
  const { s, clock } = await setup(t);
  await s.create({ text: 'a', inMinutes: 1 });
  clock.t += 120_000;
  let release; const gate = new Promise(r => { release = r; });
  const first = s.tick({ deliver: () => gate });
  await new Promise(r => setTimeout(r, 10));
  assert.equal((await s.tick({ deliver: async () => assert.fail('no') })).skipped, true);
  release(); await first;
});

test('cancel', async t => {
  const { s, clock } = await setup(t);
  const r = await s.create({ text: 'a', inMinutes: 1 });
  assert.equal((await s.cancel(r.id)).status, 'cancelled');
  await assert.rejects(s.cancel(r.id), /Cannot cancel/);
  await assert.rejects(s.cancel('nope'), /not found/);
  clock.t += 120_000;
  assert.deepEqual(s.due(), []);
});

test('limits', async t => {
  const { s } = await setup(t);
  await assert.rejects(s.create({ text: '  ', inMinutes: 1 }), /required/);
  await assert.rejects(s.create({ text: 'x'.repeat(501), inMinutes: 1 }), /exceeds/);
  await assert.rejects(s.create({ text: 'x', dueAt: T0 - 61_000 }), /past/);
  assert.equal((await s.create({ text: 'x', dueAt: T0 - 30_000 })).status, 'pending');
  await assert.rejects(s.create({ text: 'x', inMinutes: 367 * 1440 }), /days away/);
  await s.create({ text: 'x', inMinutes: 365 * 1440 });
  await assert.rejects(s.create({ text: 'x' }), /exactly one/);
  await assert.rejects(s.create({ text: 'x', inMinutes: 1, dueAt: T0 }), /exactly one/);
  await assert.rejects(s.create({ text: 'x', dueAt: '2026-06-02T10:00:00' }), /explicit offset/);
  await assert.rejects(s.create({ text: 'x', inMinutes: 1, channel: 'email' }), /channel/);
});

test('max 200 pending', async t => {
  const { s } = await setup(t);
  for (let i = 0; i < 200; i++) await s.create({ text: `r${i}`, inMinutes: 5 });
  await assert.rejects(s.create({ text: 'one more', inMinutes: 5 }), /Too many/);
});

test('timezone and DST edges', () => {
  const ny = 'America/New_York';
  assert.equal(new Date(localToEpoch('2026-06-01T09:00', ny)).toISOString(), '2026-06-01T13:00:00.000Z');
  assert.equal(new Date(localToEpoch('2026-01-15T09:00', ny)).toISOString(), '2026-01-15T14:00:00.000Z');
  assert.throws(() => localToEpoch('2026-03-08T02:30', ny), /does not exist/);
  assert.throws(() => localToEpoch('2026-11-01T01:30', ny), /ambiguous/);
  assert.equal(new Date(localToEpoch('2026-11-01T03:00', ny)).toISOString(), '2026-11-01T08:00:00.000Z');
  assert.equal(new Date(localToEpoch('2026-03-08T03:00', ny)).toISOString(), '2026-03-08T07:00:00.000Z');
  assert.equal(new Date(localToEpoch('2026-06-01T09:00', 'Asia/Kolkata')).toISOString(), '2026-06-01T03:30:00.000Z');
  assert.throws(() => localToEpoch('2026-02-30T09:00', ny), /Invalid/);
  assert.throws(() => localToEpoch('2026-06-01T25:00', ny), /Invalid/);
  assert.throws(() => localToEpoch('2026-06-01T09:00Z', ny), /Invalid/);
  assert.throws(() => localToEpoch('2026-06-01T09:00', 'Mars/Base'), /timezone/);
});

test('create with local datetime uses default and explicit timezone', async t => {
  const { s } = await setup(t);
  assert.equal((await s.create({ text: 'a', local: '2026-06-02T09:00' })).dueAt, '2026-06-02T13:00:00.000Z');
  assert.equal((await s.create({ text: 'a', local: '2026-06-02T09:00', timezone: 'UTC' })).dueAt, '2026-06-02T09:00:00.000Z');
});

test('tool schemas are strict and handlers work', async t => {
  const { s } = await setup(t);
  const tools = s.tools();
  assert.deepEqual(tools.definitions.map(d => d.function.name), ['reminder_create', 'reminder_list', 'reminder_cancel']);
  for (const d of tools.definitions) {
    assert.equal(d.type, 'function');
    assert.equal(d.function.parameters.additionalProperties, false);
    for (const k of d.function.parameters.required) assert.ok(k in d.function.parameters.properties);
  }
  const { reminder } = await tools.execute('reminder_create', { text: 'tea', in_minutes: 5, channel: 'sms' }, { conversationId: 'c1' });
  assert.equal(reminder.conversationId, 'c1');
  assert.equal(reminder.channel, 'sms');
  assert.equal((await tools.execute('reminder_list', {})).reminders.length, 1);
  await assert.rejects(tools.execute('reminder_create', { text: 'x', in_minutes: 1, extra: 1 }), /Unknown tool argument/);
  await assert.rejects(tools.execute('reminder_create', { in_minutes: 1 }), /Missing/);
  await assert.rejects(tools.execute('reminder_create', { text: 'x', in_minutes: '5' }), /expected number/);
  await assert.rejects(tools.execute('reminder_create', { text: 'x', in_minutes: 1, channel: 'fax' }), /Invalid channel/);
  await assert.rejects(tools.execute('nope', {}), /Unknown tool/);
  await assert.rejects(tools.execute('reminder_list', []), /plain object/);
  assert.equal((await tools.execute('reminder_cancel', { id: reminder.id })).reminder.status, 'cancelled');
});

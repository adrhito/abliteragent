import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtemp, rm, writeFile, readFile, readdir, mkdir, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createOrders } from '../src/orders.js';
import { createScheduler, localToEpoch } from '../src/scheduler.js';
import { createModels, createVault } from '../src/models.js';
import { createRemote } from '../src/connectors/remote.js';
import { createGui, createQwenParser } from '../src/connectors/gui.js';
import { createTelegram, chunkText } from '../src/telegram/index.js';
import { createWorker } from '../worker/server.js';
import { run as reconcileRun, main as reconcileMain } from '../scripts/reconcile.js';
import { createStore } from '../src/store.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const dirs = [];
after(async () => { delete process.env.FC2_KEY; for (const d of dirs) await rm(d, { recursive: true, force: true }); });
async function tempDir() { const d = await mkdtemp(path.join(tmpdir(), 'abl-fc2-')); dirs.push(d); return d; }
const clock = start => { let t = start; const now = () => t; now.set = v => { t = v; }; now.add = v => { t += v; }; return now; };
const exists = f => readFile(f).then(() => true, () => false);
const until = async (cond, ms = 3000) => { const end = Date.now() + ms; while (!(await cond())) { if (Date.now() > end) throw new Error('timeout'); await sleep(5); } };
// Make `file` unwritable (a non-empty directory sits where the file must be renamed to).
async function breakFile(file) { await rename(file, `${file}.bak`).catch(() => {}); await mkdir(file, { recursive: true }); await writeFile(path.join(file, 'x'), '1'); }
async function fixFile(file) { await rm(file, { recursive: true, force: true }); await rename(`${file}.bak`, file).catch(() => {}); }
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

/* ================================ ORDERS ================================ */
const NOON = new Date(2026, 5, 15, 12, 0, 0).getTime();
const OC = (extra = {}) => ({ ordersPerOrderLimitUsd: 50, ordersDailyLimitUsd: 100, ...extra });
const A = (extra = {}) => ({ merchant: 'shop.com', amountUsd: 10, description: 'thing', ...extra });
const quarantined = async (dir, prefix) => (await readdir(dir)).filter(n => n.startsWith(prefix));

const CORRUPT = {
  truncated: '{"version":1,"orders":[{"id":"a"',
  empty: '',
  nullDoc: 'null',
  arrayRoot: '[]',
  wrongVersion: '{"version":2,"orders":[]}',
  negativeCents: JSON.stringify({ version: 1, orders: [{ id: 'a', status: 'authorized', merchant: 'm', cents: -5, authorizedAt: 1, updatedAt: 1 }] }),
  badStatus: JSON.stringify({ version: 1, orders: [{ id: 'a', status: 'bogus', merchant: 'm', cents: 5, authorizedAt: 1, updatedAt: 1 }] }),
  dupIds: JSON.stringify({ version: 1, orders: [1, 2].map(() => ({ id: 'a', status: 'authorized', merchant: 'm', cents: 5, authorizedAt: 1, updatedAt: 1 })) }),
  bom: '\ufeff{"version":1,"orders":[]}',
};
for (const [name, content] of Object.entries(CORRUPT)) {
  test(`orders: corrupt file (${name}) is quarantined byte-for-byte, reported, and purchases are blocked`, async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, 'orders.json'), content);
    const o = await createOrders({ dataDir: dir, config: OC() });
    assert.match(o.loadError, /unreadable/);
    const q = await quarantined(dir, 'orders.json.corrupt-');
    assert.equal(q.length, 1);
    assert.equal(await readFile(path.join(dir, q[0]), 'utf8'), content);
    await assert.rejects(o.authorize(A()), /blocked/);
    assert.equal(o.totals().count, 0);
    assert.equal(await readFile(path.join(dir, q[0]), 'utf8'), content);
  });
}
test('orders: binary garbage file is quarantined unchanged', async () => {
  const dir = await tempDir();
  const bytes = Buffer.from([0, 255, 254, 1, 2, 3, 200, 201]);
  await writeFile(path.join(dir, 'orders.json'), bytes);
  const o = await createOrders({ dataDir: dir, config: OC() });
  assert.ok(o.loadError);
  const q = await quarantined(dir, 'orders.json.corrupt-');
  assert.deepEqual(await readFile(path.join(dir, q[0])), bytes);
  await assert.rejects(o.authorize(A()), /blocked/);
});
test('orders: a corrupt ledger must not reopen today\'s daily budget (fail closed)', async () => {
  const dir = await tempDir();
  const o1 = await createOrders({ dataDir: dir, now: () => NOON, config: OC() });
  await o1.authorize(A({ amountUsd: 45, merchant: 'a.com' }));
  await o1.authorize(A({ amountUsd: 45, merchant: 'b.com' }));
  const text = await readFile(o1.file, 'utf8');
  await writeFile(o1.file, text.slice(0, text.length / 2));
  const o2 = await createOrders({ dataDir: dir, now: () => NOON, config: OC() });
  assert.ok(o2.loadError);
  await assert.rejects(o2.authorize(A({ amountUsd: 45, merchant: 'c.com' })));
});
test('orders: reservation survives a crash after authorize; idempotency key survives restart; stray tmp files ignored', async () => {
  const dir = await tempDir();
  const o1 = await createOrders({ dataDir: dir, now: () => NOON, config: OC({ ordersPerOrderLimitUsd: 100 }) });
  const first = await o1.authorize(A({ amountUsd: 60, key: 'k1' }));
  await writeFile(path.join(dir, 'orders.json.deadbeef.tmp'), '{"version":1,"orde');
  const o2 = await createOrders({ dataDir: dir, now: () => NOON, config: OC({ ordersPerOrderLimitUsd: 100 }) });
  assert.equal(o2.loadError, null);
  assert.equal(o2.status().spentTodayUsd, 60);
  await assert.rejects(o2.authorize(A({ amountUsd: 50, merchant: 'z.com' })), /exceed/);
  assert.equal((await o2.authorize(A({ amountUsd: 60, key: 'k1' }))).id, first.id);
  assert.equal(o2.status().spentTodayUsd, 60);
  await assert.rejects(o2.authorize(A({ amountUsd: 61, key: 'k1' })), /different order/);
});
test('orders: daily limit is inclusive at the boundary', async () => {
  const dir = await tempDir();
  const o = await createOrders({ dataDir: dir, now: () => NOON, config: OC() });
  for (let i = 0; i < 4; i++) await o.authorize(A({ amountUsd: 25 }));
  assert.equal(o.status().spentTodayUsd, 100);
  await assert.rejects(o.authorize(A({ amountUsd: 0.01 })), /exceed/);
});
test('orders: 20 concurrent authorizations cannot overspend; same key concurrently reserves once', async () => {
  const dir = await tempDir();
  const o = await createOrders({ dataDir: dir, now: () => NOON, config: OC() });
  const r = await Promise.allSettled(Array.from({ length: 20 }, () => o.authorize(A({ amountUsd: 30 }))));
  assert.equal(r.filter(x => x.status === 'fulfilled').length, 3);
  await o.flush();
  assert.equal(JSON.parse(await readFile(o.file, 'utf8')).orders.length, 3);
  const dir2 = await tempDir();
  const o2 = await createOrders({ dataDir: dir2, now: () => NOON, config: OC() });
  const ids = await Promise.all(Array.from({ length: 10 }, () => o2.authorize(A({ amountUsd: 30, key: 'same' }))));
  assert.equal(new Set(ids.map(x => x.id)).size, 1);
  assert.equal(o2.status().spentTodayUsd, 30);
});
test('orders: a failed write rolls back and later authorizations work', async () => {
  const dir = await tempDir();
  const o = await createOrders({ dataDir: dir, now: () => NOON, config: OC() });
  await o.authorize(A({ amountUsd: 10 }));
  await breakFile(o.file);
  await assert.rejects(o.authorize(A({ amountUsd: 20 })));
  assert.equal(o.status().spentTodayUsd, 10);
  await fixFile(o.file);
  await o.authorize(A({ amountUsd: 20 }));
  assert.equal(o.status().spentTodayUsd, 30);
});
test('orders: two concurrent failed writes leave no phantom reservation', async () => {
  const dir = await tempDir();
  const o = await createOrders({ dataDir: dir, now: () => NOON, config: OC() });
  await mkdir(o.file, { recursive: true }); await writeFile(path.join(o.file, 'x'), '1');
  const r = await Promise.allSettled([o.authorize(A({ amountUsd: 30 })), o.authorize(A({ amountUsd: 30 }))]);
  assert.deepEqual(r.map(x => x.status), ['rejected', 'rejected']);
  assert.equal(o.status().spentTodayUsd, 0);
});
test('orders: report failure rolls status back', async () => {
  const dir = await tempDir();
  const o = await createOrders({ dataDir: dir, now: () => NOON, config: OC() });
  const a = await o.authorize(A());
  await breakFile(o.file);
  await assert.rejects(o.report({ id: a.id, outcome: 'completed' }));
  assert.equal(o.list()[0].status, 'authorized');
  await fixFile(o.file);
});
test('orders: state machine rejects impossible transitions and failure frees budget', async () => {
  const dir = await tempDir();
  const o = await createOrders({ dataDir: dir, now: () => NOON, config: OC() });
  const a = await o.authorize(A({ amountUsd: 40 }));
  await o.report({ id: a.id, outcome: 'completed' });
  assert.equal((await o.report({ id: a.id, outcome: 'completed' })).status, 'completed');
  await assert.rejects(o.report({ id: a.id, outcome: 'failed' }), /Cannot fail/);
  await assert.rejects(o.release(a.id), /Cannot release/);
  const b = await o.authorize(A({ amountUsd: 40 }));
  await o.report({ id: b.id, outcome: 'failed' });
  await assert.rejects(o.report({ id: b.id, outcome: 'completed' }), /Cannot complete/);
  assert.equal(o.status().spentTodayUsd, 40);
  await assert.rejects(o.report({ id: 'nope', outcome: 'completed' }), /not found/);
});
test('orders: local-day rollover reopens the budget; midnight boundary is exact', async () => {
  const dir = await tempDir();
  const now = clock(new Date(2026, 5, 15, 23, 59, 59, 999).getTime());
  const o = await createOrders({ dataDir: dir, now, config: OC() });
  for (let i = 0; i < 4; i++) await o.authorize(A({ amountUsd: 25 }));
  await assert.rejects(o.authorize(A()), /exceed/);
  now.add(1);
  assert.equal(o.status().spentTodayUsd, 0);
  await o.authorize(A());
});
test('orders: stepping the clock back a day must not reopen the budget', async () => {
  const dir = await tempDir();
  const now = clock(NOON);
  const o = await createOrders({ dataDir: dir, now, config: OC() });
  for (let i = 0; i < 4; i++) await o.authorize(A({ amountUsd: 25 }));
  now.add(-36 * 3600_000);
  await assert.rejects(o.authorize(A({ amountUsd: 25 })));
});
test('orders: history cap must not forget today\'s spend', async () => {
  const dir = await tempDir();
  const seed = Array.from({ length: 500 }, (_, i) => ({ id: `s${i}`, status: 'authorized', merchant: 'm', cents: 1, authorizedAt: NOON, updatedAt: NOON }));
  await writeFile(path.join(dir, 'orders.json'), JSON.stringify({ version: 1, orders: seed }));
  const o = await createOrders({ dataDir: dir, now: () => NOON, config: OC({ ordersDailyLimitUsd: 5.5, ordersPerOrderLimitUsd: 5 }) });
  const r = await Promise.allSettled(Array.from({ length: 60 }, () => o.authorize(A({ amountUsd: 0.01 }))));
  assert.ok(r.filter(x => x.status === 'fulfilled').length <= 50);
});
test('orders: invalid tool inputs are all rejected and create nothing', async () => {
  const dir = await tempDir();
  const o = await createOrders({ dataDir: dir, now: () => NOON, config: OC({ ordersAllowedMerchants: 'good.com' }) });
  const t = o.tools();
  const g = (x = {}) => ({ merchant: 'good.com', amountUsd: 5, description: 'd', ...x });
  const bad = [
    {}, g({ amountUsd: NaN }), g({ amountUsd: Infinity }), g({ amountUsd: -1 }), g({ amountUsd: 0 }), g({ amountUsd: '5' }), g({ amountUsd: null }),
    g({ amountUsd: 5.001 }), g({ amountUsd: 1e9 }), g({ amountUsd: 1e-9 }), g({ amountUsd: 50.01 }),
    g({ merchant: 'x'.repeat(201) }), g({ merchant: '   ' }), g({ merchant: 5 }), g({ merchant: 'http://' }), g({ merchant: 'evil.com' }),
    g({ merchant: 'good.com.evil.com' }), g({ merchant: 'evil.com#.good.com' }),
    g({ description: 'd'.repeat(301) }), g({ description: 5 }), g({ description: 'x'.repeat(10_000_000) }), g({ key: 'k'.repeat(121) }),
    g({ evil: 1 }), g({ currency: 'EUR' }), JSON.parse('{"__proto__":{"x":1},"merchant":"good.com","amountUsd":5,"description":"d"}'),
    [], null, 'str', Object.create(g()),
  ];
  for (const args of bad) await assert.rejects(t.execute('order_authorize', args), undefined, JSON.stringify(args)?.slice(0, 80));
  for (const name of ['constructor', '__proto__', 'toString', 'order_authorize ', '']) await assert.rejects(t.execute(name, g()), /Unknown tool/);
  for (const args of [{ id: 'x' }, { id: 'x', outcome: 'COMPLETED' }, { id: 5, outcome: 'failed' }, { id: 'nope', outcome: 'failed' }, { id: 'x', outcome: 'failed', note: 5 }]) await assert.rejects(t.execute('order_report', args));
  assert.equal(o.totals().count, 0);
  assert.equal(await exists(o.file), false);
});
test('orders: spoofed merchant hosts are refused by the allow list', async () => {
  const dir = await tempDir();
  const o = await createOrders({ dataDir: dir, now: () => NOON, config: OC({ ordersAllowedMerchants: 'good.com' }) });
  for (const m of ['evil.com\\.good.com', 'evil.com .good.com', 'evil.com@x.good.com', 'good.com@evil.com', 'good.com\n.evil.com']) await assert.rejects(o.authorize(A({ merchant: m })), undefined, m);
  assert.equal(o.totals().count, 0);
});

/* ================================ SCHEDULER ================================ */
const T0 = Date.UTC(2026, 0, 10, 12, 0, 0);
const sch = async (dir, now = clock(T0), extra = {}) => createScheduler({ dataDir: dir, now, ...extra });
const rem = (extra = {}) => ({ text: 'ping', inMinutes: 1, ...extra });

const SCORRUPT = {
  truncated: '{"version":1,"reminders":[{"id":"a"',
  empty: '', nullDoc: 'null', array: '[]', bom: '\ufeff{"version":1,"reminders":[]}',
  badStatus: JSON.stringify({ version: 1, reminders: [{ id: 'a', status: 'x', text: 't', dueAt: 1, channel: 'sms', createdAt: 1, updatedAt: 1 }] }),
  badDue: '{"version":1,"reminders":[{"id":"a","status":"pending","text":"t","dueAt":null,"channel":"sms","createdAt":1,"updatedAt":1}]}',
  badChannel: JSON.stringify({ version: 1, reminders: [{ id: 'a', status: 'pending', text: 't', dueAt: 1, channel: 'pigeon', createdAt: 1, updatedAt: 1 }] }),
  dup: JSON.stringify({ version: 1, reminders: [1, 2].map(() => ({ id: 'a', status: 'pending', text: 't', dueAt: 1, channel: 'sms', createdAt: 1, updatedAt: 1 })) }),
};
for (const [name, content] of Object.entries(SCORRUPT)) {
  test(`scheduler: corrupt file (${name}) is quarantined unchanged and scheduling continues`, async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, 'reminders.json'), content);
    const s = await sch(dir);
    assert.match(s.loadError, /unreadable/);
    const q = await quarantined(dir, 'reminders.json.corrupt-');
    assert.equal(await readFile(path.join(dir, q[0]), 'utf8'), content);
    await s.create(rem());
    assert.equal(s.list().length, 1);
  });
}
test('scheduler: crash after markDelivering never redelivers', async () => {
  const dir = await tempDir();
  const s1 = await sch(dir);
  const r = await s1.create(rem({ inMinutes: 0 }));
  await s1.markDelivering(r.id); // process dies here
  const s2 = await sch(dir);
  let calls = 0;
  const res = await s2.tick({ deliver: async () => { calls++; } });
  assert.equal(calls, 0);
  assert.deepEqual(res.stuck, [r.id]);
  assert.equal(s2.due().length, 0);
});
test('scheduler: delivered but markDelivered cannot persist -> still never redelivered after restart', async () => {
  const dir = await tempDir();
  const s1 = await sch(dir);
  await s1.create(rem({ inMinutes: 0 }));
  let calls = 0;
  await assert.rejects(s1.tick({ deliver: async () => { calls++; await breakFile(s1.file); } }));
  await fixFile(s1.file);
  const s2 = await sch(dir);
  await s2.tick({ deliver: async () => { calls++; } });
  assert.equal(calls, 1);
  assert.equal(s2.stuck().length, 1);
});
test('scheduler: deliver is never called when the delivering marker cannot be saved; tick recovers', async () => {
  const dir = await tempDir();
  const s = await sch(dir);
  await s.create(rem({ inMinutes: 0 }));
  await breakFile(s.file);
  let calls = 0;
  await assert.rejects(s.tick({ deliver: async () => { calls++; } }));
  assert.equal(calls, 0);
  await fixFile(s.file);
  assert.equal((await s.tick({ deliver: async () => {} })).skipped, false);
});
test('scheduler: odd deliver failures mark failed with bounded text and no retry', async () => {
  const dir = await tempDir();
  const s = await sch(dir);
  for (let i = 0; i < 4; i++) await s.create(rem({ inMinutes: 0, text: `r${i}` }));
  const errs = [undefined, 'plain string', { message: 'm'.repeat(5000) }, new Error('e')];
  let i = 0;
  const res = await s.tick({ deliver: async () => { throw errs[i++]; } });
  assert.equal(res.failed.length, 4);
  for (const r of s.list({ status: 'failed' })) assert.ok(r.error.length <= 300);
  assert.equal((await s.tick({ deliver: async () => assert.fail('retry') })).delivered.length, 0);
  await assert.rejects(s.tick({}), /deliver is required/);
});
test('scheduler: re-entrant tick is skipped, a hung delivery blocks later ticks, then recovers', async () => {
  const dir = await tempDir();
  const s = await sch(dir);
  for (let i = 0; i < 3; i++) await s.create(rem({ inMinutes: 0, text: `r${i}` }));
  const gate = deferred();
  let calls = 0;
  const t1 = s.tick({ deliver: async () => { calls++; await gate.promise; } });
  await until(() => calls === 1);
  const t2 = await s.tick({ deliver: async () => { calls++; } });
  assert.equal(t2.skipped, true);
  assert.equal(s.stuck().length, 1);
  gate.resolve();
  assert.equal((await t1).delivered.length, 3);
  assert.equal(calls, 3);
  assert.equal((await s.tick({ deliver: async () => {} })).skipped, false);
});
test('scheduler: clock jumps back/forward change due() but never deliver twice', async () => {
  const dir = await tempDir();
  const now = clock(T0);
  const s = await sch(dir, now);
  const r = await s.create(rem({ inMinutes: 10 }));
  now.add(-3600_000); assert.equal(s.due().length, 0);
  now.add(400 * 86_400_000); assert.deepEqual(s.due().map(x => x.id), [r.id]);
  let calls = 0;
  await s.tick({ deliver: async () => { calls++; } });
  now.add(-400 * 86_400_000); now.add(400 * 86_400_000);
  await s.tick({ deliver: async () => { calls++; } });
  assert.equal(calls, 1);
});
test('scheduler: past grace, horizon and DST boundaries', async () => {
  const dir = await tempDir();
  const s = await sch(dir);
  await assert.rejects(s.create({ text: 'x', dueAt: T0 - 60_001 }), /past/);
  await s.create({ text: 'x', dueAt: T0 - 59_000 });
  await s.create({ text: 'x', dueAt: T0 + 366 * 86_400_000 });
  await assert.rejects(s.create({ text: 'x', dueAt: T0 + 366 * 86_400_000 + 1 }), /days away/);
  assert.throws(() => localToEpoch('2026-03-08T02:30', 'America/New_York'), /does not exist/);
  assert.throws(() => localToEpoch('2026-11-01T01:30', 'America/New_York'), /ambiguous/);
  assert.throws(() => localToEpoch('2026-03-29T01:30', 'Europe/London'), /does not exist/);
  assert.ok(Number.isFinite(localToEpoch('2026-03-08T03:30', 'America/New_York')));
  for (const l of ['2026-02-30T10:00', '2026-13-01T10:00', '2026-01-01T24:00', '2026-01-01T10:60', '2026-01-01T10:00Z', 'tomorrow', '']) assert.throws(() => localToEpoch(l, 'UTC'), /Invalid/);
  for (const z of ['Not/AZone', '', 'UTC+5', null]) assert.throws(() => localToEpoch('2026-01-01T10:00', z), /timezone/);
});
test('scheduler: exactly 200 pending out of 205 concurrent creates; cancel frees a slot', async () => {
  const dir = await tempDir();
  const s = await sch(dir);
  const r = await Promise.allSettled(Array.from({ length: 205 }, (_, i) => s.create(rem({ text: `r${i}` }))));
  assert.equal(r.filter(x => x.status === 'fulfilled').length, 200);
  await s.flush();
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).reminders.length, 200);
  await s.cancel(r.find(x => x.status === 'fulfilled').value.id);
  await s.create(rem());
});
test('scheduler: invalid tool inputs create nothing', async () => {
  const dir = await tempDir();
  const s = await sch(dir);
  const t = s.tools();
  const bad = [
    {}, { text: '' }, { text: '   ' }, { text: 'x'.repeat(501) }, { text: 'x'.repeat(5_000_000) }, { text: 5 },
    { text: 'x', in_minutes: NaN }, { text: 'x', in_minutes: -1 }, { text: 'x', in_minutes: '5' }, { text: 'x', in_minutes: Infinity }, { text: 'x', in_minutes: 1e12 }, { text: 'x', in_minutes: 1e300 },
    { text: 'x', in_minutes: 1, due_at: '2030-01-01T00:00:00Z' }, { text: 'x', due_at: '2026-06-16T10:00:00' }, { text: 'x', due_at: 'tomorrow' },
    { text: 'x', local_datetime: '2026-06-16T10:00:00Z' }, { text: 'x', local_datetime: '2026-06-16T10:00', timezone: 'Mars/Phobos' },
    { text: 'x', in_minutes: 1, channel: 'email' }, { text: 'x', in_minutes: 1, extra: 1 },
    JSON.parse('{"__proto__":{"a":1},"text":"x","in_minutes":1}'), JSON.parse('{"constructor":1,"text":"x"}'), [], null, 'x', Object.create({ text: 'x' }),
  ];
  for (const a of bad) await assert.rejects(t.execute('reminder_create', a), undefined, JSON.stringify(a)?.slice(0, 80));
  const ok1 = { text: 'x', in_minutes: 1 };
  await assert.rejects(t.execute('reminder_create', ok1, { conversationId: 5 }), /conversationId/);
  await assert.rejects(t.execute('reminder_create', ok1, { conversationId: 'c'.repeat(201) }), /conversationId/);
  const extra = await t.execute('reminder_create', ok1, { conversationId: 'c', signal: new AbortController().signal });
  assert.equal(extra.reminder.conversationId, 'c');
  await s.cancel(extra.reminder.id);
  await assert.rejects(t.execute('reminder_list', { status: 'bogus' }));
  for (const a of [{}, { id: 5 }, { id: 'nope' }, { id: '__proto__' }]) await assert.rejects(t.execute('reminder_cancel', a));
  for (const n of ['constructor', '__proto__', 'hasOwnProperty']) await assert.rejects(t.execute(n, {}), /Unknown tool/);
  assert.equal(s.list({ status: 'pending' }).length, 0);
});

/* ================================ MODELS ================================ */
const DAY0 = Date.UTC(2026, 5, 15, 12, 0, 0);
const LOCAL = { name: 'loc', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm', role: 'main' };
const SPEC = { name: 'spec', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm', role: 'specialist' };
const REMOTE = { name: 'rem', kind: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'big', role: 'specialist', dailyTokenLimit: 1000, apiKeyRef: 'env:FC2_KEY' };
const ok = (tokens = 600, content = 'hi') => Response.json({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: tokens / 2, completion_tokens: tokens / 2 } });
async function mfix({ profiles = [LOCAL], config = {}, fetchImpl = async () => ok(), now = clock(DAY0), sleep: sl = async () => {}, ledger, rawProfiles } = {}) {
  const dir = await tempDir();
  if (rawProfiles !== undefined) await writeFile(path.join(dir, 'models.json'), rawProfiles);
  else await writeFile(path.join(dir, 'models.json'), JSON.stringify({ profiles }));
  if (ledger !== undefined) await writeFile(path.join(dir, 'model-usage.json'), ledger);
  const m = createModels({ config: { allowRemoteModel: true, ...config }, dataDir: dir, fetchImpl, now, sleep: sl });
  return { dir, m, now };
}
const MSG = [{ role: 'user', content: 'hi' }];
const code = p => p.then(() => 'resolved', e => e.code ?? e.name);
process.env.FC2_KEY = 'sk-test-fc2-0123456789abcdef';

test('models: corrupt/odd models.json never throws, quarantines, and loads nothing', async () => {
  for (const raw of ['{"profiles":[{"name":"a"', '', 'null', '5', '{"profiles":"x"}', '[null,5,"x",{}]']) {
    const { dir, m } = await mfix({ rawProfiles: raw });
    const s = await m.status();
    assert.equal(s.profiles.length, 0, raw);
    assert.ok(s.problems.length >= 1, raw);
    assert.equal(await code(m.complete('loc', MSG)), 'UNKNOWN_PROFILE');
    if (raw.startsWith('{"profiles":[{') || raw === '') assert.equal((await quarantined(dir, 'models.json.corrupt-')).length, 1);
  }
});
test('models: invalid profiles are reported without echoing a pasted key', async () => {
  const LEAK = 'sk-live-ABCDEFGHIJKLMNOP';
  const bad = [
    { ...LOCAL, apiKeyRef: LEAK }, { ...LOCAL, baseUrl: 'http://u:p@127.0.0.1/' }, { ...LOCAL, baseUrl: 'http://example.com/v1' }, { ...REMOTE, dailyTokenLimit: undefined },
    { ...LOCAL, maxTokens: 1e9 }, { ...LOCAL, temperature: 5 }, { ...LOCAL, dailyTokenLimit: 0 }, { ...LOCAL, role: 'admin' }, { ...LOCAL, name: '../x' },
    { ...LOCAL, apiKeyRef: 'env:ADMIN_TOKEN' }, { ...LOCAL, apiKeyRef: 'env:VAULT_PASSPHRASE' }, { ...LOCAL, apiKeyRef: 'env:PATH' }, { ...LOCAL, baseUrl: 'ftp://127.0.0.1' }, { ...LOCAL, model: '' }, { ...LOCAL, dailyUsdLimit: 1 },
  ];
  const { m } = await mfix({ profiles: [...bad, LOCAL, LOCAL] });
  const s = await m.status();
  assert.deepEqual(s.profiles.map(p => p.name), ['loc']);
  assert.ok(s.problems.length >= bad.length + 1);
  assert.ok(!JSON.stringify(s).includes(LEAK));
});
test('models: corrupt usage ledger blocks limited profiles that day, not local ones', async () => {
  for (const ledger of ['{"version":1,"days":{"2026-06-1', '{"version":1,"days":[]}', 'null', '']) {
    let calls = 0;
    const f = await mfix({ profiles: [LOCAL, REMOTE], ledger, fetchImpl: async () => { calls++; return ok(); } });
    assert.equal(await code(f.m.complete('rem', MSG)), 'LIMIT');
    assert.equal(calls, 0);
    assert.equal(await code(f.m.complete('loc', MSG)), 'resolved');
    assert.equal(await code(f.m.complete('rem', MSG)), 'LIMIT');
    assert.equal((await quarantined(f.dir, 'model-usage.json.corrupt-')).length, 1);
    f.now.add(86_400_000);
    assert.equal(await code(f.m.complete('rem', MSG)), 'resolved');
  }
});
test('models: the corrupt-ledger block survives a restart the same day', async () => {
  const f = await mfix({ profiles: [REMOTE], ledger: '{"version":1,"da' });
  assert.equal(await code(f.m.complete('rem', MSG)), 'LIMIT');
  const m2 = createModels({ config: { allowRemoteModel: true }, dataDir: f.dir, fetchImpl: async () => ok(), now: f.now, sleep: async () => {} });
  assert.equal(await code(m2.complete('rem', MSG)), 'LIMIT');
});
test('models: a ledger day entry of the wrong type must not make every completion throw', async () => {
  const f = await mfix({ profiles: [LOCAL], ledger: JSON.stringify({ version: 1, days: { '2026-06-15': 'garbage' } }) });
  await f.m.complete('loc', MSG);
});
test('models: sequential limit stops after the call that crosses it', async () => {
  let calls = 0;
  const f = await mfix({ profiles: [REMOTE], fetchImpl: async () => { calls++; return ok(600); } });
  assert.equal(await code(f.m.complete('rem', MSG)), 'resolved');
  assert.equal(await code(f.m.complete('rem', MSG)), 'resolved');
  assert.equal(await code(f.m.complete('rem', MSG)), 'LIMIT');
  assert.equal(calls, 2);
});
test('models: concurrent calls cannot overshoot the daily limit', async () => {
  let calls = 0;
  const f = await mfix({ profiles: [REMOTE], fetchImpl: async () => { calls++; await sleep(20); return ok(600); } });
  await Promise.allSettled(Array.from({ length: 5 }, () => f.m.complete('rem', MSG)));
  assert.ok(calls <= 2, `${calls} provider calls against a 1000 token limit`);
});
test('models: 20 concurrent recordings lose no update and leave no tmp files', async () => {
  const f = await mfix({ profiles: [LOCAL] });
  await Promise.all(Array.from({ length: 20 }, () => f.m.complete('loc', MSG)));
  assert.equal((await f.m.status()).profiles[0].usageToday.calls, 20);
  assert.equal((await readdir(f.dir)).filter(n => n.endsWith('.tmp')).length, 0);
});
test('models: day rollover resets limits at 00:00 UTC and old days are pruned', async () => {
  const f = await mfix({ profiles: [REMOTE], now: clock(Date.UTC(2026, 5, 15, 23, 59, 59, 999)) });
  await f.m.complete('rem', MSG); await f.m.complete('rem', MSG);
  assert.equal(await code(f.m.complete('rem', MSG)), 'LIMIT');
  f.now.add(1);
  assert.equal(await code(f.m.complete('rem', MSG)), 'resolved');
  const g = await mfix({ profiles: [LOCAL] });
  for (let i = 0; i < 40; i++) { g.now.set(DAY0 + i * 86_400_000); await g.m.complete('loc', MSG); }
  assert.ok(Object.keys(JSON.parse(await readFile(path.join(g.dir, 'model-usage.json'), 'utf8')).days).length <= 35);
});
test('models: garbage provider replies map to clean errors and record nothing', async () => {
  const big = 'a'.repeat(5 * 1024 * 1024);
  const cases = [
    ['non-json', () => new Response('not json'), 'BAD_RESPONSE'], ['array', () => Response.json([]), 'BAD_RESPONSE'], ['null', () => new Response('null'), 'BAD_RESPONSE'],
    ['empty', () => new Response(''), 'BAD_RESPONSE'], ['no choices', () => Response.json({ choices: [] }), 'BAD_RESPONSE'], ['string message', () => Response.json({ choices: [{ message: 'hi' }] }), 'BAD_RESPONSE'],
    ['html 500', () => new Response('<html>', { status: 500 }), 'HTTP'], ['too big', () => new Response(big), 'NETWORK|ModelError'],
    ['declared big', () => new Response('{}', { headers: { 'content-length': String(6 * 1024 * 1024) } }), 'ModelError'],
    ['body throws', () => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => { throw new Error('socket hang up'); } }), 'NETWORK'],
  ];
  for (const [name, make, want] of cases) {
    const f = await mfix({ fetchImpl: async () => make() });
    const err = await f.m.complete('loc', MSG).then(() => null, e => e);
    assert.ok(err, name);
    assert.match(String(err.code ?? err.name), new RegExp(want), name);
    assert.equal((await f.m.status()).profiles[0].usageToday.calls, 0, name);
  }
  const f = await mfix({ fetchImpl: async () => Response.json({ error: { message: 'y'.repeat(10_000) } }, { status: 500 }) });
  const e = await f.m.complete('loc', MSG).catch(x => x);
  assert.ok(e.message.length < 800);
});
test('models: provider error echoing the key is redacted; rotated key is used next call; bad keys never reach the network', async () => {
  const seen = [];
  const KEY = process.env.FC2_KEY;
  const f = await mfix({ profiles: [{ ...REMOTE, dailyTokenLimit: 1e9 }], fetchImpl: async (u, init) => { seen.push(init.headers.Authorization); if (seen.length === 1) return Response.json({ error: { message: `bad key ${KEY}` } }, { status: 401 }); return ok(); } });
  const e = await f.m.complete('rem', MSG).catch(x => x);
  assert.ok(!e.message.includes(KEY) && e.message.includes('[REDACTED]'));
  process.env.FC2_KEY = 'sk-rotated-0123456789abcdef';
  await f.m.complete('rem', MSG);
  assert.equal(seen[1], 'Bearer sk-rotated-0123456789abcdef');
  for (const bad of ['', 'a\nb']) { process.env.FC2_KEY = bad; assert.equal(await code(f.m.complete('rem', MSG)), 'NO_KEY'); }
  assert.equal(seen.length, 2);
  process.env.FC2_KEY = KEY;
});
test('models: remote profile is refused without opt-in and makes no request', async () => {
  let calls = 0;
  const f = await mfix({ profiles: [REMOTE], config: { allowRemoteModel: false }, fetchImpl: async () => { calls++; return ok(); } });
  assert.equal(await code(f.m.complete('rem', MSG)), 'REMOTE_REFUSED');
  assert.equal(calls, 0);
});
test('models: usage missing/garbage is estimated so limits still trip', async () => {
  const f = await mfix({ profiles: [{ ...REMOTE, dailyTokenLimit: 100 }], fetchImpl: async () => Response.json({ choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: -5, completion_tokens: 'x' } }) });
  await f.m.complete('rem', [{ role: 'user', content: 'q'.repeat(2000) }]);
  assert.equal(await code(f.m.complete('rem', MSG)), 'LIMIT');
});
test('models: 429 handling honours caps, backoff and abort', async () => {
  let n = 0; const sleeps = [];
  let f = await mfix({ sleep: async ms => { sleeps.push(ms); }, fetchImpl: async () => { n++; return new Response('', { status: 429, headers: { 'retry-after': '999999' } }); } });
  assert.equal(await code(f.m.complete('loc', MSG)), 'RATE_LIMITED');
  assert.deepEqual([n, sleeps.length], [1, 0]);
  n = 0; sleeps.length = 0;
  f = await mfix({ sleep: async ms => { sleeps.push(ms); }, fetchImpl: async () => { n++; return new Response('', { status: 429, headers: { 'retry-after': 'garbage' } }); } });
  assert.equal(await code(f.m.complete('loc', MSG)), 'RATE_LIMITED');
  assert.deepEqual([n, sleeps], [3, [1000, 2000]]);
  const ac = new AbortController();
  f = await mfix({ sleep: undefined, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '5' } }) });
  const m = createModels({ config: {}, dataDir: f.dir, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '5' } }) });
  const t0 = Date.now(); setTimeout(() => ac.abort(), 20);
  await assert.rejects(m.complete('loc', MSG, { signal: ac.signal }));
  assert.ok(Date.now() - t0 < 1500);
});
test('models: ECONNRESET retries twice, timeouts and aborts are classified', async () => {
  let n = 0;
  let f = await mfix({ fetchImpl: async () => { if (++n < 3) throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); return ok(); } });
  assert.equal(await code(f.m.complete('loc', MSG)), 'resolved');
  n = 0;
  f = await mfix({ fetchImpl: async () => { n++; throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); } });
  assert.equal(await code(f.m.complete('loc', MSG)), 'NETWORK');
  assert.equal(n, 3);
  const hang = async (u, init) => new Promise((_, rej) => { if (init.signal.aborted) return rej(init.signal.reason); init.signal.addEventListener('abort', () => rej(init.signal.reason)); });
  f = await mfix({ config: { modelTimeoutMs: 30 }, fetchImpl: hang });
  assert.equal(await code(f.m.complete('loc', MSG)), 'TIMEOUT');
  f = await mfix({ fetchImpl: hang });
  const ac = new AbortController(); setTimeout(() => ac.abort(), 10);
  assert.equal(await code(f.m.complete('loc', MSG, { signal: ac.signal })), 'ABORTED');
  assert.equal(await code(f.m.complete('loc', MSG, { signal: AbortSignal.abort() })), 'ABORTED');
});
test('models: consult_model rejects invalid input before any request', async () => {
  let calls = 0;
  const f = await mfix({ profiles: [LOCAL, SPEC], fetchImpl: async () => { calls++; return ok(); } });
  const t = f.m.tools();
  const bad = [{}, { profile: 'spec' }, { profile: 'spec', prompt: '' }, { profile: 'spec', prompt: '   ' }, { profile: 'spec', prompt: 'x'.repeat(8001) }, { profile: 5, prompt: 'x' }, { profile: 'loc', prompt: 'x' },
    { profile: '__proto__', prompt: 'x' }, { profile: 'spec', prompt: 'x', extra: 1 }, [], null, Object.create({ profile: 'spec', prompt: 'x' }), { profile: 'nope', prompt: 'x' }];
  for (const a of bad) await assert.rejects(t.execute('consult_model', a), undefined, JSON.stringify(a));
  for (const n of ['constructor', '__proto__', 'consult_model ']) await assert.rejects(t.execute(n, { profile: 'spec', prompt: 'x' }));
  assert.equal(calls, 0);
  const hang = (u, init) => new Promise((_, rej) => { if (init.signal.aborted) return rej(init.signal.reason); init.signal.addEventListener('abort', () => rej(init.signal.reason)); });
  const g = await mfix({ profiles: [SPEC], fetchImpl: hang });
  const err = await g.m.tools().execute('consult_model', { profile: 'spec', prompt: 'q' }, { conversationId: 'c', signal: AbortSignal.abort() }).catch(e => e);
  assert.equal(err.code, 'ABORTED');
});
test('models: consult tolerates odd reply shapes and flags them untrusted', async () => {
  const shapes = [{ content: [null, 5, { text: 'a' }, { text: 'b' }] }, { content: { x: 1 } }, { content: null, refusal: 'no' }, { content: null }];
  const want = ['ab', '', 'no', ''];
  for (let i = 0; i < shapes.length; i++) {
    const f = await mfix({ profiles: [SPEC], fetchImpl: async () => Response.json({ choices: [{ message: shapes[i] }], usage: { total_tokens: 'x' } }) });
    const r = await f.m.consult({ profile: 'spec', prompt: 'q' });
    assert.equal(r.reply, want[i]); assert.equal(r.untrusted, true);
  }
});
const PASS = 'correct horse battery';
test('vault: corrupt, damaged, locked, wrong-passphrase and tampered states fail closed', async () => {
  const dir = await tempDir();
  const vf = path.join(dir, 'vault.json');
  const v = createVault({ dataDir: dir, passphraseProvider: () => PASS });
  await v.set('a', 'alpha'); await v.set('b', 'beta');
  const good = await readFile(vf, 'utf8');
  assert.equal(await v.get('a'), 'alpha');
  // truncated
  await writeFile(vf, good.slice(0, 40));
  for (const op of [() => v.get('a'), () => v.set('c', 'x'), () => v.list()]) assert.equal(await code(op()), 'CORRUPT');
  assert.equal(await readFile(vf, 'utf8'), good.slice(0, 40));
  // structurally damaged
  const j = JSON.parse(good);
  for (const mut of [d => { d.version = 2; }, d => { d.entries.a.iv = 'AA=='; }, d => { d.entries = []; }, d => { delete d.check; }]) { const d = structuredClone(j); mut(d); await writeFile(vf, JSON.stringify(d)); assert.equal(await code(v.get('a')), 'CORRUPT'); }
  // swapped entries (AAD binds the name) and flipped ciphertext
  const sw = structuredClone(j); [sw.entries.a, sw.entries.b] = [sw.entries.b, sw.entries.a];
  await writeFile(vf, JSON.stringify(sw)); assert.equal(await code(v.get('a')), 'TAMPERED');
  const fl = structuredClone(j); fl.entries.a.ct = Buffer.from('AAAAAAAAAA').toString('base64');
  await writeFile(vf, JSON.stringify(fl)); assert.equal(await code(v.get('a')), 'TAMPERED');
  await writeFile(vf, good);
  assert.equal(await code(createVault({ dataDir: dir, passphraseProvider: () => 'wrong passphrase!' }).get('a')), 'BAD_PASSPHRASE');
  for (const p of [() => 'short', () => { throw new Error('x'); }, () => undefined]) assert.equal(await code(createVault({ dataDir: dir, passphraseProvider: p }).get('a')), 'LOCKED');
  assert.deepEqual(await createVault({ dataDir: dir }).list(), ['a', 'b']);
});
test('vault: invalid names/values are refused and concurrent sets all persist', async () => {
  const dir = await tempDir();
  const v = createVault({ dataDir: dir, passphraseProvider: () => PASS });
  for (const n of ['', ' a', 'a b', 'x'.repeat(65), 5, '1abc']) assert.equal(await code(v.set(n, 'v')), 'VAULT');
  for (const val of ['', 'a\nb', 'a\0b', 'x'.repeat(4097), 5, null]) assert.equal(await code(v.set('ok', val)), 'VAULT');
  assert.equal(await exists(path.join(dir, 'vault.json')), false);
  await Promise.all(['a', 'b', 'c', 'd', 'e'].map(n => v.set(n, `v-${n}`)));
  assert.deepEqual(await v.list(), ['a', 'b', 'c', 'd', 'e']);
});
test('vault: prototype-polluting names are refused and nothing is written', async () => {
  const dir = await tempDir();
  const v = createVault({ dataDir: dir, passphraseProvider: () => PASS });
  await v.set('a', '1');
  const before = await readFile(path.join(dir, 'vault.json'), 'utf8');
  for (const n of ['__proto__', 'constructor', 'prototype']) { assert.equal(await code(v.set(n, 'secret')), 'VAULT', n); assert.equal(await code(v.get(n)), 'VAULT', n); }
  assert.equal(await readFile(path.join(dir, 'vault.json'), 'utf8'), before);
});

/* ================================ REMOTE ================================ */
const TOKEN = 'tok_' + 'a1b2c3d4'.repeat(5);
async function startWorker(opts = {}) {
  const st = { caps: { shell: true, fs: true, browser: true, desktop: true }, seen: [], down: false, ...opts };
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => { raw += c; });
    req.on('end', () => {
      st.seen.push({ url: req.url, method: req.method, body: raw });
      if (st.down) return req.socket.destroy();
      const send = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/v1/health') return st.health ? st.health(req, res, send) : send(200, { ok: true, capabilities: st.caps });
      if (st.handler) return st.handler(req, res, raw, send);
      send(200, { ok: true, echo: raw ? JSON.parse(raw) : null });
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  st.url = `http://127.0.0.1:${server.address().port}`;
  st.close = () => new Promise(r => { server.closeAllConnections?.(); server.close(r); });
  st.posts = () => st.seen.filter(s => s.method === 'POST');
  return st;
}
const mk = (w, extra = {}, deps = {}) => createRemote({ config: { remoteWorkerUrl: w.url, remoteWorkerToken: TOKEN, ...extra }, ...deps });

function goodValue(rule) {
  if (rule.enum) return rule.enum[0];
  if (rule.type === 'string') return rule.pattern ? 'http://a.b' : 'x';
  if (rule.type === 'integer') return rule.minimum;
  if (rule.type === 'number') return 1;
  if (rule.type === 'boolean') return true;
  return { merchant: 'a.com', amountUsd: 1, description: 'd' };
}
function badValues(rule) {
  const out = [];
  const wrong = { string: [5, null, {}, []], integer: ['5', 1.5, NaN, Infinity, null], number: ['1', NaN, Infinity, -1, 0], boolean: ['true', 1], object: [[], 'x', null] }[rule.type] ?? [];
  out.push(...wrong);
  if (rule.maxLength) out.push(rule.pattern ? 'http://' + 'x'.repeat(rule.maxLength) : 'x'.repeat(rule.maxLength + 1));
  if (rule.minLength) out.push('');
  if (rule.type === 'integer') out.push(rule.minimum - 1, rule.maximum + 1);
  if (rule.type === 'number') out.push(rule.maximum + 1);
  if (rule.enum) out.push('bogus');
  if (rule.pattern) out.push('ftp://x', 'javascript:alert(1)');
  return out;
}
test('remote: every tool schema rejects oversized/invalid input before any worker request', async () => {
  const w = await startWorker();
  const remote = mk(w, {}, { orders: { authorize: async () => ({ id: 'o' }) } });
  await remote.refresh();
  const defs = remote.definitions().map(d => d.function);
  assert.equal(defs.length, 16);
  const before = w.posts().length;
  let checked = 0;
  for (const d of defs) {
    const props = d.parameters.properties;
    const base = {}; for (const k of d.parameters.required) base[k] = goodValue(props[k]);
    if (d.name === 'remote_browser_click') base.selector = 'x';
    await remote.execute(d.name, structuredClone(base)); // positive control
    const attempts = [{ ...base, __extra: 1 }, [], null, 'x', Object.create(base)];
    for (const k of d.parameters.required) { const c = { ...base }; delete c[k]; attempts.push(c); }
    for (const [k, rule] of Object.entries(props)) for (const bad of badValues(rule)) attempts.push({ ...base, [k]: bad });
    for (const a of attempts) { await assert.rejects(remote.execute(d.name, a), undefined, `${d.name} ${JSON.stringify(a)?.slice(0, 60)}`); checked++; }
    // exact maximum values are accepted
    const max = { ...base };
    for (const [k, rule] of Object.entries(props)) { if (rule.type === 'string' && rule.maxLength && !rule.pattern) max[k] = 'x'.repeat(rule.maxLength); if (rule.type === 'integer') max[k] = rule.maximum; }
    if (d.name !== 'remote_shell') await remote.execute(d.name, max);
  }
  assert.ok(checked > 150);
  assert.equal(w.posts().length - before, defs.length + defs.length - 1); // controls + max only
  await assert.rejects(remote.execute('remote_browser_click', {}), /Provide one of/);
  await assert.rejects(remote.execute('constructor', {}), /Unknown remote tool/);
  await w.close();
});
test('remote: garbage worker replies become clean errors; secrets and control chars are scrubbed', async () => {
  const replies = {
    notJson: (_r, res) => { res.writeHead(200); res.end('not json'); },
    array: (_r, res) => { res.writeHead(200); res.end('[]'); },
    nullBody: (_r, res) => { res.writeHead(200); res.end('null'); },
    truncated: (_r, res) => { res.writeHead(200); res.end('{"ok":true,"con'); },
    html500: (_r, res) => { res.writeHead(500); res.end('<html>'); },
    okFalse: (_r, _x, send) => send(200, { ok: false, error: `nope\u001b[2J ${TOKEN}` }),
  };
  for (const [name, h] of Object.entries(replies)) {
    const w = await startWorker({ handler: (r, res, raw, send) => h(r, res, send) });
    const remote = mk(w);
    const err = await remote.execute('remote_fs_read', { path: 'a' }).catch(e => e);
    assert.ok(err instanceof Error, name);
    assert.ok(!err.message.includes(TOKEN) && !err.message.includes('\u001b'), name);
    assert.ok(remote.status().error === null || !remote.status().error.includes(TOKEN));
    await w.close();
  }
  const w = await startWorker({ handler: (r, res, raw, send) => send(200, { ok: true, content: `x ${TOKEN}`, nested: [{ t: TOKEN }] }) });
  const out = await mk(w).execute('remote_fs_read', { path: 'a' });
  assert.ok(!JSON.stringify(out).includes(TOKEN)); assert.equal(out.untrusted, true);
  await w.close();
});
test('remote: oversized (declared and streamed) and stalled responses are cut off', async () => {
  const w = await startWorker({ handler: (r, res) => { if (r.url.endsWith('/read')) { res.writeHead(200, { 'content-length': String(10_000_000) }); res.write('x'); } else { res.writeHead(200); res.write('{"ok":true,"a":"'); const t = setInterval(() => res.write('b'.repeat(500)), 5); res.on('close', () => clearInterval(t)); } } });
  const remote = mk(w, { remoteMaxResponseBytes: 1000, remoteTimeoutMs: 2000 });
  await assert.rejects(remote.execute('remote_fs_read', { path: 'a' }), /byte limit/);
  await assert.rejects(remote.execute('remote_fs_list', { path: 'a' }), /byte limit/);
  await w.close();
  const w2 = await startWorker({ handler: (r, res) => { res.writeHead(200); res.write('{"ok":'); } });
  const r2 = mk(w2, { remoteTimeoutMs: 150 });
  const t0 = Date.now();
  await assert.rejects(r2.execute('remote_fs_read', { path: 'a' }), /timed out/);
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(r2.status().connected, false);
  assert.deepEqual(r2.definitions(), []);
  await w2.close();
});
test('remote: odd health payloads yield no capabilities; concurrent probes are single-flight', async () => {
  for (const caps of [[], 'x', null, { shell: 'true', fs: 1 }]) {
    const w = await startWorker({ health: (r, res, send) => send(200, { ok: true, capabilities: caps }) });
    const remote = mk(w);
    const r = await remote.execute('remote_fs_read', { path: 'a' }).catch(e => e);
    assert.ok(r instanceof Error); assert.equal(w.posts().length, 0);
    await w.close();
  }
  const w = await startWorker({ health: async (r, res, send) => { await sleep(30); send(200, { ok: true, capabilities: w.caps }); } });
  const remote = mk(w);
  await Promise.all(Array.from({ length: 10 }, () => remote.execute('remote_fs_read', { path: 'a' })));
  assert.equal(w.seen.filter(s => s.url === '/v1/health').length, 1);
  await w.close();
});
test('remote: worker restart with a cached capability set heals after one transport failure', async () => {
  const w = await startWorker();
  const remote = mk(w);
  await remote.execute('remote_fs_read', { path: 'a' });
  assert.ok(remote.definitions().some(d => d.function.name === 'remote_fs_read'));
  w.down = true;
  await assert.rejects(remote.execute('remote_fs_read', { path: 'a' }), /request failed/);
  assert.deepEqual(remote.definitions(), []);
  w.down = false; w.caps = { shell: true, fs: false, browser: false, desktop: false };
  const posts = w.posts().length;
  await assert.rejects(remote.execute('remote_fs_read', { path: 'a' }), /does not offer the fs capability/);
  assert.equal(w.posts().length, posts);
  await remote.execute('remote_shell', { command: 'x' });
  // capability removed while cached: the worker's refusal surfaces cleanly
  w.handler = (r, res, raw, send) => send(404, { ok: false, error: 'fs is not available on this worker' });
  w.caps = { shell: true, fs: true, browser: false, desktop: false };
  await remote.refresh();
  await assert.rejects(remote.execute('remote_fs_read', { path: 'a' }), /not available/);
  await w.close();
});
test('remote: purchase guard failures never reach the worker and a failed click keeps the reservation', async () => {
  const w = await startWorker();
  const click = p => ({ selector: 'b', purchase: p });
  const good = { merchant: 'a.com', amountUsd: 5, description: 'd' };
  await assert.rejects(mk(w).execute('remote_browser_click', click(good)), /spending guard unavailable/);
  const refuse = mk(w, {}, { orders: { authorize: async () => { throw new Error('limit'); } } });
  await assert.rejects(refuse.execute('remote_browser_click', click(good)), /limit/);
  for (const p of [{ ...good, amountUsd: NaN }, { ...good, amountUsd: 0 }, { ...good, amountUsd: 1e6 + 1 }, { ...good, extra: 1 }, { merchant: 'a' }]) await assert.rejects(refuse.execute('remote_browser_click', click(p)));
  assert.equal(w.posts().length, 0);
  const dir = await tempDir();
  const orders = await createOrders({ dataDir: dir, config: OC() });
  const remote = mk(w, {}, { orders });
  const r = await remote.execute('remote_browser_click', click(good));
  assert.ok(r.approval.id); assert.ok(!('purchase' in JSON.parse(w.posts().at(-1).body)));
  w.handler = (q, res) => { res.writeHead(500); res.end('x'); };
  await assert.rejects(remote.execute('remote_browser_click', click(good)));
  assert.equal(orders.totals().authorizedUsd, 10);
  await w.close();
});
test('remote: bad configuration disables the tools without leaking the credentials', async () => {
  for (const cfg of [{ remoteWorkerToken: 'short' }, { remoteWorkerToken: 'a b'.repeat(20) }, { remoteWorkerUrl: 'http://user:hunter2@127.0.0.1:1' }, { remoteWorkerUrl: 'http://example.com' }, { remoteWorkerUrl: 'ftp://127.0.0.1' }, { remoteWorkerUrl: '::::' }]) {
    const remote = createRemote({ config: { remoteWorkerUrl: 'http://127.0.0.1:1', remoteWorkerToken: TOKEN, ...cfg } });
    assert.deepEqual(remote.definitions(), []);
    await assert.rejects(remote.execute('remote_fs_read', { path: 'a' }), /disconnected/);
    assert.ok(!JSON.stringify(remote.status()).includes('hunter2'));
  }
});

/* ================================ WORKER ================================ */
const WT = 'w'.repeat(10) + 'orker-token-0123456789abcdef';
async function boot(env = {}, opts = {}) {
  const dir = await tempDir();
  const importer = opts.importer ?? (async n => (n === 'fs' ? { createModule: async () => ({ routes: opts.routes ?? { read: async a => ({ echo: a }) }, close: opts.close }) } : Promise.reject(Object.assign(new Error('x'), { code: 'ERR_MODULE_NOT_FOUND' }))));
  const worker = await createWorker({ env: { WORKER_TOKEN: WT, WORKER_BIND: '127.0.0.1', WORKER_PORT: '0', WORKER_ROOT: path.join(dir, 'r'), WORKER_LOG_DIR: path.join(dir, 'l'), ...env }, importer, now: opts.now });
  const addr = await worker.start();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (route, body, { token = WT, method = 'POST', raw } = {}) => {
    const headers = { 'Content-Type': 'application/json' }; if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(base + route, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : (raw ?? JSON.stringify(body ?? {})) });
    return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
  };
  return { worker, call, base, port: addr.port, close: () => worker.stop() };
}
test('worker: invalid configuration is refused', async () => {
  const base = { WORKER_TOKEN: WT, WORKER_ROOT: path.join(tmpdir(), 'wk-x'), WORKER_LOG_DIR: path.join(tmpdir(), 'wk-y') };
  for (const bad of [{ WORKER_PORT: 'abc' }, { WORKER_PORT: '-1' }, { WORKER_PORT: '65536' }, { WORKER_PORT: '1.5' }, { WORKER_BIND: '' }, { WORKER_BIND: ' 0.0.0.0 ' }, { WORKER_BIND: '0:0:0:0:0:0:0:0' }, { WORKER_BIND: '[::]' }, { WORKER_BIND: '::0' }, { WORKER_BIND: '[0:0:0:0:0:0:0:0]' }, { WORKER_BIND: '0.0.0.0' }, { WORKER_TOKEN: 'x'.repeat(31) }, { WORKER_TOKEN: '' }])
    await assert.rejects(createWorker({ env: { ...base, ...bad } }), undefined, JSON.stringify(bad));
});
test('worker: malformed bodies, odd paths and methods never reach handlers', async () => {
  let calls = 0;
  const w = await boot({}, { routes: { read: async a => { calls++; return { a }; } } });
  for (const raw of ['{bad', '[1]', '"s"', 'null', '123', 'true', '{"a":', '\ufeff{}']) { const r = await w.call('/v1/fs/read', null, { raw }); assert.equal(r.status, 400, raw); }
  assert.equal(calls, 0);
  assert.equal((await w.call('/v1/fs/read', null, { raw: '   ' })).status, 200);
  for (const p of ['/v1/fs/read/extra', '/v1/FS/read', '/v1/shell/x', '/', '/v1/nope/read', '/v1/fs/nope', '/v1/fs/constructor', '/v1/constructor/read', '/v1/fs/__proto__', '/v1/fs/toString']) assert.equal((await w.call(p, {})).status, 404, p);
  assert.equal((await w.call('/v1/health', {})).status, 405);
  for (const m of ['PUT', 'DELETE', 'PATCH']) assert.equal((await w.call('/v1/fs/read', {}, { method: m })).status, 405, m);
  assert.equal((await w.call('/v1/fs/read', {}, { token: null })).status, 401);
  assert.equal((await w.call('/nonsense', {}, { token: null })).status, 401);
  await w.close();
});
test('worker: body limit boundary is exact and the server survives an oversize body', async () => {
  const w = await boot();
  const limit = 2 * 1024 * 1024;
  const pad = n => `{"x":"${'a'.repeat(n - 8)}"}`;
  assert.equal((await w.call('/v1/fs/read', null, { raw: pad(limit) })).status, 200);
  const over = await w.call('/v1/fs/read', null, { raw: pad(limit + 1) }).catch(() => ({ status: 'closed' }));
  assert.ok([413, 'closed'].includes(over.status));
  assert.equal((await w.call('/v1/health', null, { method: 'GET' })).status, 200);
  await w.close();
});
test('worker: truncated request mid-body leaves the server healthy', async () => {
  let calls = 0;
  const w = await boot({}, { routes: { read: async () => { calls++; return {}; } } });
  const sock = net.connect(w.port, '127.0.0.1');
  await new Promise(r => sock.on('connect', r));
  sock.write(`POST /v1/fs/read HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WT}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"a":`);
  await sleep(30); sock.destroy(); await sleep(50);
  assert.equal(calls, 0);
  assert.equal((await w.call('/v1/health', null, { method: 'GET' })).status, 200);
  await w.close();
});
test('worker: handler misbehaviour yields generic errors and redacts the token', async () => {
  const circ = {}; circ.self = circ;
  const routes = {
    boom: async () => { throw new Error(`secret ${WT}`); }, client: async () => { throw Object.assign(new Error(`nope ${WT}`), { status: 404 }); },
    weird: async () => { throw Object.assign(new Error('weird'), { status: 999 }); }, str: async () => { throw 'plain'; },
    circ: async () => circ, big: async () => ({ n: 10n }), text: async () => 'x', arr: async () => [1, 2], okfalse: async () => ({ ok: false, error: 'bad' }),
  };
  const w = await boot({}, { routes });
  const g = async r => w.call(`/v1/fs/${r}`, {});
  let r = await g('boom'); assert.equal(r.status, 500); assert.ok(!JSON.stringify(r.body).includes(WT) && r.body.error === 'Internal error');
  r = await g('client'); assert.equal(r.status, 404); assert.ok(!JSON.stringify(r.body).includes(WT));
  for (const n of ['weird', 'str', 'circ', 'big']) assert.equal((await g(n)).status, 500, n);
  for (const n of ['text', 'arr']) assert.equal((await g(n)).status, 200, n);
  assert.equal((await g('okfalse')).body.ok, false);
  await w.close();
});
test('worker: stop() completes with a hung request in flight, survives a failing module close, and is idempotent', { timeout: 15000 }, async () => {
  const w = await boot({}, { routes: { hang: () => new Promise(() => {}) }, close: async () => { throw new Error('close failed'); } });
  const req = fetch(`${w.base}/v1/fs/hang`, { method: 'POST', headers: { Authorization: `Bearer ${WT}` }, body: '{}' }).catch(() => 'aborted');
  await sleep(50);
  const t0 = Date.now();
  const p = w.close();
  assert.equal(w.worker.stop(), p);
  await p;
  assert.ok(Date.now() - t0 < 6000);
  assert.equal(await req, 'aborted');
});
test('worker: module load failures are isolated and reported', async () => {
  const importer = async n => ({
    shell: { createModule: async () => { throw new Error('boom '.repeat(100)); } },
    fs: { createModule: async () => ({}) }, browser: { createModule: 'nope' },
  }[n] ?? Promise.reject(new Error('cannot open desktop')));
  const w = await boot({ WORKER_DISABLE: 'desktop' }, { importer });
  const h = await w.call('/v1/health', null, { method: 'GET' });
  assert.deepEqual(h.body.capabilities, { shell: false, fs: false, browser: false, desktop: false });
  assert.ok(Object.values(w.worker.problems).every(p => p.length <= 200));
  assert.equal((await w.call('/v1/fs/read', {})).status, 404);
  assert.equal((await w.call('/v1/desktop/click', {})).status, 403);
  await w.close();
});
test('worker: token rotation lockout, Retry-After, success reset and clock recovery', async () => {
  const now = clock(1_000_000);
  const OLD = 'old-token-'.repeat(4), NEW = WT;
  const w = await boot({}, { now });
  const c1 = createRemote({ config: { remoteWorkerUrl: w.base, remoteWorkerToken: OLD } });
  for (let i = 0; i < 5; i++) {
    const e = await c1.refresh().catch(x => x);
    assert.match(e.message, /Unauthorized/); assert.ok(!e.message.includes(OLD) && !e.message.includes(NEW));
  }
  const c2 = createRemote({ config: { remoteWorkerUrl: w.base, remoteWorkerToken: NEW } });
  await assert.rejects(c2.refresh(), /Too many failed attempts/);
  const direct = await w.call('/v1/health', null, { method: 'GET' });
  assert.equal(direct.status, 429); assert.ok(Number(direct.headers.get('retry-after')) >= 1);
  now.add(60_001);
  assert.equal((await c2.refresh()).fs, true);
  for (let i = 0; i < 4; i++) await w.call('/v1/health', null, { method: 'GET', token: 'bad' });
  assert.equal((await w.call('/v1/health', null, { method: 'GET' })).status, 200);
  for (let i = 0; i < 4; i++) await w.call('/v1/health', null, { method: 'GET', token: 'bad' });
  assert.equal((await w.call('/v1/health', null, { method: 'GET' })).status, 200);
  await w.close();
});

/* ================================ GUI ================================ */
function png(width, height, pad = 0) {
  const b = Buffer.alloc(32 + pad);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  return b;
}
function gworker(over = {}) {
  const calls = [];
  return Object.assign({ calls, screenshotDesktop: async () => ({ base64: png(1000, 500).toString('base64') }),
    click: async a => { calls.push(['click', a]); }, type: async a => { calls.push(['type', a]); }, key: async a => { calls.push(['key', a]); }, scroll: async a => { calls.push(['scroll', a]); } }, over);
}
function gollama({ replies = ['x'], chat } = {}) {
  const requests = []; let i = 0;
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(url).pathname; requests.push(p);
    if (p === '/api/tags') return { ok: true, status: 200, json: async () => ({ models: [{ name: 'vision' }] }) };
    if (chat) return chat(init, i++);
    const content = typeof replies === 'function' ? replies(i) : replies[Math.min(i, replies.length - 1)]; i++;
    return { ok: true, status: 200, json: async () => ({ message: { content } }) };
  };
  return { fetchImpl, chats: () => requests.filter(r => r === '/api/chat').length, requests };
}
const gcfg = (x = {}) => ({ guiModel: 'vision', guiSettleMs: 0, ...x });
const qw = a => `<tool_call>${JSON.stringify({ name: 'computer_use', arguments: a })}</tool_call>`;
const gui = (o, w, x) => createGui({ config: gcfg(x), fetchImpl: o.fetchImpl, worker: w });
test('gui: garbage screenshots stop the run before the model is asked, and the run lock is released', async () => {
  const shots = {
    empty: async () => ({ base64: '' }), notImage: async () => ({ base64: Buffer.from('hello world').toString('base64') }),
    huge: async () => ({ bytes: png(10, 10, 13 * 1024 * 1024) }), pathOnly: async () => ({ path: '/x.png' }), throws: async () => { throw new Error('display gone'); },
    hang: () => new Promise(() => {}), emptyFetched: async () => ({ path: '/x' }),
  };
  for (const [name, fn] of Object.entries(shots)) {
    const o = gollama(); const w = gworker({ screenshotDesktop: fn, fetchScreenshotFile: name === 'emptyFetched' ? async () => ({}) : undefined });
    const g = gui(o, w, { guiStepTimeoutMs: 60 });
    const r = await g.execute('gui_do', { goal: 'x' });
    assert.equal(r.success, false, name);
    assert.equal(o.chats(), 0, name); assert.equal(w.calls.length, 0, name);
    w.screenshotDesktop = async () => ({ base64: png(100, 100).toString('base64') });
    o.requests.length = 0;
    assert.equal((await g.execute('gui_do', { goal: 'x' })).steps.length > 0, true, name);
  }
});
test('gui: garbage model replies stop cleanly and never click', async () => {
  const bads = [
    { chat: async () => ({ ok: false, status: 500, json: async () => ({}) }) }, { chat: async () => ({ ok: true, json: async () => { throw new SyntaxError('bad'); } }) },
    { chat: async () => ({ ok: true, json: async () => ({}) }) }, { chat: async () => ({ ok: true, json: async () => ({ message: { content: 42 } }) }) },
  ];
  for (const b of bads) { const w = gworker(); const r = await gui(gollama(b), w).execute('gui_do', { goal: 'x' }); assert.equal(r.success, false); assert.equal(w.calls.length, 0); }
  for (const reply of ['no json here', qw({ action: 'left_click', coordinate: [5000, 5000] }), qw({ action: 'left_click', coordinate: ['a', 'b'] }), qw({ action: 'explode' }), '{"a":'.repeat(500)]) {
    const o = gollama({ replies: [reply] }); const w = gworker();
    const r = await gui(o, w).execute('gui_do', { goal: 'x' });
    assert.equal(r.success, false); assert.equal(o.chats(), 3); assert.equal(w.calls.length, 0);
  }
});
test('gui: a huge brace-only reply is parsed in bounded time', () => {
  const p = createQwenParser();
  const t0 = Date.now();
  p.parse('{'.repeat(40_000), { width: 100, height: 100 });
  assert.ok(Date.now() - t0 < 300, `took ${Date.now() - t0} ms`);
});
test('gui: model/action timeouts, repeats and time budget end the run', async () => {
  let o = gollama({ chat: (init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason))) });
  let r = await gui(o, gworker(), { guiStepTimeoutMs: 60 }).execute('gui_do', { goal: 'x' });
  assert.match(r.finalNote, /timed out/);
  const w = gworker({ click: async () => new Promise(() => {}) });
  r = await gui(gollama({ replies: [qw({ action: 'left_click', coordinate: [10, 10] })] }), w, { guiStepTimeoutMs: 60 }).execute('gui_do', { goal: 'x' });
  assert.match(r.finalNote, /desktop action failed/);
  o = gollama({ replies: [qw({ action: 'left_click', coordinate: [10, 10] })] });
  r = await gui(o, gworker()).execute('gui_do', { goal: 'x', maxSteps: 30 });
  assert.match(r.finalNote, /repeated identical/); assert.equal(o.chats(), 3);
  let n = 0;
  o = gollama({ replies: () => qw({ action: 'left_click', coordinate: [++n, 10] }) });
  r = await gui(o, gworker({ click: async () => { await sleep(40); } }), { guiTotalTimeoutMs: 100 }).execute('gui_do', { goal: 'x', maxSteps: 30 });
  assert.match(r.finalNote, /Time limit|timed out/);
  assert.ok(r.steps.length < 30);
});
test('gui: cancel before and between steps; step limits are clamped', async () => {
  let o = gollama({ replies: ['x'] });
  const pre = AbortSignal.abort();
  assert.equal((await gui(o, gworker()).execute('gui_do', { goal: 'x' }, { signal: pre })).finalNote, 'Cancelled');
  assert.equal(o.chats(), 0);
  const ac = new AbortController(); let n = 0;
  o = gollama({ replies: () => qw({ action: 'left_click', coordinate: [++n, 3] }) });
  const w = gworker({ click: async () => { ac.abort(); } });
  const r = await gui(o, w).execute('gui_do', { goal: 'x', maxSteps: 30 }, { signal: ac.signal });
  assert.equal(r.finalNote, 'Cancelled'); assert.equal(o.chats(), 1);
  for (const [ms, max] of [[0, 1], [-3, 1], [31, 30], [1000, 30]]) { n = 0; o = gollama({ replies: () => qw({ action: 'left_click', coordinate: [++n, 3] }) }); await gui(o, gworker()).execute('gui_do', { goal: 'x', maxSteps: ms }); assert.equal(o.chats(), max, String(ms)); }
});
test('gui: cancelling interrupts an in-flight model request promptly', async () => {
  const o = gollama({ chat: init => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason))) });
  const ac = new AbortController(); setTimeout(() => ac.abort(), 50);
  const t0 = Date.now();
  await gui(o, gworker(), { guiStepTimeoutMs: 1500 }).execute('gui_do', { goal: 'x' }, { signal: ac.signal });
  assert.ok(Date.now() - t0 < 600, `${Date.now() - t0} ms`);
});
test('gui: concurrent runs are refused and invalid arguments never start a run', async () => {
  const gate = deferred();
  const o = gollama({ replies: [qw({ action: 'terminate', status: 'success', note: 'ok' })] });
  const g = gui(o, gworker({ screenshotDesktop: async () => { await gate.promise; return { base64: png(10, 10).toString('base64') }; } }));
  const first = g.execute('gui_do', { goal: 'a' });
  await sleep(20);
  await assert.rejects(g.execute('gui_do', { goal: 'b' }), /already in progress/);
  gate.resolve(); assert.equal((await first).success, true);
  assert.equal((await g.execute('gui_do', { goal: 'c' })).success, true);
  const before = o.requests.length;
  for (const a of [{}, { goal: '' }, { goal: '  ' }, { goal: 'x'.repeat(2001) }, { goal: 5 }, { goal: 'x', maxSteps: 2.5 }, { goal: 'x', maxSteps: '3' }, { goal: 'x', maxSteps: NaN }, { goal: 'x', maxSteps: Infinity }, { goal: 'x', extra: 1 }, [], null])
    await assert.rejects(g.execute('gui_do', a), undefined, JSON.stringify(a));
  await assert.rejects(g.execute('nope', { goal: 'x' }), /Unknown tool/);
  assert.equal(o.requests.length, before);
  assert.deepEqual(createGui({ config: gcfg({ guiBaseUrl: 'http://evil.example.com:11434' }), worker: gworker() }).definitions(), []);
  assert.deepEqual(createGui({ config: gcfg() }).definitions(), []);
});
test('gui: typed secrets never appear in results; over-long text is capped; probe survives garbage', async () => {
  const w = gworker();
  const o = gollama({ replies: [qw({ action: 'type', text: 'hunter2'.repeat(1000) }), qw({ action: 'terminate', status: 'success' })] });
  const r = await gui(o, w).execute('gui_do', { goal: 'x' });
  assert.ok(!JSON.stringify(r).includes('hunter2')); assert.equal(w.calls[0][1].text.length, 2000);
  for (const tags of [async () => ({ ok: true, json: async () => { throw new Error('x'); } }), async () => ({ ok: true, json: async () => ({ models: 'x' }) }), async () => ({ ok: false, status: 500 }), async () => ({ ok: true, json: async () => ({ models: [null, 5, {}] }) })]) {
    const g = createGui({ config: gcfg(), fetchImpl: tags, worker: w });
    assert.equal((await g.probe()).connected, false);
  }
});

/* ================================ TELEGRAM ================================ */
const TG = '123456789:AAFakeTokenForTestsOnly_0123456789abc';
const OWNER = 4242;
const jr = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const tmsg = (id, o = {}) => ({ update_id: id, message: { message_id: id, text: 'hello', from: { id: OWNER, is_bot: false }, chat: { id: OWNER, type: 'private' }, ...o } });
function tgfix({ agentFn = async () => 'ok', offset, offsetGet, offsetSet, scripted = {}, updates = [] } = {}) {
  const calls = []; const sleeps = []; const events = []; let stored = offset ?? 0;
  let polls = 0, maxPolls = 0;
  const store = { audit: async e => { events.push(e); }, getTelegramOffset: offsetGet ?? (async () => stored), setTelegramOffset: offsetSet ?? (async n => { stored = n; }) };
  const agentCalls = [];
  const agent = { run: async i => { agentCalls.push({ ...i, stored }); return agentFn(i); } };
  const fetchImpl = async (url, init) => {
    const method = url.split('/').pop(); const body = JSON.parse(init.body); calls.push({ method, body });
    const s = scripted[method]?.shift();
    if (s) { if (s instanceof Error) throw s; if (typeof s === 'function') return s(init); return s; }
    if (method === 'getMe') return jr(200, { ok: true, result: { is_bot: true, username: 'b' } });
    if (method === 'getUpdates') {
      if (updates.length) return jr(200, { ok: true, result: updates.shift() });
      polls++; maxPolls = Math.max(maxPolls, polls);
      return new Promise((_, rej) => init.signal.addEventListener('abort', () => { polls--; rej(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true }));
    }
    return jr(200, { ok: true, result: true });
  };
  const tg = createTelegram({ config: { telegramEnabled: true, telegramBotToken: TG, telegramOwnerIds: [OWNER] }, store, agent, fetchImpl, sleep: async ms => { sleeps.push(ms); } });
  return { tg, calls, sleeps, events, agentCalls, store, get maxPolls() { return maxPolls; }, sends: () => calls.filter(c => c.method === 'sendMessage'), stored: () => stored };
}
test('telegram: stop() during an in-flight turn is bounded, drops the late reply and stops all traffic', { timeout: 15000 }, async () => {
  const gate = deferred();
  const f = tgfix({ agentFn: () => gate.promise, updates: [[tmsg(1)]] });
  await f.tg.start();
  await until(() => f.agentCalls.length === 1);
  const t0 = Date.now();
  const st = await f.tg.stop();
  assert.ok(Date.now() - t0 < 4000); assert.equal(st.running, false);
  gate.resolve('late reply'); await sleep(100);
  const n = f.calls.length; await sleep(100);
  assert.equal(f.sends().length, 0); assert.equal(f.calls.length, n);
});
test('telegram: stop() returns even when the transport ignores abort', { timeout: 15000 }, async () => {
  const f = tgfix({ scripted: { getUpdates: [() => new Promise(() => {})] } });
  await f.tg.start();
  const t0 = Date.now();
  assert.equal((await f.tg.stop()).running, false);
  assert.ok(Date.now() - t0 < 4000);
});
test('telegram: stop() then start() while a turn is in flight must not leave two pollers', { timeout: 20000 }, async () => {
  const gate = deferred();
  const f = tgfix({ agentFn: () => gate.promise, updates: [[tmsg(1)]] });
  await f.tg.start();
  await until(() => f.agentCalls.length === 1);
  await f.tg.stop();
  await f.tg.start();
  await until(() => f.maxPolls >= 1);
  gate.resolve('x'); await sleep(200);
  const max = f.maxPolls;
  await f.tg.stop();
  assert.ok(max <= 1, `${max} concurrent getUpdates`);
});
test('telegram: garbage Bot API answers never crash the loop, leak the token or call the agent', async () => {
  const big = 99999;
  const f = tgfix({ scripted: { getUpdates: [
    { status: 200, ok: true, json: async () => { throw new Error('not json'); } },
    jr(200, { ok: true, result: {} }), jr(200, { ok: true, result: [null, 5, 'x', { update_id: '7' }, { update_id: 1.5 }, { update_id: 2 ** 60 }, { update_id: 9 }] }),
    jr(502, { ok: false }), jr(409, { ok: false, error_code: 409 }), jr(429, { ok: false, error_code: 429, parameters: { retry_after: big } }),
    new Error(`connect failed ${TG}`),
  ] } });
  await f.tg.start();
  await until(() => f.calls.filter(c => c.method === 'getUpdates').length >= 8);
  await f.tg.stop();
  assert.equal(f.agentCalls.length, 0);
  assert.ok(f.sleeps.includes(120_000));
  assert.ok(!JSON.stringify(f.tg.status()).includes(TG) && !JSON.stringify(f.events).includes(TG));
});
test('telegram: offset is persisted before the agent runs; garbage stored offsets are ignored; restart does not replay', async () => {
  const f = tgfix({ updates: [[tmsg(5)]] });
  await f.tg.start(); await until(() => f.agentCalls.length === 1); await f.tg.stop();
  assert.equal(f.agentCalls[0].stored, 6);
  const f2 = tgfix({ offset: 6, updates: [[tmsg(5)]] });
  await f2.tg.start(); await until(() => f2.calls.filter(c => c.method === 'getUpdates').length >= 2).catch(() => {}); await f2.tg.stop();
  assert.equal(f2.agentCalls.length, 0);
  assert.equal(f2.calls.find(c => c.method === 'getUpdates').body.offset, 6);
  for (const v of ['abc', -5, 1.5, 1e20, null, NaN]) {
    const g = tgfix({ offsetGet: async () => v }); await g.tg.start(); await g.tg.stop();
    assert.ok(!('offset' in g.calls.find(c => c.method === 'getUpdates').body), String(v));
  }
  const h = tgfix({ offsetGet: async () => { throw new Error('x'); }, offsetSet: async () => { throw new Error('y'); }, updates: [[tmsg(1)]] });
  await h.tg.start(); await until(() => h.agentCalls.length === 1); await h.tg.stop();
  assert.ok(h.tg.status().warnings.length >= 1);
});
test('telegram: huge replies are truncated to 10 chunks of at most 4096 and never split a surrogate pair', async () => {
  const f = tgfix({ agentFn: async () => 'a'.repeat(1_000_000) });
  assert.equal(await f.tg.handleUpdate(tmsg(1)), 'replied');
  const s = f.sends(); assert.equal(s.length, 10);
  assert.ok(s.every(x => x.body.text.length <= 4096)); assert.ok(s.at(-1).body.text.endsWith('[truncated]'));
  const t0 = Date.now();
  const chunks = chunkText('\u{1F600}'.repeat(30_000));
  assert.ok(chunks.every(c => c.isWellFormed() && c.length <= 4096));
  assert.ok(Date.now() - t0 < 2000);
});
test('telegram: send failures are not repeated unsafely and later chunks are skipped', async () => {
  let f = tgfix({ agentFn: async () => 'a'.repeat(5000), scripted: { sendMessage: [jr(200, { ok: true }), new Error(`net ${TG}`)] } });
  assert.equal(await f.tg.handleUpdate(tmsg(1)), 'send_failed'); assert.equal(f.sends().length, 2);
  f = tgfix({ scripted: { sendMessage: [jr(400, { ok: false, error_code: 400, description: 'too long' })] } });
  assert.equal(await f.tg.handleUpdate(tmsg(1)), 'send_failed'); assert.equal(f.sends().length, 1);
  f = tgfix({ scripted: { sendMessage: [1, 2, 3].map(() => jr(429, { ok: false, error_code: 429, parameters: { retry_after: 3 } })) } });
  assert.equal(await f.tg.handleUpdate(tmsg(1)), 'send_failed'); assert.equal(f.sends().length, 3);
  assert.ok(!JSON.stringify(f.events).includes(TG));
});
test('telegram: malformed updates and spoofed identities are ignored or rejected', async () => {
  const f = tgfix();
  for (const u of [null, 'x', [], {}, { update_id: '1' }, { update_id: 1.5 }, { update_id: NaN }]) assert.equal(await f.tg.handleUpdate(u), 'ignored');
  assert.equal(await f.tg.handleUpdate(tmsg(0)), 'duplicate');
  assert.equal(await f.tg.handleUpdate(tmsg(2, { from: { id: String(OWNER), is_bot: false } })), 'rejected');
  assert.equal(await f.tg.handleUpdate(tmsg(3, { chat: { id: String(OWNER), type: 'private' } })), 'rejected');
  assert.equal(await f.tg.handleUpdate(tmsg(4, { text: { x: 1 } })), 'ignored');
  assert.equal(await f.tg.handleUpdate(tmsg(10)), 'replied');
  assert.equal(await f.tg.handleUpdate(tmsg(9)), 'duplicate');
  assert.equal(f.agentCalls.length, 1);
});

/* ================================ RECONCILE ================================ */
async function rfix() {
  const dir = await tempDir();
  const store = await createStore({ dataDir: dir });
  const mkJob = async (id, status, extra = {}) => { await store.enqueueSms({ id, status: 'queued', createdAt: '2026-12-18T00:00:00Z', from: '+15550001111', to: '+15550002222', body: 'b', ...extra }); if (status !== 'queued') await store.updateSms(id, { status }); };
  return { dir, store, mkJob, lines: [], out(l) { this.lines.push(l); } };
}
test('reconcile: crash between budget release and the job update does not double release on retry', async () => {
  const f = await rfix();
  await f.mkJob('j', 'sending', { reservedDate: '2026-12-18', reservedSegments: 2, segments: 2 });
  await f.store.reserveSmsBudget({ segments: 5, limit: 10, date: '2026-12-18' });
  const crashing = Object.assign(Object.create(f.store), { updateSms: async () => { throw new Error('disk gone'); } });
  const argv = ['resolve', 'j', '--as', 'not-sent', '--note', 'n', '--release-budget', '--yes'];
  await assert.rejects(reconcileRun(argv, { store: crashing, out: l => f.out(l) }), /disk gone/);
  assert.equal((await f.store.getUsage('2026-12-18')).segments, 3);
  assert.equal(await reconcileRun(argv, { store: f.store, out: l => f.out(l) }), 0);
  assert.equal((await f.store.getUsage('2026-12-18')).segments, 3);
  assert.equal((await f.store.getSmsJob('j')).status, 'failed');
  await f.store.close();
});
test('reconcile: concurrent resolves of one job release its reservation once', async () => {
  const f = await rfix();
  await f.mkJob('j', 'sending', { reservedDate: '2026-12-18', reservedSegments: 2, segments: 2 });
  await f.store.reserveSmsBudget({ segments: 5, limit: 10, date: '2026-12-18' });
  const argv = ['resolve', 'j', '--as', 'not-sent', '--note', 'n', '--release-budget', '--yes'];
  await Promise.all([reconcileRun(argv, { store: f.store, out: () => {} }), reconcileRun(argv, { store: f.store, out: () => {} })]);
  assert.equal((await f.store.getUsage('2026-12-18')).segments, 3);
  await f.store.close();
});
test('reconcile: hostile ids, huge notes and bad arguments change nothing', async () => {
  const f = await rfix();
  await f.mkJob('j', 'processing');
  const base = { store: f.store, out: l => f.out(l) };
  for (const id of ['__proto__', 'constructor', 'x'.repeat(5000), 'a\0b']) {
    const code = await reconcileRun(['resolve', id, '--as', 'sent', '--note', 'n', '--yes'], base).catch(() => 'threw');
    assert.notEqual(code, 0, id);
  }
  assert.equal(await reconcileRun(['resolve', 'j', '--as', 'sent', '--note', 'n'.repeat(5000), '--yes'], base), 0);
  assert.equal((await f.store.getSmsJob('j')).reconcileNote.length, 512);
  for (const argv of [['--note'], ['resolve', 'j', '--as', 'sent', '--note', '--yes'], ['--bogus'], ['resolve'], ['resolve', 'j', '--as', 'sent', '--note', '  '], ['resolve', 'j', '--as', 'sent', '--note', 'n', '--release-budget']]) assert.equal(await reconcileRun(argv, base), 2, argv.join(' '));
  assert.equal(await f.store.countSmsJobs(), 1);
  await f.store.close();
});
test('store: audit/memory text with a long unbroken run is sanitized in bounded time', async () => {
  const dir = await tempDir();
  const store = await createStore({ dataDir: dir });
  const t0 = Date.now();
  await store.audit({ type: 'x', reason: 'n'.repeat(20_000) });
  const ms = Date.now() - t0;
  await store.close();
  assert.ok(ms < 300, `took ${ms} ms`);
});
test('reconcile: list does not pass terminal control sequences through', async () => {
  const f = await rfix();
  await f.mkJob('j', 'processing', { error: 'bad \u001b[2J\u001b]0;pwned\u0007 end' });
  await reconcileRun(['list'], { store: f.store, out: l => f.out(l) });
  assert.ok(!f.lines.join('\n').includes('\u001b'));
  await f.store.close();
});
test('reconcile: main refuses a corrupt state, a live lock and a file as data dir, leaving them untouched', async () => {
  const bad = await tempDir();
  await writeFile(path.join(bad, 'state.json'), '{"version":1,"mess');
  const lines = [];
  assert.equal(await reconcileMain(['--data-dir', bad, 'list'], l => lines.push(l)), 4);
  assert.equal(await readFile(path.join(bad, 'state.json'), 'utf8'), '{"version":1,"mess');
  const live = await tempDir();
  const store = await createStore({ dataDir: live });
  assert.equal(await reconcileMain(['--data-dir', live, 'list'], () => {}), 4);
  await store.audit({ type: 'still_works' });
  await store.close();
  const parent = await tempDir(); const file = path.join(parent, 'f.txt'); await writeFile(file, 'x');
  assert.equal(await reconcileMain(['--data-dir', file, 'list'], () => {}), 4);
  assert.equal(await reconcileMain(['list'], () => {}), 2);
});

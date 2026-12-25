import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrders, toCents } from '../src/orders.js';

const dir = () => mkdtemp(join(tmpdir(), 'orders-'));
const cfg = { ordersPerOrderLimitUsd: 50, ordersDailyLimitUsd: 80 };
const buy = (o, amountUsd, extra = {}) => o.authorize({ merchant: 'shop.example.com', amountUsd, description: 'thing', ...extra });

test('disabled until limits set', async () => {
  const o = await createOrders({ dataDir: await dir() });
  assert.equal(o.status().enabled, false);
  await assert.rejects(buy(o, 1), /disabled/);
  const half = await createOrders({ dataDir: await dir(), config: { ordersPerOrderLimitUsd: 10 } });
  await assert.rejects(buy(half, 1), /disabled/);
});

test('limits and amount validation', async () => {
  const o = await createOrders({ dataDir: await dir(), config: cfg });
  for (const bad of [0, -1, NaN, Infinity, '5', 1.005, null]) await assert.rejects(buy(o, bad));
  await assert.rejects(buy(o, 50.01), /per-order/);
  await assert.rejects(o.authorize({ merchant: '', amountUsd: 5 }), /merchant/);
  await assert.rejects(buy(o, 5, { currency: 'EUR' }), /USD/);
  const a = await buy(o, 50);
  assert.match(a.id, /^ord_/);
  assert.equal(a.amountUsd, 50);
  await assert.rejects(buy(o, 30.01), /today/);
  await buy(o, 30);
  assert.equal(o.status().spentTodayUsd, 80);
});

test('cents math has no float drift', async () => {
  assert.equal(toCents(0.1 + 0.2 > 0 ? 19.99 : 0), 1999);
  const o = await createOrders({ dataDir: await dir(), config: { ordersPerOrderLimitUsd: 1, ordersDailyLimitUsd: 0.3 } });
  await buy(o, 0.1); await buy(o, 0.2);
  assert.equal(o.status().spentTodayUsd, 0.3);
  await assert.rejects(buy(o, 0.01), /today/);
});

test('day rollover uses local day', async () => {
  let t = new Date(2026, 5, 1, 12, 0, 0).getTime();
  const o = await createOrders({ dataDir: await dir(), config: cfg, now: () => t });
  await buy(o, 50); await buy(o, 30);
  await assert.rejects(buy(o, 1), /today/);
  t = new Date(2026, 5, 2, 0, 0, 1).getTime();
  assert.equal(o.status().spentTodayUsd, 0);
  await buy(o, 20);
  assert.equal(o.list({ days: 5 }).length, 3);
});

test('merchant allow list', async () => {
  const o = await createOrders({ dataDir: await dir(), config: { ...cfg, ordersAllowedMerchants: ['example.com', 'Pizza Place'] } });
  await buy(o, 5);
  await o.authorize({ merchant: 'https://www.example.com/cart', amountUsd: 5, description: 'x' });
  await o.authorize({ merchant: 'pizza place', amountUsd: 5, description: 'x' });
  await assert.rejects(o.authorize({ merchant: 'evilexample.com', amountUsd: 5, description: 'x' }), /allowed/);
});

test('idempotent by key', async () => {
  const o = await createOrders({ dataDir: await dir(), config: cfg });
  const a = await buy(o, 40, { key: 'k1' });
  const b = await buy(o, 40, { key: 'k1' });
  assert.equal(a.id, b.id);
  assert.equal(o.status().spentTodayUsd, 40);
  await assert.rejects(buy(o, 41, { key: 'k1' }), /different/);
  await o.report({ id: a.id, outcome: 'failed' });
  const c = await buy(o, 40, { key: 'k1' });
  assert.notEqual(c.id, a.id);
});

test('release, report and totals', async () => {
  const o = await createOrders({ dataDir: await dir(), config: cfg });
  const a = await buy(o, 30); const b = await buy(o, 20);
  await o.release(a.id, 'cancelled');
  assert.equal(o.status().spentTodayUsd, 20);
  const done = await o.report({ id: b.id, outcome: 'completed', note: 'conf 123' });
  assert.equal(done.status, 'completed');
  await assert.rejects(o.report({ id: b.id, outcome: 'failed' }), /Cannot fail/);
  await assert.rejects(o.release(b.id), /Cannot release/);
  await assert.rejects(o.report({ id: 'nope', outcome: 'failed' }), /not found/);
  await assert.rejects(o.report({ id: b.id, outcome: 'maybe' }), /outcome/);
  assert.deepEqual(o.totals(), { authorizedUsd: 0, completedUsd: 20, spentTodayUsd: 20, count: 2 });
});

test('persists across reopen, atomic, bounded', async () => {
  const d = await dir();
  let o = await createOrders({ dataDir: d, config: cfg });
  const a = await buy(o, 25);
  o = await createOrders({ dataDir: d, config: cfg });
  assert.equal(o.status().spentTodayUsd, 25);
  assert.equal(o.list()[0].id, a.id);
  assert.ok(!(await readdir(d)).some(f => f.endsWith('.tmp')));
  const big = await createOrders({ dataDir: await dir(), config: { ordersPerOrderLimitUsd: 1, ordersDailyLimitUsd: 100000 } });
  for (let i = 0; i < 520; i++) await buy(big, 0.01);
  assert.equal(big.totals().count, 500);
});

test('corrupt file is quarantined', async () => {
  const d = await dir();
  await writeFile(join(d, 'orders.json'), '{not json');
  const o = await createOrders({ dataDir: d, config: cfg });
  assert.match(o.loadError, /quarantined/);
  assert.equal(o.totals().count, 0);
  assert.ok((await readdir(d)).some(f => f.includes('.corrupt-')));
  // Spend history is unknown after a corrupt file, so purchases fail closed until the operator acts.
  await assert.rejects(buy(o, 5), /blocked/);
});
test('merchant allow list rejects spoofed hosts', async () => {
  const o = await createOrders({ dataDir: await dir(), config: { ...cfg, ordersAllowedMerchants: ['allowed.com'] } });
  for (const m of ['https://evil.com\\.allowed.com', 'evil.com .allowed.com', 'x@evil.com:80.allowed.com']) {
    await assert.rejects(o.authorize({ merchant: m, amountUsd: 5, description: 'x' }), /merchant|allowed/);
  }
  await o.authorize({ merchant: 'shop.allowed.com', amountUsd: 5, description: 'x' });
});

test('tool definitions and validation', async () => {
  const o = await createOrders({ dataDir: await dir(), config: cfg });
  const t = o.tools();
  assert.deepEqual(t.definitions.map(x => x.function.name), ['order_authorize', 'order_report']);
  const desc = t.definitions[0].function.description;
  assert.match(desc, /BEFORE submitting/);
  assert.match(desc, /MUST NOT submit/);
  const { approval } = await t.execute('order_authorize', { merchant: 'a.com', amountUsd: 12.5, description: 'x' });
  assert.equal(approval.amountUsd, 12.5);
  await assert.rejects(t.execute('order_authorize', { merchant: 'a.com', amountUsd: '12', description: 'x' }), /Invalid amountUsd/);
  await assert.rejects(t.execute('order_authorize', { merchant: 'a.com', description: 'x' }), /Missing/);
  await assert.rejects(t.execute('order_authorize', { merchant: 'a.com', amountUsd: 1, description: 'x', card: '4111' }), /Unknown tool argument/);
  await assert.rejects(t.execute('nope', {}), /Unknown tool/);
  const { order } = await t.execute('order_report', { id: approval.id, outcome: 'completed' });
  assert.equal(order.status, 'completed');
  await assert.rejects(t.execute('order_report', { id: approval.id, outcome: 'x' }), /Invalid outcome/);
});

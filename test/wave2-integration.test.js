import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApplication } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createStore } from '../src/store.js';
import { createScheduler } from '../src/scheduler.js';
import { createTools } from '../src/connectors/index.js';

async function setup(t, extra = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'abliter-w2-'));
  const config = { ...loadConfig({ ADMIN_TOKEN: 'a'.repeat(64), DATA_DIR: dataDir, SHELL_ENABLED: 'false' }), port: 0, webhookPort: 0 };
  const store = await createStore({ dataDir });
  const cleanups = [];
  t.after(async () => { for (const fn of cleanups.reverse()) await fn(); await store.close().catch(() => {}); await rm(dataDir, { recursive: true, force: true }); });
  return { dataDir, config, store, cleanups, ...extra };
}

test('store: listMemory, getSmsJob, createPreparedSms and idempotent releaseSmsReservation', async t => {
  const { store } = await setup(t);
  await store.setMemory('dentist', 'Dr Lee on Tuesday');
  assert.deepEqual(await store.listMemory(), [{ key: 'dentist', value: 'Dr Lee on Tuesday' }]);
  assert.equal(await store.createPreparedSms({ id: 'reminder-1', from: '+15555550100', to: '+15555550200', status: 'prepared', response: 'Reminder: x', createdAt: new Date().toISOString() }), true);
  assert.equal(await store.createPreparedSms({ id: 'reminder-1', from: 'a', to: 'b', status: 'prepared', response: 'dup' }), false);
  await assert.rejects(store.createPreparedSms({ id: 'r2', status: 'queued', response: 'x' }));
  assert.equal((await store.getSmsJob('reminder-1')).response, 'Reminder: x');
  assert.equal(await store.getSmsJob('missing'), null);
  assert.equal(await store.countSmsJobs(), 1);
  assert.equal(await store.reserveAndMarkSending({ jobId: 'reminder-1', segments: 2, limit: 10, date: '2026-12-18' }), 'reserved');
  assert.equal((await store.getUsage('2026-12-18')).segments, 2);
  assert.equal(await store.releaseSmsReservation({ jobId: 'reminder-1' }), 'released');
  assert.equal((await store.getUsage('2026-12-18')).segments, 0);
  assert.equal(await store.releaseSmsReservation({ jobId: 'reminder-1' }), 'already_released');
  assert.equal((await store.getUsage('2026-12-18')).segments, 0);
});

test('registry exposes memory_search, reminders and a disabled browser truthfully', async t => {
  const { dataDir, config, store } = await setup(t);
  const scheduler = await createScheduler({ dataDir });
  const tools = createTools({ config, store, scheduler });
  const names = tools.definitions().map(d => d.function.name);
  for (const n of ['memory_search', 'reminder_create', 'reminder_list', 'reminder_cancel']) assert.ok(names.includes(n), n);
  assert.ok(!names.some(n => n.startsWith('browser_')));
  const status = await tools.status();
  assert.equal(status.find(c => c.name === 'browser').state, 'disabled');
  await store.setMemory('pet', 'cat named Miso');
  const found = await tools.execute('memory_search', { query: 'Miso' }, { conversationId: 'c' });
  assert.equal(found.results[0].key, 'pet');
  assert.equal(found.untrusted, true);
  const made = await tools.execute('reminder_create', { text: 'stretch', in_minutes: 5 }, { conversationId: 'console' });
  assert.ok(JSON.stringify(made).includes('stretch'));
});

test('server: reminders in status, console reminder delivery, google disconnect route', async t => {
  const { dataDir, config, store, cleanups } = await setup(t);
  const scheduler = await createScheduler({ dataDir });
  let disconnectArgs;
  const googleAuth = { status: async () => ({ configured: true, connected: true }), disconnect: async args => { disconnectArgs = args; return { disconnected: true, revoked: args.revoke }; } };
  const app = await createApplication({ config, store, scheduler, googleAuth, agent: { run: async () => 'x' }, tools: { definitions: () => [], status: async () => [] }, fetchImpl: async () => Response.json({ data: [] }) });
  const { admin } = await app.start();
  cleanups.push(() => app.close());
  const base = `http://127.0.0.1:${admin.port}`;
  const headers = { authorization: `Bearer ${config.adminToken}`, 'content-type': 'application/json' };
  await scheduler.create({ text: 'drink water', inMinutes: 0, channel: 'console', conversationId: 'console' });
  let status = await (await fetch(`${base}/api/status`, { headers })).json();
  assert.equal(status.reminders[0].text, 'drink water');
  assert.equal(typeof status.jobsTotal, 'number');
  // The worker interval is 2 s; wait for delivery.
  for (let i = 0; i < 30 && status.reminders[0].status !== 'delivered'; i++) { await new Promise(r => setTimeout(r, 250)); status = await (await fetch(`${base}/api/status`, { headers })).json(); }
  assert.equal(status.reminders[0].status, 'delivered');
  assert.ok((await store.getMessages('console')).some(m => m.content === 'Reminder: drink water'));
  const bad = await fetch(`${base}/api/auth/google/disconnect`, { method: 'POST', headers, body: JSON.stringify({ revoke: 'yes' }) });
  assert.equal(bad.status, 400);
  const ok = await fetch(`${base}/api/auth/google/disconnect`, { method: 'POST', headers, body: JSON.stringify({ revoke: true }) });
  assert.equal(ok.status, 200);
  assert.deepEqual(disconnectArgs, { revoke: true });
  assert.equal((await fetch(`${base}/api/auth/google/disconnect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
});

test('telegram: persisted offset in the store and strict config validation', async t => {
  const { store } = await setup(t);
  assert.equal(await store.getTelegramOffset(), 0);
  await store.setTelegramOffset(42);
  assert.equal(await store.getTelegramOffset(), 42);
  await assert.rejects(store.setTelegramOffset(-1));
  const base = { ADMIN_TOKEN: 'a'.repeat(64) };
  assert.throws(() => loadConfig({ ...base, TELEGRAM_ENABLED: 'true' }), /TELEGRAM_BOT_TOKEN/);
  assert.throws(() => loadConfig({ ...base, TELEGRAM_OWNER_IDS: 'abc' }), /TELEGRAM_OWNER_IDS/);
  const ok = loadConfig({ ...base, TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: '123456789:' + 'A'.repeat(35), TELEGRAM_OWNER_IDS: '111, 222' });
  assert.deepEqual(ok.telegramOwnerIds, [111, 222]);
});

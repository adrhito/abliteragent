import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createStore as openStore } from '../src/store.js';

const opened = new Map();
async function createStore(options) {
  const store = await openStore(options);
  const stores = opened.get(options.dataDir) ?? [];
  stores.push(store); opened.set(options.dataDir, stores);
  return store;
}

async function directory(t) {
  const prefix = join(tmpdir(), 'abliteragent-store-');
  const path = await mkdtemp(prefix);
  t.after(async () => {
    for (const store of opened.get(path) ?? []) await store.close();
    opened.delete(path);
    if (!resolve(path).startsWith(resolve(prefix))) throw new Error('Unexpected cleanup target.');
    await rm(path, { recursive: true, force: true });
  });
  return path;
}

test('messages, memories, SMS dedupe and usage persist through restart', async t => {
  const dataDir = await directory(t);
  let store = await createStore({ dataDir });
  await store.appendMessage('owner', { role: 'user', content: 'remember this' });
  await store.setMemory('preferences', 'tea');
  assert.equal(await store.enqueueSms({ id: 'one', status: 'queued', text: 'hello', createdAt: '2026-01-01' }), true);
  await store.updateSms('one', { status: 'sent', outboundSid: 'SMtest' });
  assert.equal(await store.reserveSmsBudget({ segments: 2, limit: 10, date: '2026-12-18' }), true);
  await store.close();
  store = await createStore({ dataDir });
  t.after(() => store.close());
  assert.deepEqual(await store.getMessages('owner'), [{ role: 'user', content: 'remember this' }]);
  assert.equal(await store.getMemory('preferences'), 'tea');
  assert.equal(await store.enqueueSms({ id: 'one', status: 'queued' }), false);
  assert.equal((await store.recentJobs())[0].status, 'sent');
  assert.deepEqual(await store.getUsage('2026-12-18'), { date: '2026-12-18', segments: 2 });
});

test('serialized concurrent reservations never exceed the daily limit', async t => {
  const store = await createStore({ dataDir: await directory(t) });
  t.after(() => store.close());
  const results = await Promise.all(Array.from({ length: 30 }, () => store.reserveSmsBudget({ segments: 1, limit: 7, date: '2026-12-18' })));
  assert.equal(results.filter(Boolean).length, 7);
  assert.equal((await store.getUsage('2026-12-18')).segments, 7);
  assert.equal(await store.reserveSmsBudget({ segments: 1, limit: 7, date: '2026-12-19' }), true);
});

test('single process lock rejects another worker and close allows restart', async t => {
  const dataDir = await directory(t);
  const first = await createStore({ dataDir });
  await assert.rejects(createStore({ dataDir }), /already locked/);
  await first.close();
  const second = await createStore({ dataDir });
  await second.close();
  await assert.rejects(second.setMemory('test', 'value'), /closed/);
});

test('corrupt primary is preserved and is never silently reset or replaced from backup', async t => {
  const dataDir = await directory(t);
  const store = await createStore({ dataDir });
  await store.setMemory('test', 'value');
  await store.close();
  const corrupt = '{"version":this is corrupted';
  await writeFile(join(dataDir, 'state.json'), corrupt);
  await assert.rejects(createStore({ dataDir }), /file preserved/);
  assert.equal(await readFile(join(dataDir, 'state.json'), 'utf8'), corrupt);
  assert.equal(JSON.parse(await readFile(join(dataDir, 'state.backup.json'), 'utf8')).version, 1);
});

test('invalid schema fails startup, and incomplete stale locks are not stolen', async t => {
  const dataDir = await directory(t);
  await writeFile(join(dataDir, 'state.json'), '{}');
  await assert.rejects(createStore({ dataDir }), /file preserved/);
  await writeFile(join(dataDir, 'store.lock'), '');
  await assert.rejects(createStore({ dataDir }), /incomplete store lock/);
});

test('concurrent message appends preserve every item and read results cannot mutate state', async t => {
  const store = await createStore({ dataDir: await directory(t) });
  t.after(() => store.close());
  await Promise.all(Array.from({ length: 15 }, (_, index) => store.appendMessage('owner', { role: 'user', content: String(index) })));
  const messages = await store.getMessages('owner');
  assert.equal(messages.length, 15);
  messages[0].content = 'modified';
  messages.push({ role: 'user', content: 'injected' });
  assert.equal((await store.getMessages('owner'))[0].content, '0');
  assert.equal((await store.getMessages('owner')).length, 15);
});

test('known credentials are redacted and audit excludes raw payloads', async t => {
  const dataDir = await directory(t);
  const store = await createStore({ dataDir });
  t.after(() => store.close());
  await store.setMemory('oauth_token', 'top-secret-token');
  await store.setMemory('settings', { password: 'not-for-disk', count: 2 });
  await store.appendMessage('owner', { role: 'tool', content: 'Authorization: Bearer abc123xyz and API_KEY=abc456xyz' });
  await store.audit({ type: 'tool_failed', error: 'Bearer abc123xyz', args: { authToken: 'leak' }, content: 'private email body' });
  const raw = await readFile(join(dataDir, 'state.json'), 'utf8');
  for (const secret of ['top-secret-token', 'not-for-disk', 'abc123xyz', 'abc456xyz', 'private email body']) assert.equal(raw.includes(secret), false);
  assert.equal((await store.recentAudit())[0].type, 'tool_failed');
});

test('pending SMS excludes interrupted jobs and invalid updates cannot damage state', async t => {
  const store = await createStore({ dataDir: await directory(t) });
  t.after(() => store.close());
  for (const [id, status] of [['one', 'queued'], ['two', 'processing'], ['three', 'prepared'], ['four', 'sending']]) {
    await store.enqueueSms({ id, status: 'queued' });
    await store.updateSms(id, { status });
  }
  assert.deepEqual((await store.pendingSms()).map(job => job.id), ['one', 'three']);
  await assert.rejects(store.updateSms('one', { id: 'renamed' }), /Invalid SMS update/);
  await assert.rejects(store.updateSms('one', { status: 'invalid' }), /Invalid SMS update/);
  assert.throws(() => store.setMemory('__proto__', 'bad'), /Invalid key/);
});

test('previous-good snapshot is valid JSON after an atomic mutation', async t => {
  const dataDir = await directory(t);
  const store = await createStore({ dataDir });
  t.after(() => store.close());
  await store.setMemory('value', 1);
  await store.setMemory('value', 2);
  const primary = JSON.parse(await readFile(join(dataDir, 'state.json'), 'utf8'));
  const backup = JSON.parse(await readFile(join(dataDir, 'state.backup.json'), 'utf8'));
  assert.equal(primary.memory.value, 2);
  assert.equal(backup.memory.value, 1);
});

test('reserveAndMarkSending reserves and marks sending atomically and idempotently per job', async t => {
  const dataDir = await directory(t);
  let store = await createStore({ dataDir });
  const job = { id: 'j1', from: '+15551234567', to: '+15557654321', text: 'x', status: 'queued', createdAt: 'now' };
  await store.enqueueSms(job);
  const args = { jobId: 'j1', segments: 2, limit: 3, date: '2026-12-18', patch: { response: 'hi' } };
  // Not prepared yet: nothing is reserved.
  assert.equal(await store.reserveAndMarkSending(args), 'not_prepared');
  assert.equal((await store.getUsage('2026-12-18')).segments, 0);
  await store.updateSms('j1', { status: 'prepared' });
  assert.equal(await store.reserveAndMarkSending(args), 'reserved');
  assert.equal(await store.reserveAndMarkSending(args), 'already_in_flight');
  assert.equal((await store.getUsage('2026-12-18')).segments, 2);
  // Restart must not double-charge either.
  await store.close();
  store = await createStore({ dataDir });
  assert.equal(await store.reserveAndMarkSending(args), 'already_in_flight');
  assert.equal((await store.getUsage('2026-12-18')).segments, 2);
  const [stored] = await store.recentJobs();
  assert.equal(stored.status, 'sending');
  assert.equal(stored.response, 'hi');
  // Over budget leaves the job and usage untouched.
  await store.enqueueSms({ ...job, id: 'j2' });
  await store.updateSms('j2', { status: 'prepared' });
  assert.equal(await store.reserveAndMarkSending({ ...args, jobId: 'j2' }), 'over_budget');
  assert.equal((await store.getUsage('2026-12-18')).segments, 2);
  assert.equal((await store.recentJobs()).find(j => j.id === 'j2').status, 'prepared');
  await assert.rejects(store.reserveAndMarkSending({ ...args, patch: { status: 'sent' } }), /Invalid/);
});

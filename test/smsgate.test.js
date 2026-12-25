import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { createStore } from '../src/store.js';
import { createSmsGate, gateUrlPolicy } from '../src/smsgate/index.js';

const SECRET = 'test-only-webhook-secret';
const PASSWORD = 'test-only-gate-password';
const OWNER = '+15551234567';

async function fixture({ config: overrides = {}, fetchImpl } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'smsgate-'));
  const store = await createStore({ dataDir: dir });
  const config = {
    smsGateEnabled: true, smsGateUrl: 'http://192.168.1.50:8080', smsGateUser: 'user', smsGatePassword: PASSWORD,
    smsGateWebhookSecret: SECRET, ownerPhones: [OWNER], smsDailySegmentLimit: 10, smsMaxReplyChars: 480, ...overrides,
  };
  const calls = [];
  const fetchFake = fetchImpl ?? (async (url, init) => { calls.push({ url, init }); return new Response('{"id":"gw-1","state":"Pending"}', { status: 202 }); });
  const wrapped = async (url, init) => { if (fetchImpl) calls.push({ url, init }); return fetchFake(url, init); };
  let agentRuns = 0;
  const agent = { async run() { agentRuns++; return 'Done.'; } };
  const gate = createSmsGate({ config, store, agent, fetchImpl: wrapped });
  function request({ event = 'sms:received', id = 'wh-1', sender = OWNER, message = 'Do the assignment', secret = SECRET, ts = Math.floor(Date.now() / 1000), payload } = {}) {
    const rawBody = JSON.stringify({ deviceId: 'd1', event, id, webhookId: 'w', payload: payload ?? { messageId: 'm-' + id, message, sender, recipient: null, simNumber: 1, receivedAt: 'x' } });
    const signature = createHmac('sha256', secret).update(rawBody).update(String(ts)).digest('hex');
    return { headers: { 'X-Signature': signature, 'X-Timestamp': String(ts) }, rawBody };
  }
  const cleanup = async () => { await gate.close(); await store.close(); await rm(dir, { recursive: true, force: true }); };
  return { config, store, gate, calls, request, cleanup, get agentRuns() { return agentRuns; } };
}

test('bad, missing, stale and wrong-secret signatures fail closed', async () => {
  const f = await fixture();
  try {
    const good = f.request();
    assert.equal((await f.gate.handleWebhook({ headers: {}, rawBody: good.rawBody })).status, 403);
    assert.equal((await f.gate.handleWebhook({ headers: { ...good.headers, 'X-Signature': 'zz' }, rawBody: good.rawBody })).status, 403);
    assert.equal((await f.gate.handleWebhook(f.request({ secret: 'other' }))).status, 403);
    assert.equal((await f.gate.handleWebhook(f.request({ ts: Math.floor(Date.now() / 1000) - 3600 }))).status, 403);
    assert.equal((await f.gate.handleWebhook({ headers: good.headers, rawBody: good.rawBody + ' ' })).status, 403);
    assert.equal(await f.store.countSmsJobs(), 0);
    assert.equal((await f.gate.handleWebhook(good)).status, 200);
    assert.equal(await f.store.countSmsJobs(), 1);
  } finally { await f.cleanup(); }
});

test('not configured or disabled refuses everything, including a valid signature', async () => {
  for (const config of [{ smsGateEnabled: false }, { smsGateWebhookSecret: '' }, { smsGateUrl: 'http://example.com:8080' }, { ownerPhones: [] }]) {
    const f = await fixture({ config });
    try {
      assert.equal((await f.gate.handleWebhook(f.request())).status, 503);
      assert.equal(f.gate.status().configured && f.gate.status().enabled, false);
    } finally { await f.cleanup(); }
  }
});

test('only allowlisted senders are served', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.gate.handleWebhook(f.request({ sender: '+15559999999' }))).status, 403);
    assert.equal((await f.gate.handleWebhook(f.request({ sender: '+1 (555) 123-4567', id: 'fmt' }))).status, 200);
    assert.equal(await f.store.countSmsJobs(), 1);
  } finally { await f.cleanup(); }
});

test('inbound is stored before ack, duplicates run the agent once, keywords never become jobs', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.gate.handleWebhook(f.request())).status, 200);
    assert.equal(f.agentRuns, 0);
    assert.equal((await f.gate.handleWebhook(f.request())).status, 200);
    assert.equal((await f.gate.handleWebhook(f.request({ id: 'k', message: ' stop ' }))).status, 200);
    assert.equal((await f.gate.handleWebhook(f.request({ id: 'k2', message: 'HELP' }))).status, 200);
    assert.equal(await f.store.countSmsJobs(), 1);
    await Promise.all([f.gate.processPending(), f.gate.processPending()]);
    assert.equal(f.agentRuns, 1);
    const job = await f.store.getSmsJob('gate-wh-1');
    assert.equal(job.status, 'sent');
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].init.redirect, 'error');
    assert.ok(f.calls[0].init.signal);
    assert.equal(f.calls[0].url, 'http://192.168.1.50:8080/message');
    assert.deepEqual(JSON.parse(f.calls[0].init.body).phoneNumbers, [OWNER]);
    await f.gate.processPending();
    assert.equal(f.calls.length, 1); // sent jobs are never resent
    assert.equal((await f.gate.handleWebhook(f.request())).status, 200); // replay after completion
    assert.equal(await f.store.countSmsJobs(), 1);
  } finally { await f.cleanup(); }
});

test('budget: shared atomic path, over-budget is terminal and nothing is sent', async () => {
  const f = await fixture({ config: { smsDailySegmentLimit: 1 } });
  try {
    await f.gate.handleWebhook(f.request({ id: 'a' }));
    await f.gate.handleWebhook(f.request({ id: 'b' }));
    await f.gate.processPending();
    const statuses = [(await f.store.getSmsJob('gate-a')).status, (await f.store.getSmsJob('gate-b')).status].sort();
    assert.deepEqual(statuses, ['budget_exceeded', 'sent']);
    assert.equal(f.calls.length, 1);
    const date = new Date().toISOString().slice(0, 10);
    assert.equal((await f.store.getUsage(date)).segments, 1);
    await f.gate.processPending();
    assert.equal(f.calls.length, 1);
  } finally { await f.cleanup(); }
  const zero = await fixture({ config: { smsDailySegmentLimit: undefined } });
  try {
    await zero.gate.handleWebhook(zero.request());
    await zero.gate.processPending();
    assert.equal((await zero.store.getSmsJob('gate-wh-1')).status, 'budget_exceeded');
    assert.equal(zero.calls.length, 0);
  } finally { await zero.cleanup(); }
});

test('uncertain send (network error, timeout, 5xx) stays sending and is never retried', async () => {
  for (const fetchImpl of [async () => { throw new TypeError(`connect failed ${PASSWORD}`); }, async () => new Response('', { status: 503 })]) {
    const f = await fixture({ fetchImpl });
    try {
      await f.gate.handleWebhook(f.request());
      await f.gate.processPending();
      const job = await f.store.getSmsJob('gate-wh-1');
      assert.equal(job.status, 'sending');
      assert.match(job.error, /uncertain/);
      await f.gate.processPending();
      await f.gate.processPending();
      assert.equal(f.calls.length, 1);
      const date = new Date().toISOString().slice(0, 10);
      assert.equal((await f.store.getUsage(date)).segments, 1);
    } finally { await f.cleanup(); }
  }
});

test('a definite 4xx rejection fails the job and releases the reservation once', async () => {
  const f = await fixture({ fetchImpl: async () => new Response('nope', { status: 401 }) });
  try {
    await f.gate.handleWebhook(f.request());
    await f.gate.processPending();
    const job = await f.store.getSmsJob('gate-wh-1');
    assert.equal(job.status, 'failed');
    assert.equal(job.reservationReleased, true);
    assert.equal((await f.store.getUsage(new Date().toISOString().slice(0, 10))).segments, 0);
  } finally { await f.cleanup(); }
});

test('secrets never appear in status, errors, audit or stored jobs; auth header is sent', async () => {
  const f = await fixture({ fetchImpl: async () => { throw new Error(`boom ${PASSWORD} ${SECRET}`); } });
  try {
    await f.gate.handleWebhook(f.request());
    await f.gate.processPending();
    const basic = Buffer.from(`user:${PASSWORD}`).toString('base64');
    assert.equal(f.calls[0].init.headers.authorization, `Basic ${basic}`);
    const dump = JSON.stringify([f.gate.status(), await f.store.recentJobs(), await f.store.recentAudit(100)]);
    for (const secret of [PASSWORD, SECRET, basic]) assert.ok(!dump.includes(secret), `leaked ${secret}`);
  } finally { await f.cleanup(); }
});

test('URL policy: https or private/overlay http only, no embedded credentials', () => {
  for (const ok of ['https://gate.example.com', 'http://192.168.1.5:8080', 'http://10.0.0.2:8080', 'http://172.20.1.1', 'http://100.101.2.3:8080', 'http://localhost:8080', 'http://[::1]:8080', 'http://phone.local:8080']) {
    assert.equal(gateUrlPolicy(ok).ok, true, ok);
  }
  for (const bad of ['http://8.8.8.8:8080', 'http://example.com', 'http://172.32.0.1', 'ftp://192.168.1.1', 'https://u:p@gate.example.com', 'nonsense', '']) {
    assert.equal(gateUrlPolicy(bad).ok, false, bad);
  }
});

test('delivery callbacks update the job without changing its status; status() is truthful', async () => {
  const f = await fixture();
  try {
    const before = f.gate.status();
    assert.equal(before.lastWebhookAt, null);
    assert.equal(before.lastSendOk, null);
    assert.equal(before.phoneReachable, 'unknown');
    await f.gate.handleWebhook(f.request());
    await f.gate.processPending();
    const cb = f.request({ event: 'sms:failed', id: 'cb', payload: { messageId: 'gate-wh-1', reason: 'x' } });
    assert.equal((await f.gate.handleWebhook(cb)).status, 200);
    const job = await f.store.getSmsJob('gate-wh-1');
    assert.equal(job.status, 'sent');
    assert.equal(job.deliveryState, 'failed');
    const after = f.gate.status();
    assert.equal(after.accepted, 1);
    assert.equal(after.lastSendOk, true);
    assert.equal(after.configured, true);
  } finally { await f.cleanup(); }
});

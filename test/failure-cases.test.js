import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile, readdir, mkdir, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import twilio from 'twilio';
import { createApplication } from '../src/server.js';
import { createAgent } from '../src/agent/index.js';
import { createSms } from '../src/sms/index.js';
import { loadConfig } from '../src/config.js';
import { createStore } from '../src/store.js';

const TOKEN = randomBytes(24).toString('hex');
const OWNER = '+15555550100', NUMBER = '+15555550200', SID = 'AC' + 'a'.repeat(32), AUTH = 'failure-case-token-not-real';
const SMS_CONFIG = { smsEnabled: true, publicBaseUrl: 'https://sms.example.com', twilioAccountSid: SID, twilioAuthToken: AUTH, twilioPhoneNumber: NUMBER, ownerPhones: [OWNER], smsDailySegmentLimit: 0 };
const JSON_H = { 'content-type': 'application/json' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const exists = file => access(file).then(() => true, () => false);

// Directories are removed only after every test finished, so per-test store/app closes never race the cleanup.
const dirs = [];
after(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });
async function tempDir(_t, prefix = 'abliter-fail-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function fixture(t, overrides = {}, dependencies = {}) {
  const dataDir = await tempDir(t);
  const config = { ...loadConfig({ ADMIN_TOKEN: TOKEN, DATA_DIR: dataDir, SHELL_ENABLED: 'false' }), port: 0, webhookPort: 0, ...overrides };
  const store = await createStore({ dataDir });
  const agent = dependencies.agent ?? { run: async ({ text }) => `Finished: ${text}` };
  const tools = { definitions: () => [], status: () => [], execute: async () => ({}) };
  const app = await createApplication({ config, store, tools, fetchImpl: async () => Response.json({ data: [{ id: config.modelName }] }), ...dependencies, agent });
  const address = await app.start();
  t.after(() => app.close());
  return { app, config, store, port: address.admin.port, admin: `http://127.0.0.1:${address.admin.port}`, webhook: `http://127.0.0.1:${address.webhook.port}`, auth: { authorization: `Bearer ${TOKEN}` } };
}

// Raw request so tests control the Host header exactly (fetch forbids overriding it).
function raw(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent: false }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(20); }
  return fn();
}
const signed = (params, url = SMS_CONFIG.publicBaseUrl + '/webhooks/twilio') => twilio.getExpectedTwilioSignature(AUTH, url, params);
const goodParams = (extra = {}) => ({ AccountSid: SID, From: OWNER, To: NUMBER, MessageSid: 'SM' + 'b'.repeat(32), Body: 'hello', NumMedia: '0', ...extra });

// ---------------------------------------------------------------- webhook worker / 500 path
test('webhook handler that throws returns a generic 500 and leaks nothing', async t => {
  const f = await fixture(t, {}, { sms: { handleWebhook: async () => { throw new Error('db password=hunter2 exploded'); }, processPending: async () => {}, status: () => ({}) } });
  const res = await raw(f.webhook + '/webhooks/twilio', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'Body=x' });
  assert.equal(res.status, 500);
  assert.deepEqual(JSON.parse(res.text), { error: 'Webhook could not be accepted' });
  assert.equal(res.text.includes('hunter2'), false);
});

test('processPending rejection after an accepted webhook is audited as worker_error and the 200 stands', async t => {
  let pending = 0;
  const sms = { handleWebhook: async () => ({ status: 200, body: '<Response/>', contentType: 'text/xml' }), processPending: async () => { pending += 1; throw new Error('worker boom secret-detail'); }, status: () => ({}) };
  const f = await fixture(t, {}, { sms });
  const res = await raw(f.webhook + '/webhooks/twilio', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'Body=x' });
  assert.equal(res.status, 200);
  const events = await waitFor(async () => { const e = await f.store.recentAudit(10); return e.some(x => x.type === 'worker_error') && e; });
  assert.ok(events.some(e => e.type === 'worker_error'));
  assert.equal(JSON.stringify(events).includes('secret-detail'), false);
  assert.ok(pending >= 1);
});

test('non-200 webhook result does not start the worker', async t => {
  let pending = 0;
  const sms = { handleWebhook: async () => ({ status: 403, body: 'no', contentType: 'text/plain' }), processPending: async () => { pending += 1; }, status: () => ({}) };
  const f = await fixture(t, {}, { sms });
  const res = await raw(f.webhook + '/webhooks/twilio', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'Body=x' });
  assert.equal(res.status, 403);
  await sleep(100);
  assert.equal(pending, 0);
});

// ---------------------------------------------------------------- malformed SMS webhook (HTTP level)
test('webhook HTTP layer rejects wrong method, path variants, content types and oversize bodies', async t => {
  const calls = [];
  const sms = { handleWebhook: async args => { calls.push(args); return { status: 200, body: '<Response/>', contentType: 'text/xml' }; }, processPending: async () => {}, status: () => ({}) };
  const f = await fixture(t, {}, { sms });
  const form = { 'content-type': 'application/x-www-form-urlencoded' };
  const post = (p, headers, body) => raw(f.webhook + p, { method: 'POST', headers, body });
  assert.equal((await raw(f.webhook + '/webhooks/twilio')).status, 404);
  assert.equal((await post('/webhooks/twilio/', form, 'a=1')).status, 404);
  assert.equal((await post('/webhooks/twilio?x=1', form, 'a=1')).status, 404);
  assert.equal((await post('/webhooks/twilio', {}, 'a=1')).status, 415);
  assert.equal((await post('/webhooks/twilio', JSON_H, '{"a":1}')).status, 415);
  assert.equal((await post('/webhooks/twilio', { 'content-type': 'multipart/form-data; boundary=x' }, 'a=1')).status, 415);
  assert.equal((await post('/webhooks/twilio', { 'content-type': 'application/x-www-form-urlencodedx' }, 'a=1')).status, 415);
  assert.equal((await post('/webhooks/twilio', form, 'a=' + 'x'.repeat(24001))).status, 413);
  assert.equal(calls.length, 0, 'no rejected request may reach the SMS handler');
  assert.equal((await post('/webhooks/twilio', { 'content-type': 'Application/X-WWW-Form-Urlencoded; charset=utf-8' }, 'a=1')).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${f.config.publicBaseUrl ?? ''}/webhooks/twilio`);
});

test('webhook duplicate and prototype-polluting form keys are rejected before the handler', async t => {
  const calls = [];
  const sms = { handleWebhook: async args => { calls.push(args); return { status: 200, body: '', contentType: 'text/plain' }; }, processPending: async () => {}, status: () => ({}) };
  const f = await fixture(t, {}, { sms });
  const form = { 'content-type': 'application/x-www-form-urlencoded' };
  for (const body of ['Body=a&Body=b', '__proto__=x', 'constructor=x', 'prototype=x', 'From=%2B1&From=%2B1']) {
    assert.equal((await raw(f.webhook + '/webhooks/twilio', { method: 'POST', headers: form, body })).status, 400, body);
  }
  assert.equal(calls.length, 0);
  assert.equal(Object.getPrototypeOf({}).x, undefined);
});

test('signed webhook with missing, malformed or unauthorized fields never queues a job', async t => {
  const f = await fixture(t, SMS_CONFIG);
  const send = async (params, sig = signed(params)) => (await raw(f.webhook + '/webhooks/twilio', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...(sig === null ? {} : { 'x-twilio-signature': sig }) }, body: new URLSearchParams(params).toString() })).status;
  const without = key => { const p = goodParams(); delete p[key]; return p; };
  assert.equal(await send(goodParams(), null), 403, 'missing signature');
  assert.equal(await send(goodParams(), ''), 403, 'empty signature');
  assert.equal(await send(goodParams({ Body: 'tampered' }), signed(goodParams())), 403, 'signature over different params');
  assert.equal(await send({}), 403, 'empty form is not a valid signed request from the owner');
  assert.equal(await send(without('MessageSid')), 400);
  assert.equal(await send(goodParams({ MessageSid: 'SMshort' })), 400);
  assert.equal(await send(goodParams({ MessageSid: 'SM' + 'g'.repeat(32) })), 400);
  assert.equal(await send(without('Body')), 400);
  assert.equal(await send(goodParams({ Body: '   ' })), 400);
  assert.equal(await send(goodParams({ Body: 'x'.repeat(1601) })), 400);
  assert.equal(await send(goodParams({ NumMedia: '1' })), 400);
  assert.equal(await send(goodParams({ NumMedia: '' })), 400);
  assert.equal(await send(without('From')), 403);
  assert.equal(await send(goodParams({ From: '15555550100' })), 403, 'non-E.164 sender');
  assert.equal(await send(goodParams({ From: '+15555550999' })), 403, 'stranger');
  assert.equal(await send(goodParams({ To: '+15555550999' })), 403);
  assert.equal(await send(goodParams({ AccountSid: 'AC' + 'c'.repeat(32) })), 403);
  assert.equal((await f.store.recentJobs(10)).length, 0);
  assert.ok((await f.store.recentAudit(50)).some(e => e.type === 'sms_rejected'));
  // boundary: exactly the inbound maximum is accepted
  assert.equal(await send(goodParams({ MessageSid: 'SM' + 'd'.repeat(32), Body: 'x'.repeat(1600) })), 200);
  assert.equal((await f.store.recentJobs(10)).length, 1);
});

test('handleWebhook called directly rejects non-string params, array/null params, odd signatures and a URL taken from the request', async () => {
  const store = { audit: async () => {}, enqueueSms: async () => { throw new Error('must not enqueue'); }, pendingSms: async () => [] };
  const sms = createSms({ config: { ...SMS_CONFIG }, store, agent: { run: async () => 'x' } });
  const url = SMS_CONFIG.publicBaseUrl + '/webhooks/twilio';
  const good = goodParams();
  const sig = signed(good);
  assert.equal((await sms.handleWebhook({ url, signature: sig, params: { ...good, From: 15555550100 } })).status, 400);
  assert.equal((await sms.handleWebhook({ url, signature: sig, params: { ...good, Body: ['a', 'b'] } })).status, 400);
  assert.equal((await sms.handleWebhook({ url, signature: sig, params: { ...good, Body: null } })).status, 400);
  assert.equal((await sms.handleWebhook({ url, signature: sig, params: null })).status, 403);
  assert.equal((await sms.handleWebhook({ url, signature: sig, params: [good] })).status, 403);
  assert.equal((await sms.handleWebhook({ url, signature: [sig], params: good })).status, 403);
  assert.equal((await sms.handleWebhook({ url, signature: undefined, params: good })).status, 403);
  assert.equal((await sms.handleWebhook({ url: 'https://evil.example/webhooks/twilio', signature: signed(good, 'https://evil.example/webhooks/twilio'), params: good })).status, 403);
  await sms.close();
  assert.equal((await sms.handleWebhook({ url, signature: sig, params: good })).status, 503, 'closed SMS accepts no work');
});

test('agent failure during SMS processing marks the job failed, sends nothing and hides the error text', async t => {
  const dir = await tempDir(t);
  const store = await createStore({ dataDir: dir });
  t.after(() => store.close());
  let sends = 0;
  const client = { messages: { create: async () => { sends += 1; return { sid: 'SM' + 'e'.repeat(32) }; } } };
  const sms = createSms({ config: { ...SMS_CONFIG, smsDailySegmentLimit: 10 }, store, agent: { run: async () => { throw new Error('model said api_key=sk-LEAKLEAKLEAKLEAK'); } }, client });
  await store.enqueueSms({ id: 'SM' + 'f'.repeat(32), from: OWNER, to: NUMBER, text: 'hi', status: 'queued', createdAt: new Date().toISOString() });
  await sms.processPending();
  const [job] = await store.recentJobs(5);
  assert.equal(job.status, 'failed');
  assert.equal(JSON.stringify(job).includes('LEAK'), false);
  assert.equal(sends, 0);
  assert.ok((await store.recentAudit(10)).some(e => e.type === 'sms_agent_failed'));
  await sms.processPending();
  assert.equal(sends, 0, 'a failed job is never retried automatically');
});

// ---------------------------------------------------------------- OAuth callback
function googleStub(handleCallback) {
  const calls = [];
  return { calls, status: async () => ({ configured: true }), begin: async () => ({ url: 'x' }), handleCallback: async args => { calls.push(args); return handleCallback(args, calls.length); } };
}
test('OAuth callback: success passes only code/state/error and audits once', async t => {
  const g = googleStub(async () => {});
  const f = await fixture(t, {}, { googleAuth: g });
  const res = await raw(f.admin + '/oauth/google/callback?code=c1&state=s1', { headers: { host: `127.0.0.1:${f.port}` } });
  assert.equal(res.status, 200);
  assert.deepEqual(g.calls, [{ code: 'c1', state: 's1', error: undefined }]);
  assert.equal((await f.store.recentAudit(10)).filter(e => e.type === 'google_authorization_saved').length, 1);
});

test('OAuth callback: bad state, replay and provider error all yield a generic 400 with no audit and no leak', async t => {
  const g = googleStub(async (_args, n) => { if (n === 1) return; throw new Error('state mismatch internal-detail-XYZ access_denied'); });
  const f = await fixture(t, {}, { googleAuth: g });
  assert.equal((await fetch(f.admin + '/oauth/google/callback?code=c&state=good')).status, 200);
  const replay = await fetch(f.admin + '/oauth/google/callback?code=c&state=good');
  assert.equal(replay.status, 400);
  const text = await replay.text();
  assert.equal(text.includes('internal-detail'), false);
  assert.equal(text.includes('access_denied'), false);
  const denied = await fetch(f.admin + '/oauth/google/callback?error=access_denied&state=good');
  assert.equal(denied.status, 400);
  assert.deepEqual(g.calls[2], { code: undefined, state: 'good', error: 'access_denied' });
  const bad = await fetch(f.admin + '/oauth/google/callback');
  assert.equal(bad.status, 400);
  assert.equal((await f.store.recentAudit(10)).filter(e => e.type === 'google_authorization_saved').length, 1, 'only the first success is audited');
});

test('OAuth callback: duplicate parameters and oversize values never reach the auth module', async t => {
  const g = googleStub(async () => {});
  const f = await fixture(t, {}, { googleAuth: g });
  for (const query of ['code=a&code=b&state=s', 'code=a&state=s&state=s', 'error=x&error=y', `code=${'a'.repeat(4097)}&state=s`, `state=${'%41'.repeat(4097)}`]) {
    assert.equal((await fetch(f.admin + '/oauth/google/callback?' + query)).status, 400, query.slice(0, 40));
  }
  assert.equal(g.calls.length, 0);
  assert.equal((await fetch(f.admin + `/oauth/google/callback?code=${'a'.repeat(4096)}&state=s`)).status, 200, 'exactly 4096 is allowed');
  assert.equal(g.calls.length, 1);
});

test('OAuth callback: Host check applies, POST is not a callback, audit failure does not turn success into failure', async t => {
  const g = googleStub(async () => {});
  const f = await fixture(t, {}, { googleAuth: g });
  assert.equal((await raw(f.admin + '/oauth/google/callback?code=a&state=s', { headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await raw(f.admin + '/oauth/google/callback?code=a&state=s', { method: 'POST', headers: { host: `127.0.0.1:${f.port}` } })).status, 404);
  assert.equal(g.calls.length, 0);
  f.store.audit = async () => { throw new Error('disk full'); };
  assert.equal((await fetch(f.admin + '/oauth/google/callback?code=a&state=s')).status, 200);
  assert.equal(g.calls.length, 1);
});

// ---------------------------------------------------------------- model failures through the agent
async function modelFixture(t, fetchImpl, extra = {}) {
  const dataDir = await tempDir(t);
  const config = { ...loadConfig({ ADMIN_TOKEN: TOKEN, DATA_DIR: dataDir, SHELL_ENABLED: 'false' }), port: 0, webhookPort: 0, ...extra };
  const store = await createStore({ dataDir });
  const tools = { definitions: () => [], status: () => [], execute: async () => ({}) };
  const agent = createAgent({ config, store, tools, fetchImpl });
  const app = await createApplication({ config, store, tools, agent, fetchImpl: async () => Response.json({ data: [] }) });
  const address = await app.start();
  t.after(() => app.close());
  const chat = (body = { text: 'hi', conversationId: 'console' }) => fetch(`http://127.0.0.1:${address.admin.port}/api/chat`, { method: 'POST', headers: { ...JSON_H, authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
  return { store, chat };
}
test('model HTTP 500 surfaces as a generic 500, is audited, and does not corrupt the next turn', async t => {
  let n = 0;
  const f = await modelFixture(t, async () => (++n === 1 ? new Response('upstream sk-SECRETSECRETSECRET trace', { status: 500 }) : Response.json({ choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }] })));
  const bad = await f.chat();
  assert.equal(bad.status, 500);
  assert.equal((await bad.text()).includes('SECRET'), false);
  assert.ok((await f.store.recentAudit(10)).some(e => e.type === 'model_error'));
  const good = await f.chat({ text: 'again', conversationId: 'console' });
  assert.equal(good.status, 200);
  assert.equal((await good.json()).reply, 'recovered');
});
test('model returning garbage JSON, an empty choices array or a non-object message yields 500', async t => {
  const bodies = ['{not json', '', JSON.stringify({ choices: [] }), JSON.stringify({ choices: [{ message: 'str' }] }), 'null'];
  let i = 0;
  const f = await modelFixture(t, async () => new Response(bodies[i++], { status: 200 }));
  for (const body of bodies) assert.equal((await f.chat()).status, 500, JSON.stringify(body));
  const audits = await f.store.recentAudit(20);
  assert.ok(audits.some(e => e.type === 'model_error' && e.error === 'InvalidResponseBody'));
});
test('model that never answers is aborted by the timeout and reported as 500', { timeout: 15000 }, async t => {
  let aborted = false;
  const f = await modelFixture(t, (_url, { signal }) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }); }), { modelTimeoutMs: 50 });
  const started = Date.now();
  const res = await f.chat();
  assert.equal(res.status, 500);
  assert.ok(aborted, 'the abort signal must actually fire');
  assert.ok(Date.now() - started < 5000);
  assert.ok((await f.store.recentAudit(10)).some(e => e.type === 'model_error' && e.error === 'TimeoutError'));
});
test('model malformed tool calls are not executed and the turn ends with a notice', async t => {
  let executed = 0;
  const dataDir = await tempDir(t);
  const config = loadConfig({ ADMIN_TOKEN: TOKEN, DATA_DIR: dataDir, SHELL_ENABLED: 'false' });
  const store = await createStore({ dataDir }); t.after(() => store.close());
  const tools = { definitions: () => [{ type: 'function', function: { name: 'real' } }], execute: async () => { executed += 1; return {}; } };
  const call = { id: 'dup', type: 'function', function: { name: 'real', arguments: '{}' } };
  const agent = createAgent({ config, store, tools, fetchImpl: async () => Response.json({ choices: [{ message: { content: '', tool_calls: [call, call] }, finish_reason: 'tool_calls' }] }) });
  const reply = await agent.run({ conversationId: 'c', text: 'go' });
  assert.match(reply, /invalid or duplicate tool calls/);
  assert.equal(executed, 0);
});

// ---------------------------------------------------------------- store
test('store refuses a live-PID lock, preserves it, and leaves state untouched', async t => {
  const dir = await tempDir(t);
  await writeFile(path.join(dir, 'store.lock'), JSON.stringify({ pid: process.pid }));
  await assert.rejects(createStore({ dataDir: dir }), /already locked by process/);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'store.lock'), 'utf8')).pid, process.pid, 'foreign lock must not be deleted');
  assert.equal(await exists(path.join(dir, 'state.json')), false, 'refused open must not create state');
});
test('store reports a dead-PID lock as stale but never steals it; operator removal recovers', async t => {
  const dir = await tempDir(t);
  const child = spawn(process.execPath, ['-e', '0']);
  const pid = child.pid; await new Promise(resolve => child.on('exit', resolve));
  await writeFile(path.join(dir, 'store.lock'), JSON.stringify({ pid }));
  await assert.rejects(createStore({ dataDir: dir }), new RegExp(`Stale lock from stopped process ${pid}`));
  assert.equal(await exists(path.join(dir, 'store.lock')), true);
  await rm(path.join(dir, 'store.lock'));
  const store = await createStore({ dataDir: dir });
  await store.appendMessage('c', { role: 'user', content: 'ok' });
  await store.close();
});
test('store keeps unreadable, empty and malformed lock files', async t => {
  for (const content of ['', '{', 'null', '{"pid":"12"}', '{"pid":-1}']) {
    const dir = await tempDir(t);
    await writeFile(path.join(dir, 'store.lock'), content);
    await assert.rejects(createStore({ dataDir: dir }), /existing or incomplete store lock/, content);
    assert.equal(await readFile(path.join(dir, 'store.lock'), 'utf8'), content);
  }
});
test('truncated state.json is preserved byte-for-byte, the open fails and the lock is released', async t => {
  const dir = await tempDir(t);
  const first = await createStore({ dataDir: dir });
  await first.appendMessage('c', { role: 'user', content: 'keep me' });
  await first.close();
  const full = await readFile(path.join(dir, 'state.json'), 'utf8');
  const truncated = full.slice(0, Math.floor(full.length / 2));
  await writeFile(path.join(dir, 'state.json'), truncated);
  await assert.rejects(createStore({ dataDir: dir }), /Cannot load state\.json; file preserved/);
  assert.equal(await readFile(path.join(dir, 'state.json'), 'utf8'), truncated);
  assert.equal(await exists(path.join(dir, 'store.lock')), false, 'failed open must release the lock');
  await writeFile(path.join(dir, 'state.json'), full);
  const again = await createStore({ dataDir: dir });
  assert.equal((await again.getMessages('c'))[0].content, 'keep me');
  await again.close();
});
test('schema-invalid state (wrong version, bad job status, negative usage) is refused, not reset', async t => {
  const base = { version: 1, messages: {}, memory: {}, audit: [], smsJobs: {}, usage: {} };
  const variants = [{ ...base, version: 2 }, { ...base, smsJobs: { a: { id: 'a', status: 'weird' } } }, { ...base, usage: { d: -1 } }, { ...base, messages: { c: 'nope' } }, []];
  for (const state of variants) {
    const dir = await tempDir(t);
    const text = JSON.stringify(state);
    await writeFile(path.join(dir, 'state.json'), text);
    await assert.rejects(createStore({ dataDir: dir }), /Cannot load state\.json/);
    assert.equal(await readFile(path.join(dir, 'state.json'), 'utf8'), text);
  }
});
test('missing state.json with a backup present refuses to reset data', async t => {
  const dir = await tempDir(t);
  await writeFile(path.join(dir, 'state.backup.json'), '{}');
  await assert.rejects(createStore({ dataDir: dir }), /state\.json is missing while state\.backup\.json exists/);
  assert.equal(await exists(path.join(dir, 'state.json')), false);
  assert.equal(await exists(path.join(dir, 'store.lock')), false);
});
test('leftover partial .tmp files from a crash do not affect opening and are never read as state', async t => {
  const dir = await tempDir(t);
  const first = await createStore({ dataDir: dir });
  await first.appendMessage('c', { role: 'user', content: 'real' });
  await first.close();
  await writeFile(path.join(dir, 'state.json.deadbeef.tmp'), '{"version":1,"messages":{"c":[{"role":"user","content":"PARTIAL');
  const store = await createStore({ dataDir: dir });
  assert.deepEqual((await store.getMessages('c')).map(m => m.content), ['real']);
  await store.appendMessage('c', { role: 'user', content: 'more' });
  await store.close();
  assert.equal(JSON.parse(await readFile(path.join(dir, 'state.json'), 'utf8')).messages.c.length, 2);
});
test('a failed durable write rejects, leaves memory and disk unchanged, cleans its temp file, and later writes succeed', async t => {
  const dir = await tempDir(t);
  const store = await createStore({ dataDir: dir });
  t.after(() => store.close());
  await store.appendMessage('c', { role: 'user', content: 'one' });
  const before = await readFile(path.join(dir, 'state.json'), 'utf8');
  // Make the backup target a directory so the rename in atomicWrite fails.
  await rm(path.join(dir, 'state.backup.json'), { force: true });
  await mkdir(path.join(dir, 'state.backup.json'));
  await assert.rejects(store.appendMessage('c', { role: 'user', content: 'two' }));
  assert.deepEqual((await store.getMessages('c')).map(m => m.content), ['one'], 'in-memory state must not advance past disk');
  assert.equal(await readFile(path.join(dir, 'state.json'), 'utf8'), before);
  assert.deepEqual((await readdir(dir)).filter(n => n.endsWith('.tmp')), []);
  await rm(path.join(dir, 'state.backup.json'), { recursive: true });
  await store.appendMessage('c', { role: 'user', content: 'three' });
  assert.deepEqual((await store.getMessages('c')).map(m => m.content), ['one', 'three']);
});
test('store rejects after close and close is idempotent', async t => {
  const dir = await tempDir(t);
  const store = await createStore({ dataDir: dir });
  await Promise.all([store.close(), store.close()]);
  await assert.rejects(store.appendMessage('c', { role: 'user', content: 'x' }), /closed/);
  await assert.rejects(store.getMessages('c'), /closed/);
  assert.equal(await exists(path.join(dir, 'store.lock')), false);
});
test('store rejects hostile keys and non-serializable values', async t => {
  const dir = await tempDir(t);
  const store = await createStore({ dataDir: dir });
  t.after(() => store.close());
  for (const id of ['__proto__', 'constructor', 'prototype', '', 'x'.repeat(257), 5, null]) await assert.rejects(async () => store.getMessages(id), /Invalid/, String(id));
  await assert.rejects(async () => store.appendMessage('c', { fn() {} }), /JSON serializable/);
  await assert.rejects(async () => store.appendMessage('c', () => {}), /JSON serializable/);
  const circular = { a: 1 }; let deep = circular; for (let i = 0; i < 40; i++) deep = { deep };
  await assert.rejects(async () => store.appendMessage('c', deep), /nested too deeply/);
});

// ---------------------------------------------------------------- shutdown with in-flight chat
test('close waits for an in-flight chat, the reply still arrives, new connections are refused, and a second close is safe', { timeout: 15000 }, async t => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  let started; const startedP = new Promise(resolve => { started = resolve; });
  const f = await fixture(t, {}, { agent: { run: async () => { started(); await gate; return 'late reply'; } } });
  const chat = fetch(f.admin + '/api/chat', { method: 'POST', headers: { ...JSON_H, ...f.auth }, body: JSON.stringify({ text: 'hi' }) });
  await startedP;
  let closed = false;
  const closing = f.app.close().then(() => { closed = true; });
  await sleep(200);
  assert.equal(closed, false, 'shutdown must not complete while a chat is running');
  await assert.rejects(raw(f.admin + '/healthz', { headers: { host: `127.0.0.1:${f.port}` } }), /ECONNREFUSED|ECONNRESET/);
  release();
  const res = await chat;
  assert.equal(res.status, 200);
  assert.equal((await res.json()).reply, 'late reply');
  await closing;
  await f.app.close();
});
test('a third concurrent chat gets 429 and a chat that throws releases its slot', { timeout: 15000 }, async t => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  let running = 0, fail = false;
  const f = await fixture(t, {}, { agent: { run: async () => { if (fail) throw new Error('boom'); running += 1; await gate; return 'ok'; } } });
  const post = () => fetch(f.admin + '/api/chat', { method: 'POST', headers: { ...JSON_H, ...f.auth }, body: JSON.stringify({ text: 'x' }) });
  const a = post(), b = post();
  await waitFor(() => running === 2);
  const c = await post();
  assert.equal(c.status, 429);
  release(); assert.equal((await a).status, 200); assert.equal((await b).status, 200);
  fail = true;
  for (let i = 0; i < 4; i++) assert.equal((await post()).status, 500, 'slot must be released after each failure');
});

// ---------------------------------------------------------------- admin routes: bodies, types, limits, auth
test('chat rejects malformed JSON, wrong content types and bad shapes with the right status', async t => {
  const f = await fixture(t);
  const send = (body, headers = JSON_H) => raw(f.admin + '/api/chat', { method: 'POST', headers: { host: `127.0.0.1:${f.port}`, ...f.auth, ...headers }, body });
  assert.equal((await send('{"text":')).status, 400);
  assert.equal((await send('')).status, 400);
  assert.equal((await send("{'text':'x'}")).status, 400);
  assert.equal((await send('{"text":"x"}garbage')).status, 400);
  assert.equal((await send('{"text":"x"}', {})).status, 415);
  assert.equal((await send('{"text":"x"}', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await send('{"text":"x"}', { 'content-type': 'application/jsonp' })).status, 415);
  assert.equal((await send('{"text":"x"}', { 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await send('{"text":"x"}', { 'content-type': 'application/json; charset=utf-8' })).status, 200);
  for (const body of ['[]', '[{"text":"x"}]', '"x"', '5', 'null', 'true', '{}', '{"text":5}', '{"text":["a"]}', '{"text":null}', '{"text":"   "}', '{"text":"x","conversationId":"other"}', '{"text":"x","conversationId":5}', '{"text":"x","conversationId":null}']) {
    assert.equal((await send(body)).status, 400, body);
  }
  assert.equal((await send('{"text":"x","conversationId":"console"}')).status, 200);
  assert.equal((await send('{"text":"x","__proto__":{"admin":true}}')).status, 200);
  assert.equal(Object.getPrototypeOf({}).admin, undefined);
});
test('chat text boundary: 8000 chars accepted, 8001 rejected; body boundary 20000 accepted, 20001 gets 413', async t => {
  const f = await fixture(t);
  const send = body => raw(f.admin + '/api/chat', { method: 'POST', headers: { host: `127.0.0.1:${f.port}`, ...f.auth, ...JSON_H }, body });
  assert.equal((await send(JSON.stringify({ text: 'x'.repeat(8000) }))).status, 200);
  assert.equal((await send(JSON.stringify({ text: 'x'.repeat(8001) }))).status, 400);
  const pad = n => { const base = '{"text":"hi"}'; return base + ' '.repeat(n - base.length); };
  assert.equal(Buffer.byteLength(pad(20000)), 20000);
  assert.equal((await send(pad(20000))).status, 200);
  assert.equal((await send(pad(20001))).status, 413);
  // A huge body may be cut off by the server before the client finishes writing: either outcome refuses it.
  assert.ok(await send(pad(200000)).then(r => r.status === 413, e => /ECONNRESET|EPIPE/.test(e.code ?? e.message)));
  assert.equal((await raw(f.admin + '/healthz', { headers: { host: `127.0.0.1:${f.port}` } })).status, 200, 'server still healthy after oversize bodies');
});
test('a client that disconnects mid-body does not wedge the chat slots or crash the server', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  for (let i = 0; i < 4; i++) {
    await new Promise(resolve => {
      const req = http.request(f.admin + '/api/chat', { method: 'POST', agent: false, headers: { ...JSON_H, ...f.auth, 'content-length': '500' } });
      req.on('error', () => resolve()); req.write('{"text":"par'); setTimeout(() => { req.destroy(); resolve(); }, 30);
    });
  }
  await sleep(100);
  const ok = await fetch(f.admin + '/api/chat', { method: 'POST', headers: { ...JSON_H, ...f.auth }, body: '{"text":"after"}' });
  assert.equal(ok.status, 200);
});
test('admin auth: scheme/case/whitespace variants fail, 10 bad tokens lock out even the right token, unknown routes need auth', async t => {
  const f = await fixture(t);
  const get = (headers, p = '/api/status') => raw(f.admin + p, { headers: { host: `127.0.0.1:${f.port}`, ...headers } });
  assert.equal((await get({ authorization: `bearer ${TOKEN}` })).status, 401);
  assert.equal((await get({ authorization: TOKEN })).status, 401);
  assert.equal((await get({ authorization: `Basic ${TOKEN}` })).status, 401);
  assert.equal((await get({ authorization: `Bearer ${TOKEN.slice(0, -1)}` })).status, 401);
  assert.equal((await get({ authorization: `Bearer ${TOKEN}x` })).status, 401);
  assert.equal((await get({}, '/api/nope')).status, 401);
  assert.equal((await get(f.auth, '/api/nope')).status, 404);
  assert.equal((await raw(f.admin + '/api/status', { method: 'POST', headers: { host: `127.0.0.1:${f.port}`, ...f.auth } })).status, 404);
  assert.equal((await get(f.auth)).status, 200);
  for (let i = 0; i < 9; i++) await get({ authorization: 'Bearer wrong' });
  const lockout = await get({ authorization: 'Bearer wrong' });
  assert.equal(lockout.status, 401);
  assert.equal((await get(f.auth)).status, 429, 'correct token is refused while locked out');
  assert.equal((await get({}, '/api/status')).status, 429);
  assert.equal((await get({}, '/healthz')).status, 200, 'non-API routes are not locked out');
});
test('a successful login resets the failure counter', async t => {
  const f = await fixture(t);
  const get = headers => raw(f.admin + '/api/status', { headers: { host: `127.0.0.1:${f.port}`, ...headers } });
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 8; i++) assert.equal((await get({ authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await get(f.auth)).status, 200);
  }
});
test('createApplication refuses short, missing or whitespace admin tokens', async t => {
  const dataDir = await tempDir(t);
  for (const adminToken of [undefined, '', 'short', 'x'.repeat(31)]) {
    const config = { ...loadConfig({ ADMIN_TOKEN: TOKEN, DATA_DIR: dataDir }), adminToken };
    await assert.rejects(createApplication({ config, agent: {}, tools: {} }), /ADMIN_TOKEN/);
  }
  assert.equal(await exists(path.join(dataDir, 'store.lock')), false, 'refusal must happen before the store is locked');
});

// ---------------------------------------------------------------- Host / Origin
test('Host header variants: only loopback names (lowercase, optional numeric port) are accepted', async t => {
  const f = await fixture(t);
  const status = host => raw(f.admin + '/healthz', { headers: host === undefined ? {} : { host } }).then(r => r.status);
  const accepted = ['127.0.0.1', `127.0.0.1:${f.port}`, 'localhost', `localhost:${f.port}`, '[::1]', `[::1]:${f.port}`, `127.0.0.1:1`];
  for (const host of accepted) assert.equal(await status(host), 200, host);
  const rejected = ['LOCALHOST', `Localhost:${f.port}`, 'localhost.', `localhost.:${f.port}`, '127.0.0.1.', '::1', `::1:${f.port}`, '[::1', '[::1]:', '127.0.0.1:', '127.0.0.1:abc', `127.0.0.1:${f.port}x`,
    '[::ffff:127.0.0.1]', '[0:0:0:0:0:0:0:1]', '127.1', '0.0.0.0', '2130706433', '127.0.0.1.evil.com', 'localhost.evil.com', 'evil.com', `evil.com:${f.port}`,
    'localhost@evil.com', 'evil.com@localhost', 'evil.com#127.0.0.1', 'evil.com/127.0.0.1', 'localhost evil.com', 'localhost,evil.com', 'localhost:80:80'];
  for (const host of rejected) assert.equal(await status(host), 403, JSON.stringify(host));
  const missing = await new Promise((resolve, reject) => { // HTTP/1.0 request with no Host header at all
    import('node:net').then(({ connect }) => { const s = connect(f.port, '127.0.0.1', () => s.write('GET /healthz HTTP/1.0\r\n\r\n')); let d = ''; s.on('data', c => { d += c; }); s.on('end', () => resolve(d)); s.on('error', reject); });
  });
  assert.match(missing, /^HTTP\/1\.1 403/);
});
test('Host port is not matched against the real listening port (documented current behaviour)', async t => {
  const f = await fixture(t);
  const other = f.port === 9 ? 10 : 9;
  assert.equal((await raw(f.admin + '/healthz', { headers: { host: `localhost:${other}` } })).status, 200);
  // ...but an Origin must agree with that very Host header, so a cross-port page still cannot call the API.
  const res = await raw(f.admin + '/api/status', { headers: { host: `127.0.0.1:${f.port}`, origin: `http://127.0.0.1:${other}`, ...f.auth } });
  assert.equal(res.status, 403);
});
test('Host applies to every admin route including static files, API and a Host that mimics another loopback name', async t => {
  const f = await fixture(t);
  for (const p of ['/', '/index.html', '/app.js', '/styles.css', '/favicon.ico', '/healthz', '/api/status', '/api/chat', '/oauth/google/callback']) {
    const r = await raw(f.admin + p, { headers: { host: 'evil.example', ...f.auth } });
    assert.equal(r.status, 403, p);
    assert.equal(r.text.includes('Abliteragent'), false);
  }
});
test('Origin variants on authenticated API calls', async t => {
  const f = await fixture(t);
  const host = `127.0.0.1:${f.port}`;
  const status = (origin, extra = {}) => raw(f.admin + '/api/status', { headers: { host, ...f.auth, ...(origin === undefined ? {} : { origin }), ...extra } }).then(r => r.status);
  assert.equal(await status(undefined), 200, 'non-browser clients send no Origin');
  assert.equal(await status(`http://${host}`), 200);
  assert.equal(await status(`HTTP://${host}`), 200, 'scheme case is normalised by URL parsing');
  assert.equal(await status(`http://${host}/`), 200);
  for (const origin of [`https://${host}`, `http://localhost:${f.port}`, `http://127.0.0.1:${f.port + 1}`, 'http://127.0.0.1', 'null', 'file://', 'not a url', 'ftp://127.0.0.1:' + f.port, `http://${host}.evil.com`, 'http://evil.example', `chrome-extension://abcdef`, 'javascript:alert(1)']) {
    assert.equal(await status(origin), 403, origin);
  }
  // the same applies to state-changing calls and must be enforced before the body is used
  let ran = 0;
  const g = await fixture(t, {}, { agent: { run: async () => { ran += 1; return 'x'; } } });
  const post = await raw(g.admin + '/api/chat', { method: 'POST', headers: { host: `127.0.0.1:${g.port}`, ...g.auth, ...JSON_H, origin: 'http://evil.example' }, body: '{"text":"hi"}' });
  assert.equal(post.status, 403);
  assert.equal(ran, 0);
  // origin is checked after authentication: a bad origin without a token is still just 401
  assert.equal((await raw(f.admin + '/api/status', { headers: { host, origin: 'http://evil.example' } })).status, 401);
});
test('Origin matches a bracketed IPv6 Host exactly', async t => {
  const f = await fixture(t);
  const host = `[::1]:${f.port}`;
  const status = origin => raw(f.admin + '/api/status', { headers: { host, origin, ...f.auth } }).then(r => r.status);
  assert.equal(await status(`http://${host}`), 200);
  assert.equal(await status(`http://127.0.0.1:${f.port}`), 403);
});

// ---------------------------------------------------------------- begin OAuth error path
test('OAuth begin: unconfigured gives 503, begin failure gives generic 503 without audit', async t => {
  let configured = false;
  const g = { status: async () => ({ configured }), begin: async () => { throw new Error('client secret=ABC123LEAK'); }, handleCallback: async () => {} };
  const f = await fixture(t, {}, { googleAuth: g });
  const begin = () => fetch(f.admin + '/api/auth/google/begin', { method: 'POST', headers: f.auth });
  assert.equal((await begin()).status, 503);
  configured = true;
  const res = await begin();
  assert.equal(res.status, 503);
  assert.equal((await res.text()).includes('ABC123LEAK'), false);
  assert.equal((await f.store.recentAudit(10)).some(e => e.type === 'google_authorization_started'), false);
});

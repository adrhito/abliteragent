import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApplication } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createStore } from '../src/store.js';
import twilio from 'twilio';
import http from 'node:http';

async function fixture(t, overrides = {}, dependencies = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'abliter-http-'));
  const config = { ...loadConfig({ ADMIN_TOKEN: 'a'.repeat(64), DATA_DIR: dataDir, SHELL_ENABLED: 'false' }), port: 0, webhookPort: 0, ...overrides };
  const store = await createStore({ dataDir });
  const agent = { run: async ({ text }) => `Finished: ${text}` };
  const tools = { definitions: () => [], status: () => [] };
  const app = await createApplication({ config, store, agent, tools, fetchImpl: async () => Response.json({ data: [{ id: config.modelName }] }), ...dependencies });
  const address = await app.start();
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { config, store, admin: `http://127.0.0.1:${address.admin.port}`, webhook: `http://127.0.0.1:${address.webhook.port}` };
}
test('admin authentication, host/origin checks, local console and redacted status', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(f.admin + '/api/status')).status, 401);
  assert.equal((await fetch(f.admin + '/api/status', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  const headers = { authorization: `Bearer ${f.config.adminToken}` };
  await f.store.enqueueSms({ id: 'SM' + '1'.repeat(32), from: '+15555550100', to: '+15555550200', text: 'private text', status: 'queued', createdAt: new Date().toISOString() });
  const response = await fetch(f.admin + '/api/status', { headers });
  const data = await response.json();
  assert.equal(data.model.available, true);
  assert.equal(data.sms.enabled, false);
  assert.equal(JSON.stringify(data).includes('private text'), false);
  assert.equal(JSON.stringify(data).includes('+15555550100'), false);
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  const badHost = await new Promise((resolve, reject) => {
    const req = http.get(f.admin + '/api/status', { headers: { ...headers, host: 'evil.example' } }, response => { response.resume(); resolve(response.statusCode); });
    req.on('error', reject);
  });
  assert.equal(badHost, 403);
  assert.equal((await fetch(f.admin + '/api/chat', { method: 'POST', headers: { ...headers, origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hello' }) })).status, 403);
  const chat = await fetch(f.admin + '/api/chat', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hello', conversationId: 'console' }) });
  assert.deepEqual(await chat.json(), { reply: 'Finished: hello' });
  assert.equal((await fetch(f.admin + '/api/chat', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: 'null' })).status, 400);
  assert.equal((await fetch(f.admin + '/api/chat', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'x'.repeat(24000) }) })).status, 413);
});
test('public webhook listener exposes no control endpoints or static files', async t => {
  const f = await fixture(t);
  for (const route of ['/', '/api/status', '/api/chat', '/healthz', '/.env', '/src/server.js']) assert.equal((await fetch(f.webhook + route)).status, 404);
  assert.equal((await fetch(f.admin + '/.env')).status, 404);
  assert.equal((await fetch(f.webhook + '/webhooks/twilio', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'Body=test' })).status, 503);
});
test('signed SMS HTTP webhook persists once and rejects forged or ambiguous input', async t => {
  const config = { smsEnabled: true, publicBaseUrl: 'https://sms.example.com', twilioAccountSid: 'AC' + 'a'.repeat(32), twilioAuthToken: 'test-token-not-real', twilioPhoneNumber: '+15555550200', ownerPhones: ['+15555550100'] };
  const f = await fixture(t, config);
  // A queued message would trigger a real send with this fixture; cap at zero so no API request is possible.
  f.config.smsDailySegmentLimit = 0;
  const params = { AccountSid: config.twilioAccountSid, From: config.ownerPhones[0], To: config.twilioPhoneNumber, MessageSid: 'SM' + 'a'.repeat(32), Body: 'hello', NumMedia: '0' };
  const signature = twilio.getExpectedTwilioSignature(config.twilioAuthToken, config.publicBaseUrl + '/webhooks/twilio', params);
  const post = (body, sig = signature) => fetch(f.webhook + '/webhooks/twilio', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig }, body });
  assert.equal((await post(new URLSearchParams(params), 'forged')).status, 403);
  assert.equal((await post(new URLSearchParams(params))).status, 200);
  assert.equal((await post(new URLSearchParams(params))).status, 200);
  const duplicate = new URLSearchParams(params); duplicate.append('Body', 'evil');
  assert.equal((await post(duplicate)).status, 400);
  assert.equal((await f.store.recentJobs(10)).length, 1);
});

test('failed startup releases the store lock', async t => {
  const first = await fixture(t);
  const dataDir = await mkdtemp(path.join(tmpdir(), 'abliter-busy-'));
  const config = { ...loadConfig({ ADMIN_TOKEN: 'b'.repeat(64), DATA_DIR: dataDir }), port: Number(new URL(first.admin).port), webhookPort: 0 };
  const app = await createApplication({ config, tools: { definitions: () => [], status: () => [] }, agent: { run: async () => 'ok' } });
  await assert.rejects(app.start(), /EADDRINUSE/);
  const reopened = await createStore({ dataDir });
  await reopened.close(); await rm(dataDir, { recursive: true, force: true });
});

test('Google authorization begins only for authenticated local admin and callback stays private', async t => {
  let began = 0, callbacks = 0;
  const googleAuth = {
    status: () => ({ configured: true, connected: callbacks > 0, missingScopes: [] }),
    begin: () => { began++; return { url: 'https://accounts.google.com/o/oauth2/v2/auth?state=test-state' }; },
    handleCallback: async ({ code, state, error }) => { if (callbacks || error || state !== 'test-state' || code !== 'private-code') throw new Error('Rejected'); callbacks++; },
  };
  const f = await fixture(t, {}, { googleAuth });
  const headers = { authorization: `Bearer ${f.config.adminToken}` };
  assert.equal((await fetch(f.admin + '/api/auth/google/begin', { method: 'POST' })).status, 401);
  assert.equal((await fetch(f.admin + '/api/auth/google/begin', { method: 'POST', headers: { ...headers, origin: 'https://evil.example' } })).status, 403);
  const begin = await fetch(f.admin + '/api/auth/google/begin', { method: 'POST', headers });
  assert.equal(begin.status, 200); assert.equal(began, 1);
  assert.match((await begin.json()).url, /^https:\/\/accounts\.google\.com\//);
  assert.equal((await fetch(f.webhook + '/oauth/google/callback?code=private-code&state=test-state')).status, 404);
  assert.equal((await fetch(f.admin + '/oauth/google/callback?code=private-code&state=test-state&state=duplicate')).status, 400);
  assert.equal((await fetch(f.admin + '/oauth/google/callback?code=private-code&state=wrong-state')).status, 400);
  const callback = await fetch(f.admin + '/oauth/google/callback?code=private-code&state=test-state');
  assert.equal(callback.status, 200); assert.equal(callback.headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await callback.text()).includes('private-code'), false);
  assert.equal((await fetch(f.admin + '/oauth/google/callback?code=private-code&state=test-state')).status, 400);
  const status = await (await fetch(f.admin + '/api/status', { headers })).json();
  assert.equal(status.googleAuth.connected, true);
  assert.equal(JSON.stringify(status).includes('private-code'), false);
});

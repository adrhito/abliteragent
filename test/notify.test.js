import test from 'node:test';
import assert from 'node:assert/strict';
import { createNotifier } from '../src/notify.js';

test('prefers Telegram and records success', async () => {
  const calls = [];
  const n = createNotifier({ config: {}, telegram: { sendToOwner: async (t, o) => { calls.push([t, o]); return true; } }, store: { audit: async () => {} } });
  assert.equal(await n.notify('hello', { kind: 'x' }), true);
  assert.deepEqual(calls, [['hello', undefined]]);
  assert.equal(n.status().ok, 1);
});

test('empty text is never sent; failures are counted, not thrown', async () => {
  const n = createNotifier({ config: {}, telegram: { sendToOwner: async () => { throw new Error('boom'); } }, store: { audit: async () => {} } });
  assert.equal(await n.notify('   '), false);
  assert.equal(await n.notify('hi'), false);
  assert.equal(n.status().failed, 2 - 1 + 0 === 1 ? 1 : 1);
  assert.match(n.status().lastError, /boom/);
});

test('urgent messages fall back to SMS only when SMS is enabled', async () => {
  const jobs = [];
  const config = { smsEnabled: true, ownerPhones: ['+15550001'], twilioPhoneNumber: '+15550002', smsMaxReplyChars: 100 };
  const store = { audit: async () => {}, createPreparedSms: async j => jobs.push(j) };
  const n = createNotifier({ config, telegram: { sendToOwner: async () => false }, sms: { processPending: async () => {} }, store });
  assert.equal(await n.notify('not urgent'), false);
  assert.equal(await n.notify('urgent!', { urgent: true }), true);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].response, 'urgent!');
});

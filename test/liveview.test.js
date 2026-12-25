import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLiveView, summarize } from '../src/liveview.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('payload')]);
const remoteOk = (calls) => ({ status: () => ({ configured: true }), raw: async (route, body) => { calls.push([route, body]); return { base64: PNG.toString('base64') }; } });

test('screen: returns png, caches within the TTL, refreshes after it', async () => {
  let t = 1000; const calls = [];
  const lv = createLiveView({ remote: remoteOk(calls), store: {}, config: {}, now: () => t });
  const a = await lv.screen();
  assert.equal(a.contentType, 'image/png'); assert.ok(a.data.equals(PNG)); assert.equal(a.takenAt, 1000);
  t = 1500; await lv.screen(); assert.equal(calls.length, 1);
  t = 1900; const c = await lv.screen(); assert.equal(calls.length, 2); assert.equal(c.takenAt, 1900);
});

test('screen: concurrent callers share one capture', async () => {
  const calls = [];
  const lv = createLiveView({ remote: remoteOk(calls), store: {}, config: {} });
  await Promise.all([lv.screen(), lv.screen(), lv.screen()]);
  assert.equal(calls.length, 1);
});

test('screen: null when the worker is down, unconfigured, disabled, or returns junk; recovers later', async () => {
  let fail = true;
  const remote = { status: () => ({ configured: true }), raw: async () => { if (fail) throw new Error('connect ECONNREFUSED'); return { base64: PNG.toString('base64') }; } };
  const lv = createLiveView({ remote, store: {}, config: {} });
  assert.equal(await lv.screen(), null);
  fail = false; assert.ok(await lv.screen());
  assert.equal(await createLiveView({ remote: { status: () => ({ configured: false }), raw: async () => ({}) }, store: {} }).screen(), null);
  assert.equal(await createLiveView({ store: {} }).screen(), null);
  assert.equal(await createLiveView({ remote: remoteOk([]), store: {}, config: { liveViewEnabled: false } }).screen(), null);
  assert.equal(await createLiveView({ remote: { raw: async () => ({ base64: Buffer.from('not a png at all').toString('base64') }) }, store: {} }).screen(), null);
});

test('screen: path-only worker answer is read via read_base64', async () => {
  const calls = [];
  const remote = { raw: async (route, body) => { calls.push(route); return route.endsWith('screenshot') ? { path: '/tmp/s.png' } : { base64: PNG.toString('base64') }; } };
  const s = await createLiveView({ remote, store: {} }).screen();
  assert.ok(s.data.equals(PNG)); assert.deepEqual(calls, ['/v1/desktop/screenshot', '/v1/fs/read_base64']);
});

test('activity: newest first with human summaries, since filter, limit, no secrets', async () => {
  const audit = [
    { type: 'tool_failed', tool: 'mail_send', at: '2026-01-01T10:03:00.000Z', conversationId: 'c1' },
    { type: 'tool_completed', tool: 'shell_run', at: '2026-01-01T10:02:00.000Z' },
    { type: 'tool_started', tool: 'shell_run', at: '2026-01-01T10:01:00.000Z', password: 'hunter2', commandHash: 'abc' },
    { type: 'sms_received', at: '2026-01-01T10:00:00.000Z' },
  ];
  const lv = createLiveView({ store: { recentAudit: async () => audit } });
  const all = await lv.activity();
  assert.deepEqual(all.map(x => x.summary), ['"mail_send" failed', 'Finished "shell_run"', 'Started "shell_run"', 'Received a text message']);
  assert.equal(all[0].conversationId, 'c1'); assert.equal(all[0].tool, 'mail_send');
  assert.ok(!JSON.stringify(all).includes('hunter2'));
  assert.equal((await lv.activity({ since: '2026-01-01T10:01:00.000Z' })).length, 2);
  assert.equal((await lv.activity({ since: Date.parse('2026-01-01T10:03:00.000Z') })).length, 0);
  assert.equal((await lv.activity({ limit: 1 })).length, 1);
});

test('activity: tolerates a missing store and garbage entries; summarize cleans control chars', async () => {
  assert.deepEqual(await createLiveView({}).activity(), []);
  const lv = createLiveView({ store: { recentAudit: async () => [null, 5, 'x', { type: 'weird_event-type' }] } });
  assert.deepEqual((await lv.activity()).map(x => x.summary), ['Weird event type']);
  assert.equal(summarize({ type: 'tool_started', tool: 'a\u0000b\nc' }), 'Started "a b c"');
  assert.equal(summarize({}), 'Event');
});

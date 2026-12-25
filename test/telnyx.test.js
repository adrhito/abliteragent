import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createStore } from '../src/store.js';
import { createTelnyx } from '../src/telnyx/index.js';
import { createSmsTunnel } from '../src/smstunnel.js';

const OWNER = '+15551234567';
const NUMBER = '+15557654321';
const keys = generateKeyPairSync('ed25519');
const PUBLIC = Buffer.from(keys.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');

async function fixture({ status = 200, config: over = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'telnyx-'));
  const store = await createStore({ dataDir: dir });
  const config = { telnyxEnabled: true, telnyxApiKey: 'test-only-key', telnyxPublicKey: PUBLIC, telnyxPhoneNumber: NUMBER, ownerPhones: [OWNER], smsDailySegmentLimit: 10, smsMaxReplyChars: 480, ...over };
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return new Response('{"data":{"id":"out-1"}}', { status }); };
  const channel = createTelnyx({ config, store, agent: { run: async () => 'Done.' }, fetchImpl });
  function request({ id = 'msg-1', from = OWNER, text = 'hi', event = 'message.received', key = keys.privateKey, ts = Math.floor(Date.now() / 1000) } = {}) {
    const rawBody = JSON.stringify({ data: { event_type: event, payload: { id, direction: 'inbound', from: { phone_number: from }, text } } });
    const signature = sign(null, Buffer.from(`${ts}|${rawBody}`), key).toString('base64');
    return { headers: { 'telnyx-signature-ed25519': signature, 'telnyx-timestamp': String(ts) }, rawBody };
  }
  return { channel, calls, request, cleanup: async () => { await channel.close(); await store.close(); await rm(dir, { recursive: true, force: true }); } };
}

test('owner text is answered once through the Telnyx API', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.channel.handleWebhook(f.request())).status, 200);
    assert.equal((await f.channel.handleWebhook(f.request())).status, 200); // redelivery
    await f.channel.processPending();
    await f.channel.processPending();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url, 'https://api.telnyx.com/v2/messages');
    assert.deepEqual(JSON.parse(f.calls[0].init.body), { from: NUMBER, to: OWNER, text: 'Done.' });
    assert.equal(f.calls[0].init.headers.authorization, 'Bearer test-only-key');
  } finally { await f.cleanup(); }
});

test('forged, stale, unsigned and stranger requests are refused', async () => {
  const f = await fixture();
  try {
    const other = generateKeyPairSync('ed25519').privateKey;
    assert.equal((await f.channel.handleWebhook(f.request({ key: other }))).status, 403);
    assert.equal((await f.channel.handleWebhook(f.request({ ts: Math.floor(Date.now() / 1000) - 3600 }))).status, 403);
    assert.equal((await f.channel.handleWebhook({ headers: {}, rawBody: f.request().rawBody })).status, 403);
    assert.equal((await f.channel.handleWebhook(f.request({ from: '+15550000000' }))).status, 403);
    await f.channel.processPending();
    assert.equal(f.calls.length, 0);
  } finally { await f.cleanup(); }
});

test('delivery reports are acknowledged and ignored; a bad public key never accepts', async () => {
  const f = await fixture();
  const bad = await fixture({ config: { telnyxPublicKey: 'nonsense' } });
  try {
    assert.equal((await f.channel.handleWebhook(f.request({ event: 'message.finalized' }))).status, 200);
    await f.channel.processPending();
    assert.equal(f.calls.length, 0);
    assert.equal((await bad.channel.handleWebhook(bad.request())).status, 503);
    assert.equal(bad.channel.status().configured, false);
  } finally { await f.cleanup(); await bad.cleanup(); }
});

test('the tunnel points the Telnyx messaging profile at the webhook', async () => {
  const before = process.env.TUNNEL_METRICS_URL;
  process.env.TUNNEL_METRICS_URL = 'http://tunnel:2000';
  try {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init }); return new Response(url.endsWith('/quicktunnel') ? '{"hostname":"abc.trycloudflare.com"}' : '{}'); };
    const tunnel = createSmsTunnel({ config: { telnyxEnabled: true, telnyxApiKey: 'k', telnyxProfileId: 'p1' }, fetchImpl });
    assert.equal((await tunnel.sync()).synced, true);
    assert.equal(calls[1].url, 'https://api.telnyx.com/v2/messaging_profiles/p1');
    assert.equal(JSON.parse(calls[1].init.body).webhook_url, 'https://abc.trycloudflare.com/webhooks/telnyx');
    assert.equal(calls.length, 2);
  } finally { if (before === undefined) delete process.env.TUNNEL_METRICS_URL; else process.env.TUNNEL_METRICS_URL = before; }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSmsTunnel } from '../src/smstunnel.js';

const config = () => ({ smsEnabled: true, twilioAccountSid: 'AC' + 'a'.repeat(32), twilioAuthToken: 't'.repeat(20), twilioPhoneNumber: '+15550001111', publicBaseUrl: undefined });

test('sms tunnel: reads the tunnel address, sets it as public base URL and points the Twilio number at it', async () => {
  process.env.TUNNEL_METRICS_URL = 'http://tunnel:2000';
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: String(init.body ?? '') });
    if (String(url).endsWith('/quicktunnel')) return { ok: true, json: async () => ({ hostname: 'happy-cat-1.trycloudflare.com' }) };
    if (String(url).includes('IncomingPhoneNumbers.json')) return { ok: true, json: async () => ({ incoming_phone_numbers: [{ sid: 'PN1' }] }) };
    return { ok: true, json: async () => ({}) };
  };
  const cfg = config(); const t = createSmsTunnel({ config: cfg, fetchImpl });
  const s = await t.sync();
  assert.equal(cfg.publicBaseUrl, 'https://happy-cat-1.trycloudflare.com');
  assert.equal(s.synced, true);
  const upd = calls.find(c => c.method === 'POST');
  assert.match(upd.url, /IncomingPhoneNumbers\/PN1\.json/);
  assert.match(decodeURIComponent(upd.body), /SmsUrl=https:\/\/happy-cat-1\.trycloudflare\.com\/webhooks\/twilio/);
  await t.sync(); assert.equal(calls.filter(c => c.method === 'POST').length, 1); // unchanged address: no second update
});

test('sms tunnel: stays quiet when not configured and reports errors without secrets', async () => {
  delete process.env.TUNNEL_METRICS_URL;
  assert.equal((await createSmsTunnel({ config: config() }).sync()).enabled, false);
  process.env.TUNNEL_METRICS_URL = 'http://tunnel:2000';
  const t = createSmsTunnel({ config: config(), fetchImpl: async () => ({ ok: false }) });
  const s = await t.sync(); assert.equal(s.synced, false); assert.match(s.error, /not ready/);
  delete process.env.TUNNEL_METRICS_URL;
});

// SMS through Telnyx (a Twilio alternative). Only the wire format lives here: the owner allowlist, permanent dedupe,
// job states and daily segment budget are the shared ones in src/smsgate.
import { createPublicKey, verify } from 'node:crypto';
import { createSmsGate } from '../smsgate/index.js';

const API = 'https://api.telnyx.com/v2/messages';
const SKEW_S = 300;

// The portal shows the Ed25519 public key as 32 base64 bytes.
function publicKey(b64) {
  const raw = Buffer.from(String(b64 ?? ''), 'base64');
  if (raw.length !== 32) return null;
  try { return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' }); } catch { return null; }
}

export function createTelnyx({ config, store, agent, fetchImpl = fetch, now = Date.now }) {
  const key = publicKey(config.telnyxPublicKey);
  const one = v => (Array.isArray(v) ? v[0] : v);

  const provider = {
    name: 'telnyx',
    webhookPath: '/webhooks/telnyx',
    secrets: [config.telnyxApiKey],
    enabled: () => config.telnyxEnabled,
    configured: () => Boolean(key && config.telnyxApiKey && /^\+[1-9]\d{7,14}$/.test(config.telnyxPhoneNumber ?? '')),
    verify(headers, raw) {
      const signature = one(headers?.['telnyx-signature-ed25519']);
      const timestamp = one(headers?.['telnyx-timestamp']);
      if (typeof signature !== 'string' || typeof timestamp !== 'string' || !/^\d{9,12}$/.test(timestamp)) return false;
      if (Math.abs(now() / 1000 - Number(timestamp)) > SKEW_S) return false;
      return verify(null, Buffer.concat([Buffer.from(`${timestamp}|`), raw]), key, Buffer.from(signature, 'base64'));
    },
    normalize(body) {
      const data = body?.data;
      const message = data?.payload;
      if (data?.event_type !== 'message.received' || message?.direction !== 'inbound') return { event: 'ignored', payload: {} };
      return { event: 'sms:received', id: message.id, payload: { sender: message.from?.phone_number, message: message.text } };
    },
    async send(job, text) {
      const res = await fetchImpl(API, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { authorization: `Bearer ${config.telnyxApiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: config.telnyxPhoneNumber, to: job.from, text }),
      });
      let json = null;
      try { json = await res.json(); } catch { /* body is optional */ }
      return { status: res.status, ok: res.status >= 200 && res.status < 300, gateId: typeof json?.data?.id === 'string' ? json.data.id : undefined };
    },
  };

  return createSmsGate({ config, store, agent, fetchImpl, provider });
}

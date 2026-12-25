// Self-hosted Android SMS gateway channel (capcom6 "SMS Gateway for Android" / SMSGate).
// Mirrors src/sms/index.js: authenticated webhook -> owner allowlist -> permanent dedupe -> job stored before ack;
// the worker uses the same job states and the same atomic budget path (reserveAndMarkSending).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { estimateSmsSegments } from '../sms/index.js';

const PHONE = /^\+[1-9]\d{7,14}$/;
const KEYWORDS = /^(STOP|STOPALL|UNSUBSCRIBE|CANCEL|END|QUIT|REVOKE|OPTOUT|START|YES|UNSTOP|HELP|INFO)$/i;
const MAX_BODY_BYTES = 64 * 1024;
const SEND_TIMEOUT_MS = 15000;
const DEFAULT_SKEW_S = 300;
const WEBHOOK_PATH = '/webhooks/smsgate';
const GATE_TO = 'smsgate';
const STATE_EVENTS = new Set(['sms:sent', 'sms:delivered', 'sms:failed']);

const reply = (status, body = '{"ok":true}') => ({
  status, body, contentType: status === 200 ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
});

function clipReply(value, maxChars) {
  const text = String(value ?? '').trim() || 'The task completed without a text response.';
  if (text.length <= maxChars) return text;
  let clipped = '';
  for (const char of text) {
    if (clipped.length + char.length > maxChars - 3) break;
    clipped += char;
  }
  return `${clipped}...`;
}

function privateHost(host) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  const kind = isIP(h);
  if (kind === 4) {
    const [a, b] = h.split('.').map(Number);
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127); // 100.64/10 covers Tailscale-style overlays
  }
  if (kind === 6) return h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  return h === 'localhost' || h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.internal');
}

// https anywhere, or http only to a loopback/LAN/overlay address. Never credentials in the URL.
export function gateUrlPolicy(value) {
  let url;
  try { url = new URL(String(value ?? '')); } catch { return { ok: false, reason: 'not a valid URL' }; }
  if (url.username || url.password) return { ok: false, reason: 'credentials must not be in the URL' };
  if (url.protocol === 'https:') return { ok: true, url };
  if (url.protocol === 'http:' && privateHost(url.hostname)) return { ok: true, url };
  return { ok: false, reason: 'plain http is only allowed for loopback, LAN or overlay addresses' };
}

function header(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

const normalizePhone = value => String(value ?? '').replace(/[\s().-]/g, '');

// `provider` lets another HTTP SMS service (src/telnyx) reuse this queue, dedupe and budget path with its own wire format.
export function createSmsGate({ config, store, agent, fetchImpl = fetch, provider }) {
  const channel = provider?.name ?? GATE_TO;
  const owners = new Set((config.ownerPhones ?? []).map(normalizePhone));
  const secrets = (provider?.secrets ?? [config.smsGatePassword, config.smsGateToken, config.smsGateWebhookSecret])
    .map(value => String(value ?? '')).filter(Boolean);
  const basic = config.smsGateUser && config.smsGatePassword
    ? Buffer.from(`${config.smsGateUser}:${config.smsGatePassword}`).toString('base64') : '';
  const sendPath = config.smsGateSendPath ?? '/message';
  const skewS = Number.isFinite(config.smsGateTimestampSkewSeconds) ? config.smsGateTimestampSkewSeconds : DEFAULT_SKEW_S;
  const policy = gateUrlPolicy(config.smsGateUrl);
  let active;
  let stopping = false;
  const state = { lastWebhookAt: null, lastSendAt: null, lastSendOk: null, lastError: null, accepted: 0, rejected: 0 };

  const redact = text => {
    let out = String(text ?? '');
    for (const secret of secrets) out = out.split(secret).join('[REDACTED]');
    if (basic) out = out.split(basic).join('[REDACTED]');
    return out.replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+\/-]+=*/gi, '$1 [REDACTED]');
  };
  const audit = async event => {
    try { await store.audit({ ...event, at: new Date().toISOString() }); } catch { /* audit failure is non-fatal */ }
  };
  const credentialed = Boolean(config.smsGateToken || basic);
  const enabled = () => Boolean(provider ? provider.enabled() : config.smsGateEnabled);
  const configured = () => Boolean(
    (provider ? provider.configured() : policy.ok && credentialed && config.smsGateWebhookSecret) && owners.size && [...owners].every(p => PHONE.test(p)),
  );

  function verifySignature(headers, rawBody) {
    const signature = header(headers, 'x-signature');
    const timestamp = header(headers, 'x-timestamp');
    if (typeof signature !== 'string' || typeof timestamp !== 'string' || !/^\d{9,12}$/.test(timestamp) || !/^[0-9a-fA-F]{64}$/.test(signature)) return false;
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > skewS) return false;
    const expected = createHmac('sha256', config.smsGateWebhookSecret).update(rawBody).update(timestamp).digest();
    const given = Buffer.from(signature, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  async function handleWebhook({ headers, rawBody } = {}) {
    if (stopping || !enabled() || !configured()) return reply(503, 'SMS gateway is not enabled, configured, or accepting work.');
    const raw = Buffer.isBuffer(rawBody) ? rawBody : typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : null;
    if (!raw || raw.length > MAX_BODY_BYTES) return reply(400, 'Invalid body.');
    let valid = false;
    try { valid = (provider?.verify ?? verifySignature)(headers, raw); } catch { /* fail closed */ }
    if (!valid) { state.rejected++; return reply(403, 'Invalid signature.'); }
    state.lastWebhookAt = new Date().toISOString();
    let envelope;
    try { envelope = JSON.parse(raw.toString('utf8')); } catch { return reply(400, 'Invalid JSON.'); }
    if (provider) envelope = provider.normalize(envelope); // into the gateway's {event, id, payload} shape
    const payload = envelope?.payload;
    if (!envelope || typeof envelope !== 'object' || !payload || typeof payload !== 'object') return reply(400, 'Invalid payload.');

    if (STATE_EVENTS.has(envelope.event)) { await recordDelivery(envelope.event, payload); return reply(200); }
    if (envelope.event !== 'sms:received') return reply(200); // other events (mms, ping, started) are acknowledged and ignored

    if (!owners.has(normalizePhone(payload.sender))) {
      state.rejected++;
      await audit({ type: 'sms_rejected', reason: 'sender_not_owner' });
      return reply(403, 'Sender not authorized.');
    }
    const text = payload.message;
    const maxInbound = config.smsMaxInboundChars ?? 1600;
    const idSource = envelope.id ?? payload.messageId;
    if (typeof idSource !== 'string' || !/^[A-Za-z0-9_.:-]{1,120}$/.test(idSource) || typeof text !== 'string' || !text.trim() || text.length > maxInbound) {
      return reply(400, 'Unsupported SMS payload.');
    }
    if (KEYWORDS.test(text.trim())) return reply(200);
    // Permanent dedupe: the store refuses an existing job id. Stored before we acknowledge.
    const created = await store.enqueueSms({
      id: `${provider ? provider.name : 'gate'}-${idSource}`, from: normalizePhone(payload.sender), to: channel, text,
      status: 'queued', createdAt: new Date().toISOString(),
    });
    if (created) state.accepted++;
    return reply(200);
  }

  async function recordDelivery(event, payload) {
    try {
      if (typeof payload.messageId !== 'string' || typeof store.getSmsJob !== 'function') return;
      const job = await store.getSmsJob(payload.messageId);
      if (!job || job.to !== channel) return;
      const patch = { deliveryState: event.slice(4) };
      if (event === 'sms:failed') patch.error = 'Gateway reported the send failed; reconcile on the phone before resending.';
      await store.updateSms(job.id, patch);
      await audit({ type: 'sms_gate_state', jobId: job.id, status: patch.deliveryState });
    } catch { /* state callbacks are advisory */ }
  }

  async function gateSend(job, body) {
    const base = policy.url;
    const url = new URL(sendPath.replace(/^\/?/, '/'), base.origin + (base.pathname === '/' ? '/' : base.pathname.replace(/\/?$/, '/')));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      const res = await fetchImpl(url.toString(), {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          authorization: config.smsGateToken ? `Bearer ${config.smsGateToken}` : `Basic ${basic}`,
        },
        body: JSON.stringify({ id: job.id, textMessage: { text: body }, phoneNumbers: [job.from], withDeliveryReport: true }),
      });
      let json = null;
      try { json = JSON.parse((await res.text()).slice(0, 4096)); } catch { /* body is optional */ }
      return { status: res.status, ok: res.status >= 200 && res.status < 300, gateId: typeof json?.id === 'string' ? json.id : undefined };
    } finally { clearTimeout(timer); }
  }

  async function drain() {
    if (!enabled() || !configured()) return;
    for (const job of await store.pendingSms()) {
      if (stopping) break;
      if (job.to !== channel || !['queued', 'prepared'].includes(job.status)) continue; // not ours
      if (!owners.has(normalizePhone(job.from))) {
        await store.updateSms(job.id, { status: 'failed', error: 'Owner no longer authorized.' });
        continue;
      }
      let body = job.response;
      if (job.status === 'queued') {
        await store.updateSms(job.id, { status: 'processing', startedAt: new Date().toISOString() });
        try {
          body = clipReply(await agent.run({ conversationId: job.from, text: job.text }), config.smsMaxReplyChars ?? 480);
          await store.updateSms(job.id, { status: 'prepared', response: body });
        } catch {
          await store.updateSms(job.id, { status: 'failed', error: 'Agent execution failed; inspect local logs before retrying.' });
          await audit({ type: 'sms_agent_failed', jobId: job.id });
          continue;
        }
      }
      if (typeof body !== 'string' || !body) {
        await store.updateSms(job.id, { status: 'failed', error: 'Prepared SMS response is missing.' });
        continue;
      }
      body = clipReply(body, config.smsMaxReplyChars ?? 480);
      const segments = estimateSmsSegments(body);
      const limit = config.smsDailySegmentLimit;
      const date = new Date().toISOString().slice(0, 10);
      const sendingPatch = { response: body, sendingAt: new Date().toISOString() };
      let outcome;
      if (!Number.isInteger(limit) || limit < 1) outcome = 'over_budget';
      else outcome = await store.reserveAndMarkSending({ jobId: job.id, segments, limit, date, patch: sendingPatch });
      if (outcome === 'over_budget') {
        await store.updateSms(job.id, { status: 'budget_exceeded', response: body, segments });
        await audit({ type: 'sms_budget_exceeded', jobId: job.id, segments });
        continue;
      }
      if (outcome !== 'reserved') continue;
      // 'sending' is persisted before the request. Transport errors/timeouts/5xx may mean the phone queued it: never retried.
      let result;
      state.lastSendAt = new Date().toISOString();
      try {
        result = await (provider ? provider.send(job, body) : gateSend(job, body));
      } catch (error) {
        state.lastSendOk = false;
        state.lastError = redact(`send transport failure: ${error?.name ?? 'Error'}`).slice(0, 200);
        try {
          await store.updateSms(job.id, { error: 'Delivery outcome uncertain; check the phone before retrying.' });
          await audit({ type: 'sms_send_uncertain', jobId: job.id });
        } catch { /* stays 'sending' */ }
        continue;
      }
      if (!result.ok) {
        state.lastSendOk = false;
        state.lastError = `gateway answered HTTP ${result.status}`;
        const definite = [400, 401, 403, 404, 422].includes(result.status);
        try {
          if (definite) {
            // The gateway refused the request outright: nothing was queued, so give the reservation back.
            await store.updateSms(job.id, { status: 'failed', error: `Gateway rejected the send (HTTP ${result.status}).` });
            if (typeof store.releaseSmsReservation === 'function') await store.releaseSmsReservation({ jobId: job.id });
            await audit({ type: 'sms_send_rejected', jobId: job.id, status: String(result.status) });
          } else {
            await store.updateSms(job.id, { error: `Delivery outcome uncertain (HTTP ${result.status}); check the phone before retrying.` });
            await audit({ type: 'sms_send_uncertain', jobId: job.id });
          }
        } catch { /* bookkeeping failure is non-fatal */ }
        continue;
      }
      state.lastSendOk = true;
      state.lastError = null;
      try {
        await store.updateSms(job.id, { status: 'sent', outboundSid: result.gateId ?? job.id, sentAt: new Date().toISOString() });
      } catch {
        try { await store.updateSms(job.id, { error: 'Accepted by the gateway but the sent status could not be saved; reconcile on the phone.' }); } catch { /* non-fatal */ }
        continue;
      }
      await audit({ type: 'sms_sent', jobId: job.id, segments, outboundSid: result.gateId ?? job.id });
    }
  }

  function processPending() {
    if (stopping) return active ?? Promise.resolve();
    if (!active) active = drain().finally(() => { active = undefined; });
    return active;
  }
  async function close() { stopping = true; await active; }
  // Only what is known locally. 'accepted' counts verified inbound texts; nothing here proves the phone is reachable.
  function status() {
    return {
      enabled: enabled(), configured: configured(),
      ...(provider ? { webhookPath: provider.webhookPath } : { urlPolicy: policy.ok ? 'ok' : policy.reason, webhookPath: WEBHOOK_PATH }),
      dailySegmentLimit: config.smsDailySegmentLimit,
      lastWebhookAt: state.lastWebhookAt, lastSendAt: state.lastSendAt, lastSendOk: state.lastSendOk,
      lastError: state.lastError ? redact(state.lastError) : null,
      accepted: state.accepted, rejected: state.rejected, phoneReachable: 'unknown',
    };
  }
  return { handleWebhook, processPending, status, close };
}

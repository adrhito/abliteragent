import twilio from 'twilio';

const GSM_BASIC = new Set('@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà');
const GSM_EXTENDED = new Set('\f^{}\\[~]|€');
const PHONE = /^\+[1-9]\d{7,14}$/;
const SID = /^SM[0-9a-fA-F]{32}$/;
const ACK = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

// Reserve conservatively using toll-free US/Canada multipart capacities.
// ESC pairs and surrogate pairs must stay together within a segment.
export function estimateSmsSegments(text) {
  if (!text) return 0;
  const gsmWidths = [];
  let unicode = false;
  for (const char of text) {
    if (GSM_BASIC.has(char)) gsmWidths.push(1);
    else if (GSM_EXTENDED.has(char)) gsmWidths.push(2);
    else { unicode = true; break; }
  }
  const widths = unicode ? Array.from(text, char => char.length) : gsmWidths;
  if (widths.reduce((sum, width) => sum + width, 0) <= (unicode ? 70 : 160)) return 1;
  const capacity = unicode ? 66 : 152;
  let segments = 1, used = 0;
  for (const width of widths) {
    if (used + width > capacity) { segments++; used = 0; }
    used += width;
  }
  return segments;
}

function response(status, body = ACK) {
  return { status, body, contentType: status === 200 ? 'text/xml; charset=utf-8' : 'text/plain; charset=utf-8' };
}

function clipReply(value, maxChars) {
  const text = String(value ?? '').trim() || 'The task completed without a text response.';
  if (text.length <= maxChars) return text;
  // Array.from prevents splitting a surrogate pair at the boundary.
  let clipped = '';
  for (const char of text) {
    if (clipped.length + char.length > maxChars - 3) break;
    clipped += char;
  }
  return `${clipped}...`;
}

export function createSms({ config, store, agent, client }) {
  const owners = new Set(config.ownerPhones ?? []);
  let active;
  let stopping = false;
  let twilioClient = client;
  const configured = () => Boolean(
    /^AC[0-9a-fA-F]{32}$/.test(config.twilioAccountSid ?? '') &&
    config.twilioAuthToken && PHONE.test(config.twilioPhoneNumber ?? '') &&
    owners.size && [...owners].every(phone => PHONE.test(phone)) &&
    /^https:\/\//.test(config.publicBaseUrl ?? '')
  );
  const webhookUrl = `${String(config.publicBaseUrl ?? '').replace(/\/$/, '')}/webhooks/twilio`;
  const audit = event => store.audit({ ...event, at: new Date().toISOString() });

  async function handleWebhook({ url, signature, params }) {
    if (stopping || !config.smsEnabled || !configured()) return response(503, 'SMS is not enabled, configured, or accepting work.');
    // The external canonical URL is configuration, never an untrusted Host header.
    if (url !== webhookUrl || typeof signature !== 'string' || !signature || !params || typeof params !== 'object' || Array.isArray(params)) {
      return response(403, 'Invalid webhook.');
    }
    if (Object.values(params).some(value => typeof value !== 'string')) return response(400, 'Invalid form fields.');
    let valid = false;
    try { valid = twilio.validateRequest(config.twilioAuthToken, signature, webhookUrl, params); } catch { /* fail closed */ }
    if (!valid) return response(403, 'Invalid signature.');
    if (!owners.has(params.From) || params.To !== config.twilioPhoneNumber || params.AccountSid !== config.twilioAccountSid) {
      await audit({ type: 'sms_rejected', reason: 'sender_or_account' });
      return response(403, 'Sender or account not authorized.');
    }
    const maxInbound = config.smsMaxInboundChars ?? 1600;
    if (!SID.test(params.MessageSid ?? '') || !params.Body?.trim() || params.Body.length > maxInbound || !/^0$/.test(params.NumMedia ?? '0')) {
      return response(400, 'Unsupported SMS payload.');
    }
    // Twilio default keywords (https://www.twilio.com/docs/messaging/tutorials/advanced-opt-out, checked 2026-12-18):
    // opt-out STOP UNSUBSCRIBE END QUIT STOPALL REVOKE OPTOUT CANCEL; opt-in START UNSTOP YES; help HELP INFO.
    // Matching is case-insensitive per the docs; whole-body after trimming is kept conservatively (the page
    // does not specify punctuation handling, so "stop." is NOT a keyword). Handled by Twilio, never assignments.
    if (/^(STOP|STOPALL|UNSUBSCRIBE|CANCEL|END|QUIT|REVOKE|OPTOUT|START|YES|UNSTOP|HELP|INFO)$/i.test(params.Body.trim())) return response(200);
    await store.enqueueSms({
      id: params.MessageSid, from: params.From, to: params.To, text: params.Body,
      status: 'queued', createdAt: new Date().toISOString(),
    });
    return response(200);
  }

  async function drain() {
    if (!config.smsEnabled || !configured()) return;
    for (const job of await store.pendingSms()) {
      if (stopping) break;
      if (!['queued', 'prepared'].includes(job.status)) continue;
      if (job.to === 'smsgate' || job.to === 'telnyx') continue; // owned by the other text adapters
      if (!owners.has(job.from) || job.to !== config.twilioPhoneNumber) {
        await store.updateSms(job.id, { status: 'failed', error: 'Owner or destination no longer authorized.' });
        continue;
      }
      let body = job.response;
      if (job.status === 'queued') {
        // A restart cannot safely repeat arbitrary agent tool effects.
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
      // No send was attempted if constructing the client fails, so do it before reserving anything.
      twilioClient ??= twilio(config.twilioAccountSid, config.twilioAuthToken, { autoRetry: false, timeout: 15000 });
      const date = new Date().toISOString().slice(0, 10);
      const sendingPatch = { response: body, sendingAt: new Date().toISOString() };
      let outcome;
      if (!Number.isInteger(limit) || limit < 1) outcome = 'over_budget';
      else if (typeof store.reserveAndMarkSending === 'function') {
        // One atomic mutation: budget reservation + prepared -> sending, idempotent per job.
        outcome = await store.reserveAndMarkSending({ jobId: job.id, segments, limit, date, patch: sendingPatch });
      } else {
        // Compatibility path for minimal fake stores only; the real store is always atomic.
        outcome = await store.reserveSmsBudget({ segments, limit, date }) ? 'reserved' : 'over_budget';
        if (outcome === 'reserved') await store.updateSms(job.id, { status: 'sending', segments, ...sendingPatch });
      }
      if (outcome === 'over_budget') {
        // Terminal by design: budget_exceeded jobs are never replayed automatically.
        await store.updateSms(job.id, { status: 'budget_exceeded', response: body, segments });
        await audit({ type: 'sms_budget_exceeded', jobId: job.id, segments });
        continue;
      }
      if (outcome !== 'reserved') continue; // already_in_flight / not_prepared: never reserve or send again.
      // 'sending' is persisted before the POST: a network failure can mean Twilio accepted the message.
      // Sending jobs intentionally require manual reconciliation, never blind retries.
      let sent;
      try {
        sent = await twilioClient.messages.create({ to: job.from, from: config.twilioPhoneNumber, body });
      } catch {
        try {
          await store.updateSms(job.id, { error: 'Delivery outcome uncertain; reconcile in Twilio before retrying.' });
          await audit({ type: 'sms_send_uncertain', jobId: job.id });
        } catch { /* job stays 'sending'; bookkeeping failure is non-fatal */ }
        continue;
      }
      // Twilio returned a sid: from here nothing may move the job back to 'sending'.
      try {
        await store.updateSms(job.id, { status: 'sent', outboundSid: sent.sid, sentAt: new Date().toISOString() });
      } catch {
        try { await store.updateSms(job.id, { outboundSid: sent.sid, error: 'Sent via Twilio but the sent status could not be saved; reconcile in Twilio.' }); } catch { /* non-fatal */ }
        continue;
      }
      try { await audit({ type: 'sms_sent', jobId: job.id, segments, outboundSid: sent.sid }); } catch { /* audit failure is non-fatal */ }
    }
  }

  function processPending() {
    if (stopping) return active ?? Promise.resolve();
    if (!active) active = drain().finally(() => { active = undefined; });
    return active;
  }
  async function close() {
    stopping = true;
    await active;
  }
  function status() {
    return { enabled: Boolean(config.smsEnabled), configured: configured(), dailySegmentLimit: config.smsDailySegmentLimit, webhookPath: '/webhooks/twilio' };
  }
  return { handleWebhook, processPending, status, close };
}

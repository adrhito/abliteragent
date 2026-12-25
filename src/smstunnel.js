// Keeps SMS working on a home computer with no public address. A small cloudflared container (docker/compose.tunnel.yml)
// opens a free HTTPS tunnel to the webhook port; its URL changes on every restart, so this module reads the current URL,
// stores it as the public base URL and points the Twilio number's incoming-message webhook at it. Only runs when
// TUNNEL_METRICS_URL is set and Twilio is configured. Never logs credentials.
export function createSmsTunnel({ config, store, fetchImpl = fetch, intervalMs = 5 * 60 * 1000 } = {}) {
  const metrics = process.env.TUNNEL_METRICS_URL || '';
  let timer = null, current = '', lastError = null, synced = false;
  const twilioOn = () => Boolean(config.smsEnabled && config.twilioAccountSid && config.twilioAuthToken && config.twilioPhoneNumber);
  const telnyxOn = () => Boolean(config.telnyxEnabled && config.telnyxApiKey && config.telnyxProfileId);
  const enabled = () => Boolean(metrics && (twilioOn() || telnyxOn()));
  const auth = () => `Basic ${Buffer.from(`${config.twilioAccountSid}:${config.twilioAuthToken}`).toString('base64')}`;
  const twilio = (path, init = {}) => fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${config.twilioAccountSid}/${path}`, { ...init, headers: { authorization: auth(), ...(init.headers || {}) }, signal: AbortSignal.timeout(15000) });

  async function discover() {
    const r = await fetchImpl(`${metrics.replace(/\/$/, '')}/quicktunnel`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error('tunnel not ready');
    const host = String((await r.json())?.hostname ?? '');
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host)) throw new Error('tunnel not ready');
    return `https://${host}`;
  }
  async function pointNumberAt(base) {
    const list = await twilio(`IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(config.twilioPhoneNumber)}`);
    if (!list.ok) throw new Error(`Twilio rejected the account login (HTTP ${list.status})`);
    const sid = (await list.json())?.incoming_phone_numbers?.[0]?.sid;
    if (!sid) throw new Error('That Twilio number is not on this account');
    const body = new URLSearchParams({ SmsUrl: `${base}/webhooks/twilio`, SmsMethod: 'POST' });
    const upd = await twilio(`IncomingPhoneNumbers/${sid}.json`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    if (!upd.ok) throw new Error(`Could not update the Twilio webhook (HTTP ${upd.status})`);
  }
  async function pointProfileAt(base) {
    const r = await fetchImpl(`https://api.telnyx.com/v2/messaging_profiles/${encodeURIComponent(config.telnyxProfileId)}`, { method: 'PATCH', redirect: 'error', signal: AbortSignal.timeout(15000), headers: { authorization: `Bearer ${config.telnyxApiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ webhook_url: `${base}/webhooks/telnyx`, webhook_api_version: '2' }) });
    if (!r.ok) throw new Error(`Could not update the Telnyx webhook (HTTP ${r.status})`);
  }
  async function sync() {
    if (!enabled()) return { enabled: false };
    try {
      const base = await discover();
      if (base !== current || !synced) {
        config.publicBaseUrl = base;
        synced = false;
        if (twilioOn()) await pointNumberAt(base);
        if (telnyxOn()) await pointProfileAt(base);
        current = base; synced = true;
        await store?.audit?.({ type: 'sms_tunnel_synced' }).catch(() => {});
      }
      lastError = null;
    } catch (e) { lastError = String(e?.message ?? e).slice(0, 200); }
    return status();
  }
  function status() { return { enabled: enabled(), url: current || null, synced, error: lastError }; }
  return {
    status, sync,
    start() { if (!enabled() || timer) return; sync(); timer = setInterval(() => { sync(); }, intervalMs); timer.unref?.(); },
    stop() { clearInterval(timer); timer = null; },
  };
}

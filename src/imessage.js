// iMessage channel through a BlueBubbles server (https://bluebubbles.app), which must run on a Mac signed in to iMessage.
// Apple offers no other way to reach iMessage, so this needs a Mac (or a Mac VM) somewhere on your network.
// We poll the server for new messages from the owner's handles and answer through the same agent as Telegram.
import { gateUrlPolicy } from './smsgate/index.js';
const SEND_TIMEOUT_MS = 20000;
const normHandle = v => String(v ?? '').trim().toLowerCase().replace(/[\s().-]/g, '');

export function createIMessage({ config, agent, fetchImpl = fetch, now = Date.now, log = () => {} } = {}) {
  const base = String(config.imessageUrl ?? '').replace(/\/+$/, '');
  const password = String(config.imessagePassword ?? '');
  const owners = new Set((config.imessageOwners ?? []).map(normHandle).filter(Boolean));
  // The server password travels in the query string: https anywhere, or plain http only on a private/LAN address.
  const urlOk = !base || gateUrlPolicy(base).ok;
  const enabled = Boolean(config.imessageEnabled && base && password && owners.size && urlOk);
  const state = { lastPollAt: null, lastError: null, received: 0, sent: 0 };
  let timer = null, cursor = now(), busy = false, stopped = false;
  const seen = new Set();

  async function api(path, body) {
    const url = `${base}/api/v1${path}${path.includes('?') ? '&' : '?'}password=${encodeURIComponent(password)}`;
    const res = await fetchImpl(url, { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(SEND_TIMEOUT_MS), headers: body ? { 'Content-Type': 'application/json' } : {}, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!res.ok) throw new Error(`BlueBubbles returned HTTP ${res.status}`);
    return res.json();
  }
  const clip = (t, n = 1500) => { const s = String(t ?? '').trim() || 'Done.'; return s.length <= n ? s : `${s.slice(0, n - 3)}...`; };

  async function sendText(chatGuid, text) {
    const message = clip(text);
    await api('/message/text', { chatGuid, tempGuid: `abl-${now()}-${Math.random().toString(16).slice(2, 8)}`, message, text: message, method: 'apple-script' });
    state.sent += 1;
    return true;
  }
  // Used by proactive alerts: message the first owner handle directly.
  async function sendToOwner(text) {
    if (!enabled) return false;
    try { return await sendText(`iMessage;-;${[...owners][0]}`, text); } catch (e) { state.lastError = String(e?.message ?? e).slice(0, 160); return false; }
  }

  async function poll() {
    if (!enabled || busy || stopped) return;
    busy = true;
    try {
      const data = await api('/message/query', { limit: 25, sort: 'ASC', after: cursor, with: ['chat', 'handle'] });
      state.lastPollAt = new Date(now()).toISOString(); state.lastError = null;
      for (const m of data?.data ?? []) {
        cursor = Math.max(cursor, Number(m.dateCreated) || cursor);
        if (!m?.guid || seen.has(m.guid)) continue;
        seen.add(m.guid); if (seen.size > 500) seen.delete(seen.values().next().value);
        if (m.isFromMe) continue;
        const from = normHandle(m.handle?.address);
        const text = String(m.text ?? '').trim();
        if (!text || !owners.has(from)) continue; // only the owner can drive the agent
        state.received += 1;
        const chatGuid = m.chats?.[0]?.guid ?? `iMessage;-;${m.handle.address}`;
        agent.run({ conversationId: `imessage:${from}`, text: text.slice(0, 4000) })
          .then(reply => sendText(chatGuid, reply))
          .catch(e => { state.lastError = String(e?.message ?? e).slice(0, 160); log(state.lastError); });
      }
    } catch (e) { state.lastError = String(e?.message ?? e).slice(0, 160); }
    finally { busy = false; }
  }

  return {
    enabled, sendToOwner, send: (handle, text) => sendText(`iMessage;-;${handle}`, text),
    start() { if (!enabled || timer) return; cursor = now(); timer = setInterval(() => poll(), Number(config.imessagePollMs) || 3000); timer.unref?.(); },
    stop() { stopped = true; if (timer) clearInterval(timer); timer = null; },
    poll,
    status: () => ({ enabled, configured: Boolean(base && password), owners: owners.size, ...(urlOk ? {} : { error: 'IMESSAGE_URL must be https, or http on a private address' }), ...state }),
  };
}

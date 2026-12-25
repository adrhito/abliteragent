// Live view: a short-cached screenshot of the sandbox desktop and a human-readable activity feed built from the audit log.
const SCREEN_TTL_MS = 800;
const MAX_PNG_BYTES = 16 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

const clean = (v, max = 120) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');

// Short human sentence for one audit event. Never includes arguments or secrets (audit events do not carry them).
export function summarize(event) {
  const type = clean(event?.type, 64);
  const tool = clean(event?.tool || event?.name, 64);
  const what = tool ? `"${tool}"` : 'a tool';
  switch (type) {
    case 'tool_started': return event?.summary ? `Started ${what} (${clean(event.summary, 110)})` : `Started ${what}`;
    case 'tool_completed': return `Finished ${what}`;
    case 'tool_failed': return `${tool ? `"${tool}"` : 'A tool'} failed`;
    case 'tool_denied': return `Owner did not approve ${what}`;
    case 'model_error': return 'The model returned an error';
    case 'model_call': return 'Asked the model';
    case 'sms_sent': return 'Sent a text message';
    case 'sms_failed': return 'A text message failed to send';
    case 'sms_received': return 'Received a text message';
    default: {
      if (!type) return 'Event';
      const words = type.replace(/[_-]+/g, ' ').trim();
      return words.charAt(0).toUpperCase() + words.slice(1);
    }
  }
}

function toMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v) { const n = Number(v); if (Number.isFinite(n) && /^\d+$/.test(v)) return n; const d = Date.parse(v); if (Number.isFinite(d)) return d; }
  return NaN;
}

export function createLiveView({ remote, store, config = {}, now = () => Date.now() } = {}) {
  let cached = null; // { at, shot }
  let pageCache = null;
  let inflight = null;

  async function capture() {
    if (!remote || typeof remote.raw !== 'function') throw new Error('Remote worker not available');
    const status = typeof remote.status === 'function' ? remote.status() : null;
    if (status && status.configured === false) throw new Error('Remote worker is not configured');
    const shot = await remote.raw('/v1/desktop/screenshot');
    const pick = o => [o?.base64, o?.data, o?.content, o?.bytes].find(v => typeof v === 'string' || Buffer.isBuffer(v) || v instanceof Uint8Array);
    let b64 = pick(shot);
    if (!b64 && typeof shot?.path === 'string') {
      const file = await remote.raw('/v1/fs/read_base64', { path: shot.path });
      b64 = pick(file);
    }
    let data;
    if (Buffer.isBuffer(b64)) data = b64;
    else if (b64 instanceof Uint8Array) data = Buffer.from(b64);
    else if (typeof b64 === 'string') data = Buffer.from(b64.replace(/^data:[^,]*,/, ''), 'base64');
    else throw new Error('Worker returned no screenshot data');
    if (data.length < 8 || data.length > MAX_PNG_BYTES || !data.subarray(0, 4).equals(PNG_MAGIC)) throw new Error('Worker returned an invalid screenshot');
    return { contentType: 'image/png', data, takenAt: now() };
  }

  return {
    enabled: () => config.liveViewEnabled !== false,
    // Resolves to a screenshot, or null when the worker is down (callers answer 503). One capture serves every viewer within the TTL.
    async screen() {
      if (config.liveViewEnabled === false) return null;
      if (cached && now() - cached.at < SCREEN_TTL_MS) return cached.shot;
      if (!inflight) {
        inflight = capture()
          .then(shot => { cached = { at: now(), shot }; return shot; })
          .catch(() => { cached = null; return null; })
          .finally(() => { inflight = null; });
      }
      return inflight;
    },
    // What the agent is reading: the sandbox browser's current page (URL and visible text, capped). Never throws; idle when no page is open.
    async page() {
      if (config.liveViewEnabled === false || !remote || typeof remote.raw !== 'function') return null;
      if (pageCache && now() - pageCache.at < 1500) return pageCache.page;
      let page;
      try {
        const r = await remote.raw('/v1/browser/text');
        page = { idle: false, url: clean(r?.url, 300), text: String(r?.text ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, 4000), truncated: Boolean(r?.truncated) || String(r?.text ?? '').length > 4000, takenAt: now() };
      } catch { page = { idle: true, url: '', text: '', truncated: false, takenAt: now() }; }
      pageCache = { at: now(), page };
      return page;
    },
    // Newest first. `since` is epoch ms or an ISO time; only strictly newer events are returned.
    async activity({ since, limit = 50 } = {}) {
      const cap = Math.max(1, Math.min(200, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 50));
      const sinceMs = since === undefined || since === null || since === '' ? NaN : toMs(since);
      const raw = typeof store?.recentAudit === 'function' ? await store.recentAudit(1000) : [];
      const out = [];
      for (const e of Array.isArray(raw) ? raw : []) {
        if (!e || typeof e !== 'object') continue;
        const atMs = toMs(e.at);
        if (Number.isFinite(sinceMs) && !(atMs > sinceMs)) continue;
        const item = { at: typeof e.at === 'string' || typeof e.at === 'number' ? e.at : null, type: clean(e.type, 64) || 'event', summary: summarize(e) };
        const tool = clean(e.tool || e.name, 64); if (tool) item.tool = tool;
        const conv = clean(e.conversationId, 128); if (conv) item.conversationId = conv;
        out.push(item);
        if (out.length >= cap) break;
      }
      return out;
    },
  };
}

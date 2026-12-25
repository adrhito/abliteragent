// Voice notes -> text, via an openai-whisper-asr-webservice compatible server (ASR_URL).
// The audio is sent only to that server. Audio is never logged and error messages never contain URLs.
import net from 'node:net';

export const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
export const MAX_TEXT_CHARS = 4000;
export const ASR_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_CHARS = 1_000_000;

function isPrivateIPv4(host) {
  const p = host.split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return p[0] === 127 || p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168);
}

// Returns a URL object when ASR_URL is acceptable, else null. Only loopback / private addresses and the
// compose service name `asr` (container mode only) are allowed, so a typo cannot ship audio to the internet.
export function parseAsrUrl(value, { containerMode = false } = {}) {
  let url;
  try { url = new URL(String(value ?? '').trim()); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const kind = net.isIP(host);
  let ok = false;
  if (kind === 4) ok = isPrivateIPv4(host);
  else if (kind === 6) ok = host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host);
  else ok = host === 'localhost' || host.endsWith('.localhost') || (host === 'asr' && containerMode);
  return ok ? url : null;
}

const clean = s => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();

export function createVoice({ config = {}, fetchImpl = globalThis.fetch, timeoutMs = ASR_TIMEOUT_MS } = {}) {
  const containerMode = config.containerMode ?? process.env.CONTAINER_MODE === 'true';
  const base = parseAsrUrl(config.asrUrl, { containerMode });
  const configured = Boolean(base);

  async function transcribe({ data, mime, filename } = {}) {
    if (!base) throw new Error('Voice transcription is not configured');
    const bytes = Buffer.isBuffer(data) ? data : data instanceof Uint8Array ? Buffer.from(data) : null;
    if (!bytes || bytes.length === 0) throw new Error('No audio data');
    if (bytes.length > MAX_AUDIO_BYTES) throw new Error('Audio is too large (limit 20 MB)');
    const name = clean(filename).replace(/[^\w.\-]/g, '_').slice(0, 80) || 'voice.ogg';
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(String(mime ?? '')) ? mime : 'application/octet-stream';
    const form = new FormData();
    form.append('audio_file', new Blob([bytes], { type }), name);
    const target = new URL('/asr', base);
    target.search = 'task=transcribe&output=json&encode=true';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let res;
      try {
        res = await fetchImpl(target.href, { method: 'POST', body: form, signal: controller.signal, redirect: 'error' });
      } catch (err) {
        if (controller.signal.aborted) throw new Error('Transcription timed out');
        throw new Error('Transcription service is unreachable');
      }
      if (!res.ok) throw new Error(`Transcription service returned an error (${Number(res.status) || 'unknown'})`);
      let body;
      try {
        const raw = await res.text();
        body = JSON.parse(String(raw).slice(0, MAX_RESPONSE_CHARS));
      } catch { throw new Error('Transcription service returned an unreadable answer'); }
      const text = clean(body && typeof body.text === 'string' ? body.text : '').slice(0, MAX_TEXT_CHARS).trim();
      return { text };
    } finally { clearTimeout(timer); }
  }

  return { configured, transcribe };
}

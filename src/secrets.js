// Encrypted credential vault (agent side). The model only ever sees names and usernames.
// File format: JSON { v, kdf, salt, iv, tag, data } (base64), AES-256-GCM, key = scrypt(SECRETS_KEY, salt).
import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const VAULT_FILE = 'secrets.enc';
const AAD = Buffer.from('abliteragent-secrets-v1');
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const MIN_KEY = 32;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const hasControl = v => /[\x00-\x1f\x7f]/.test(v);

const fail = message => { throw new Error(message); };
const isPlain = v => v && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));

// ---- TOTP (RFC 6238, HMAC-SHA1 by default) ----
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Decode(input) {
  const clean = String(input).replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (!clean || /[^A-Z2-7]/.test(clean)) throw new Error('Invalid TOTP secret (expected base32)');
  let bits = 0, value = 0; const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
/** RFC 4226/6238 one-time code. `nowMs` is epoch milliseconds. */
export function totpCode(secretBase32, nowMs, { digits = 6, period = 30, algorithm = 'sha1' } = {}) {
  const key = base32Decode(secretBase32);
  return hotp(key, Math.floor(nowMs / 1000 / period), digits, algorithm);
}
export function hotp(key, counter, digits = 6, algorithm = 'sha1') {
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(algorithm, key).update(buf).digest();
  const off = mac[mac.length - 1] & 15;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

// ---- record validation ----
function cleanText(value, field, max, { required = true } = {}) {
  if (value === undefined || value === null || value === '') { if (required) fail(`Missing ${field}`); return undefined; }
  if (typeof value !== 'string' || value.length > max || hasControl(value)) fail(`Invalid ${field}`);
  return value;
}
function normalizeTotp(v) {
  if (typeof v !== 'string' || v.length > 256) fail('Invalid totpSecret');
  base32Decode(v);
  return v.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
}
function cleanUrl(value) {
  if (value === undefined || value === null || value === '') return undefined;
  let u; try { u = new URL(String(value)); } catch { fail('Invalid url'); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || String(value).length > 2048) fail('Invalid url');
  return u.href;
}
function cleanHosts(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20) fail('Invalid hosts');
  return [...new Set(value.map(h => String(h).trim().toLowerCase()).filter(Boolean))].map(h => { if (!/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(h)) fail('Invalid hosts'); return h; });
}
/** Names are normalised: trimmed, lowercased, [a-z0-9._-], at most 40 characters. */
export function validateName(name) {
  const n = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (!NAME_RE.test(n)) fail('Invalid secret name (letters, digits, . _ - ; max 40)');
  return n;
}

/** Hostnames the credentials may be typed into: the bound url's host plus extra hosts (subdomains match). */
export function allowedHosts(record) {
  const hosts = [...(record.hosts ?? [])];
  if (record.url) { try { hosts.push(new URL(record.url).hostname.toLowerCase()); } catch { /* ignore */ } }
  return [...new Set(hosts)];
}
export function hostAllowed(hostname, hosts) {
  const h = String(hostname).toLowerCase().replace(/\.$/, '');
  return hosts.some(a => h === a || h.endsWith(`.${a}`));
}

/** Replace every occurrence of the record's secret values in `text` (defence in depth for error/result strings). */
export function redactRecord(text, record) {
  let out = String(text ?? '');
  if (!record) return out;
  for (const v of [record.password, record.totpSecret, record.username]) {
    if (typeof v === 'string' && v.length >= 3) out = out.split(v).join('[REDACTED]');
  }
  return out;
}

export function createSecrets({ config = {}, dataDir, env = process.env, now = Date.now } = {}) {
  const dir = dataDir ?? config.dataDir ?? path.resolve('data');
  const file = path.join(dir, VAULT_FILE);
  const rawKey = typeof config.secretsKey === 'string' && config.secretsKey ? config.secretsKey : (env?.SECRETS_KEY ?? '');
  const keyOk = typeof rawKey === 'string' && rawKey.length >= MIN_KEY;
  let cache = null; // { records: {name: record}, salt, key }
  let problem = null; // 'nokey' | 'locked' | 'corrupt' | null

  const derive = salt => scryptSync(rawKey, salt, 32, SCRYPT);

  let stamp = '';
  const fileStamp = () => { try { const st = fs.statSync(file); return `${st.mtimeMs}:${st.size}`; } catch { return 'none'; } };
  function load() {
    const now = fileStamp();
    if (cache && now === stamp) return cache;
    cache = null; stamp = now;
    problem = null;
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (e) {
      if (e.code === 'ENOENT') { if (!keyOk) problem = 'nokey'; return (cache = { records: {}, salt: null, key: null, fresh: true }); }
      problem = 'corrupt'; return { records: {}, salt: null, key: null, broken: true };
    }
    let doc;
    try {
      doc = JSON.parse(text);
      if (doc?.v !== 1 || doc.kdf !== 'scrypt') throw new Error('format');
      for (const k of ['salt', 'iv', 'tag', 'data']) if (typeof doc[k] !== 'string') throw new Error('format');
    } catch { problem = 'corrupt'; return { records: {}, salt: null, key: null, broken: true }; }
    if (!keyOk) { problem = 'nokey'; return { records: {}, salt: null, key: null, broken: true }; }
    try {
      const salt = Buffer.from(doc.salt, 'base64'), key = derive(salt);
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(doc.iv, 'base64'));
      d.setAAD(AAD); d.setAuthTag(Buffer.from(doc.tag, 'base64'));
      const plain = Buffer.concat([d.update(Buffer.from(doc.data, 'base64')), d.final()]).toString('utf8');
      const parsed = JSON.parse(plain);
      if (!isPlain(parsed?.records)) throw new Error('shape');
      return (cache = { records: parsed.records, salt, key });
    } catch (e) {
      // GCM auth failure = wrong key or tampered file; they are indistinguishable by design.
      problem = e?.code === 'ERR_CRYPTO_INVALID_TAG' || /authenticate/i.test(e?.message ?? '') ? 'locked' : 'corrupt';
      return { records: {}, salt: null, key: null, broken: true };
    }
  }

  function save(state) {
    const salt = state.salt ?? randomBytes(16);
    const key = state.key ?? derive(salt);
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(AAD);
    const data = Buffer.concat([c.update(JSON.stringify({ records: state.records }), 'utf8'), c.final()]);
    const doc = { v: 1, kdf: 'scrypt', salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch { /* best effort on Windows */ }
      fs.renameSync(tmp, file);
    } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } throw new Error('Could not write the secrets vault'); }
    cache = { records: state.records, salt, key }; stamp = fileStamp();
  }

  function writable() {
    if (!keyOk) fail('SECRETS_KEY is not set (need at least 32 characters)');
    const state = load();
    if (state.broken) fail(problem === 'locked' ? 'Vault cannot be decrypted with the current SECRETS_KEY; refusing to overwrite it' : 'Vault file is corrupt; refusing to overwrite it');
    return state;
  }
  const readable = () => {
    const state = load();
    if (state.broken) fail(problem === 'nokey' ? 'SECRETS_KEY is not set (need at least 32 characters)' : problem === 'locked' ? 'Vault cannot be decrypted with the current SECRETS_KEY' : 'Vault file is corrupt');
    return state;
  };

  return {
    get configured() { return keyOk; },
    file,
    set(name, input) {
      name = validateName(name);
      if (!isPlain(input)) fail('Invalid secret');
      const state = writable();
      const record = {
        username: cleanText(input.username, 'username', 320),
        password: cleanText(input.password, 'password', 1024),
        ...(input.totpSecret ? { totpSecret: normalizeTotp(input.totpSecret) } : {}),
        ...(input.url ? { url: cleanUrl(input.url) } : {}),
        ...(input.hosts?.length ? { hosts: cleanHosts(input.hosts) } : {}),
        updatedAt: now(),
      };
      if (Object.keys(state.records).length >= 200 && !Object.hasOwn(state.records, name)) fail('Too many secrets');
      save({ ...state, records: { ...state.records, [name]: record } });
      return { name, username: record.username };
    },
    list() {
      const state = readable();
      return Object.entries(state.records).sort(([a], [b]) => a.localeCompare(b)).map(([name, r]) => ({ name, username: r.username, ...(r.url ? { url: r.url } : {}), hasTotp: Boolean(r.totpSecret) }));
    },
    remove(name) {
      name = validateName(name);
      const state = writable();
      if (!Object.hasOwn(state.records, name)) return false;
      const { [name]: _gone, ...rest } = state.records;
      save({ ...state, records: rest });
      return true;
    },
    /** Internal only: the full record. Never hand this to a tool result. */
    use(name) {
      name = validateName(name);
      const state = readable();
      if (!Object.hasOwn(state.records, name)) fail('Unknown secret');
      return structuredClone(state.records[name]);
    },
    /** Internal accessor for other modules; same as use() but returns null instead of throwing for unknown names. */
    get(name) { const n = validateName(name); const state = readable(); return Object.hasOwn(state.records, n) ? structuredClone(state.records[n]) : null; },
    has(name) { try { const n = validateName(name); return Object.hasOwn(readable().records, n); } catch { return false; } },
    totp(name, at = now()) {
      const record = this.use(name);
      return record.totpSecret ? totpCode(record.totpSecret, at) : null;
    },
    status() { load(); return { name: 'secrets', kind: 'local', configured: keyOk, connected: keyOk && !problem, error: problem ? ({ nokey: 'SECRETS_KEY missing', locked: 'wrong SECRETS_KEY or tampered vault', corrupt: 'vault file corrupt' })[problem] : null }; },
    connector(remote) { return createSecretsConnector({ secrets: this, remote, now }); },
  };
}

// ---- agent tools ----
const clean = (v, max) => String(v ?? '').replace(CONTROL, '').slice(0, max);
const NEEDS = new Set(['none', 'captcha', '2fa', 'wrong_password', 'unknown']);

// Best effort: ask the worker what the focused window shows and collect the hostnames it mentions (address bar, title).
// Returns [] when the worker cannot tell; the login-category approval then is the control (mode none allows it).
async function focusedHosts(remote) {
  let text = '';
  try { text = JSON.stringify(await remote.raw('/v1/desktop/ui_tree', { maxChars: 4000 })) ?? ''; } catch { return []; }
  const hosts = new Set();
  for (const m of text.matchAll(/\b(?:https?:\/\/)([a-z0-9.-]+)(?::\d+)?/gi)) hosts.add(m[1].toLowerCase());
  return [...hosts];
}

export function createSecretsConnector({ secrets, remote, askOwner, mailReady, now = Date.now } = {}) {
  const hasBrowser = () => { try { return Boolean(remote?.definitions?.().some(d => d.function?.name === 'remote_browser_open')); } catch { return false; } };
  const defs = {
    secrets_list: { type: 'function', function: { name: 'secrets_list', description: 'List the stored login names (secret names, usernames, bound site). Passwords are never shown.', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } },
    remote_type_secret: { type: 'function', function: { name: 'remote_type_secret', description: 'Type one stored value (username, password or one-time code) into the focused window of the remote desktop. The value is never shown to you.', parameters: { type: 'object', properties: { secret: { type: 'string', minLength: 1, maxLength: 40 }, field: { type: 'string', enum: ['username', 'password', 'totp'] } }, required: ['secret', 'field'], additionalProperties: false } } },
    credentials_request: { type: 'function', function: { name: 'credentials_request', description: 'Use when a login is needed but no stored secret exists. Returns instructions: ask the owner to send /addaccount <name> in chat. Never ask the owner to paste a password into the chat.', parameters: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 40 }, why: { type: 'string', minLength: 1, maxLength: 300 } }, required: ['name', 'why'], additionalProperties: false } } },
    web_mail_inbox: { type: 'function', function: { name: 'web_mail_inbox', description: 'Read the owner\'s Gmail inbox (or search it) by signing in to Gmail in the sandbox browser with the saved login. Use when email is wanted and no mail tool exists. Returns the page text: senders, subjects, snippets. If it returns needs=2fa the owner has been texted for a code; try again after.', parameters: { type: 'object', properties: { query: { type: 'string', maxLength: 200, description: 'Optional Gmail search, like from:amazon or is:unread' } }, additionalProperties: false } } },
    remote_browser_login: { type: 'function', function: { name: 'remote_browser_login', description: 'Log in to a site in the remote browser using a stored secret. You never see the password. Returns {loggedIn,title,url,needs}; needs is none|captcha|2fa|unknown. CAPTCHAs cannot be solved: tell the owner.', parameters: { type: 'object', properties: { secret: { type: 'string', minLength: 1, maxLength: 40 }, url: { type: 'string', maxLength: 2048, pattern: '^https?://' } }, required: ['secret'], additionalProperties: false } } },
  };
  function args(a, allowed) {
    if (a === undefined) a = {};
    if (!isPlain(a)) fail('Arguments must be an object');
    for (const k of Object.keys(a)) if (!allowed.includes(k)) fail(`Unknown argument: ${k}`);
    return a;
  }
  return {
    definitions() {
      const names = (remote?.definitions?.() ?? []).map(d => d.function?.name);
      return [structuredClone(defs.credentials_request), ...(secrets?.configured ? [structuredClone(defs.secrets_list), ...(names.includes('remote_browser_open') ? [structuredClone(defs.remote_browser_login), ...(secrets.has?.('gmail') && !mailReady?.() ? [structuredClone(defs.web_mail_inbox)] : [])] : []), ...(names.includes('remote_desktop_type') ? [structuredClone(defs.remote_type_secret)] : [])] : [])];
    },
    async execute(name, a = {}) {
      if (name === 'secrets_list') {
        args(a, []);
        return { secrets: secrets.list().map(s => ({ ...s, ...(s.url ? { url: clean(s.url, 300) } : {}) })), untrusted: true, source: 'secrets' };
      }
      if (name === 'credentials_request') {
        a = args(a, ['name', 'why']);
        if (typeof a.name !== 'string' || typeof a.why !== 'string') fail('Missing argument: name and why');
        let n; try { n = validateName(a.name); } catch (e) { fail(e.message); }
        return { needsOwner: true, name: n, exists: secrets?.has?.(n) === true, message: `Ask the owner to send "/addaccount ${n}" in chat so they can enter the login privately (reason: ${clean(a.why, 200)}). Do not ask them to type the password in the conversation, and do not continue the login until they confirm.`, untrusted: false, source: 'secrets' };
      }
      if (name === 'remote_type_secret') {
        a = args(a, ['secret', 'field']);
        if (typeof a.secret !== 'string' || !['username', 'password', 'totp'].includes(a.field)) fail('Invalid arguments');
        let rec; try { rec = secrets.use(a.secret); } catch (e) { fail(clean(e.message, 200)); }
        // Only into a site the secret is bound to. Approval (login category) is enforced by the gate; this is the host check.
        const hosts = allowedHosts(rec);
        if (!rec.url || !hosts.length) fail('This secret has no bound site (url); it cannot be typed into a window. Ask the owner to re-add it with a url.');
        const seen = await focusedHosts(remote);
        if (seen.length && !seen.some(h => hostAllowed(h, hosts))) fail('The focused window does not show a site this secret is bound to; refusing to type.');
        let value;
        if (a.field === 'totp') { if (!rec.totpSecret) fail('This secret has no TOTP seed'); try { value = secrets.totp(a.secret, now()); } catch { fail('Stored TOTP secret is invalid'); } }
        else value = rec[a.field];
        try { await remote.raw('/v1/desktop/type', { text: value }); }
        catch (e) { fail(redactRecord(clean(e?.message || 'Typing failed', 300), { ...rec, ...(a.field === 'totp' ? { totpSecret: value } : {}) }).split(value).join('[REDACTED]')); }
        return { typed: true, field: a.field, untrusted: true, source: 'remote_worker' };
      }
      let mailQuery = null, mailUrl = '';
      if (name === 'web_mail_inbox') {
        a = args(a, ['query']);
        if (a.query !== undefined && typeof a.query !== 'string') fail('Invalid argument: query');
        mailQuery = clean(a.query ?? '', 200);
        if (!secrets.has?.('gmail')) fail('No saved Gmail login. Ask the owner to text /connect gmail.');
        mailUrl = `https://mail.google.com/mail/u/0/h/${mailQuery ? `?s=q&q=${encodeURIComponent(mailQuery)}` : ''}`;
        // Go straight to Google's sign-in page (the mail address shows a marketing page when signed out), then on to the inbox.
        a = { secret: 'gmail', url: `https://accounts.google.com/ServiceLogin?service=mail&continue=${encodeURIComponent(mailUrl)}` };
      } else if (name !== 'remote_browser_login') fail('Unknown secrets tool');
      else a = args(a, ['secret', 'url']);
      if (typeof a.secret !== 'string') fail('Missing argument: secret');
      if (a.url !== undefined && (typeof a.url !== 'string' || a.url.length > 2048)) fail('Invalid argument: url');
      let record;
      try { record = secrets.use(a.secret); } catch (e) { fail(clean(e.message, 200)); }
      const hosts = allowedHosts(record);
      if (!hosts.length) fail('This secret has no bound site (url). Ask the owner to re-add it with a url.');
      let target;
      if (a.url) {
        let u; try { u = new URL(a.url); } catch { fail('Invalid argument: url'); }
        if (!['http:', 'https:'].includes(u.protocol) || !hostAllowed(u.hostname, hosts)) fail('That url is not a site this secret is bound to');
        target = u.href;
      } else target = record.url;
      let totp;
      if (record.totpSecret) { try { totp = secrets.totp(a.secret, now()); } catch { fail('Stored TOTP secret is invalid'); } }
      try {
        let data = await remote.raw('/v1/browser/login', { url: target, username: record.username, password: record.password, allowHosts: hosts, ...(totp ? { totp } : {}) });
        // The site wants a code we do not hold: ask the owner in chat (the reply is deleted and never reaches the model), then finish on the same page.
        let asked = 0, ownerSilent = false;
        while (data.needs === '2fa' && typeof askOwner === 'function' && asked < 2) {
          asked++;
          let reply = null;
          try { reply = await askOwner(`${asked > 1 ? 'That did not work. ' : ''}${hosts[0]} wants a verification code. Send me the code it texted or emailed you (or the one from your authenticator app). If it just asks you to tap Approve on your phone, do that and reply "done". Send /cancel to stop.`); } catch { reply = null; }
          if (reply == null) { ownerSilent = true; break; }
          const code = String(reply).replace(/[\s-]/g, '');
          data = await remote.raw('/v1/browser/login', { username: record.username, password: record.password, allowHosts: hosts, ...(/^\d{4,8}$/.test(code) ? { totp: code } : { resume: true }) });
        }
        let shownUrl = '';
        try { const u = new URL(String(data.url)); shownUrl = `${u.origin}${u.pathname}`; } catch { shownUrl = ''; }
        const scrub = (v, n) => redactRecord(clean(v, n), { ...record, totpSecret: totp });
        if (mailQuery !== null && data.loggedIn === true) {
          try { const here = new URL(String((await remote.raw('/v1/browser/text', {}))?.url ?? '')); if (here.hostname !== 'mail.google.com') await remote.raw('/v1/browser/open', { url: mailUrl }); } catch { await remote.raw('/v1/browser/open', { url: mailUrl }).catch(() => {}); }
          const page = await remote.raw('/v1/browser/text', {});
          return { inbox: scrub(String(page?.text ?? ''), 6000), untrusted: true, source: 'gmail_web' };
        }
        return { loggedIn: data.loggedIn === true, title: scrub(data.title, 200), url: scrub(shownUrl, 300), needs: NEEDS.has(data.needs) ? data.needs : 'unknown', ...(ownerSilent ? { note: 'The owner did not send a code in time. Tell them to ask again when they have it.' } : {}), untrusted: true, source: 'remote_worker' };
      } catch (e) {
        fail(redactRecord(clean(e?.message || 'Login failed', 300), { ...record, totpSecret: totp }));
      }
    },
    status() { return { name: 'secrets', kind: 'local', configured: Boolean(secrets?.configured), connected: Boolean(secrets?.configured) && secrets.status().connected, tools: ['secrets_list', 'remote_browser_login', 'web_mail_inbox', 'remote_type_secret', 'credentials_request'] }; },
  };
}

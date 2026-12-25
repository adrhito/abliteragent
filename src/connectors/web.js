import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113));
  }
  if (family === 6) {
    const value = parseIPv6(address);
    if (value === null) return false;
    if (!inPrefix(value, GLOBAL_UNICAST)) return false; // only 2000::/3 is allocated for global unicast
    if (IPV6_REACHABLE_EXCEPTIONS.some(prefix => inPrefix(value, prefix))) return true;
    return !IPV6_SPECIAL.some(prefix => inPrefix(value, prefix));
  }
  return false;
}

function parseIPv6(input) {
  let text = String(input).split('%')[0];
  if (text.includes('.')) {
    const cut = text.lastIndexOf(':');
    const octets = text.slice(cut + 1).split('.').map(Number);
    if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    text = `${text.slice(0, cut + 1)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

function prefix(cidr) {
  const [address, bits] = cidr.split('/');
  return { value: parseIPv6(address), bits: BigInt(bits) };
}

function inPrefix(value, { value: base, bits }) {
  const shift = 128n - bits;
  return (value >> shift) === (base >> shift);
}

const GLOBAL_UNICAST = prefix('2000::/3');
// IANA IPv6 Special-Purpose Address Registry: entries that are not globally reachable.
const IPV6_SPECIAL = [
  '::/128', '::1/128', '::ffff:0:0/96', '64:ff9b::/96', '64:ff9b:1::/48', '100::/64', '100:0:0:1::/64',
  '2001::/23', '2001:db8::/32', '2001:10::/28', '2001:20::/28', '2001:30::/28', '2002::/16', '3fff::/20',
  '5f00::/16', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8',
].map(prefix);
// Globally reachable carve-outs inside 2001::/23.
const IPV6_REACHABLE_EXCEPTIONS = ['2001:1::1/128', '2001:1::2/128', '2001:1::3/128', '2001:3::/32', '2001:4:112::/48'].map(prefix);

function raceSignal(promise, signal) {
  signal.throwIfAborted();
  let onAbort;
  const aborted = new Promise((_, reject) => { onAbort = () => reject(signal.reason); signal.addEventListener('abort', onAbort, { once: true }); });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

async function resolvePublic(url, resolver, signal) {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      (url.port && !['80', '443'].includes(url.port))) throw new Error('Only public HTTP(S) URLs on standard ports are supported');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const records = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await raceSignal(Promise.resolve().then(() => resolver(hostname, { all: true, verbatim: true })), signal);
  if (!records.length || records.some(record => !isPublicAddress(record.address))) throw new Error('Private or reserved network destination blocked');
  return records[0];
}

function requestPinned(url, address, signal, maxBytes) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(url, {
      agent: false, family: address.family, signal, maxHeaderSize: 16384,
      lookup: (_hostname, options, callback) => options.all ? callback(null, [address]) : callback(null, address.address, address.family),
      headers: { 'User-Agent': 'Abliteragent/0.1', Accept: 'text/html,text/plain,application/json', 'Accept-Encoding': 'identity' },
    }, res => {
      const chunks = []; let size = 0;
      res.on('data', chunk => {
        // A large page is cut off at the limit: what matters is nearly always near the top.
        chunks.push(chunk.subarray(0, maxBytes - size));
        size += chunk.length;
        if (size >= maxBytes) { resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }); res.destroy(); }
      });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject); req.end();
  });
}

const TEXT_TYPES = new Set(['text/html', 'text/plain', 'application/json', 'application/xml', 'application/xhtml+xml', 'text/xml']);
const CHARSETS = new Map([['utf-8', 'utf-8'], ['utf8', 'utf-8'], ['us-ascii', 'windows-1252'], ['ascii', 'windows-1252'],
  ['iso-8859-1', 'windows-1252'], ['latin1', 'windows-1252'], ['windows-1252', 'windows-1252'], ['cp1252', 'windows-1252']]);

function decodeBody(body, contentType) {
  if (typeof body === 'string') return body;
  const match = /;\s*charset\s*=\s*(?:"([^"]*)"|([^\s;]*))/i.exec(contentType);
  const label = match ? (match[1] ?? match[2]).trim().toLowerCase() : 'utf-8';
  const encoding = CHARSETS.get(label);
  if (!encoding) throw new Error('Unsupported web charset');
  // A page cut at the size limit may end mid-character; that is dropped rather than failing the page.
  try { return new TextDecoder(encoding, { fatal: encoding === 'utf-8' }).decode(body, { stream: body.length >= 1048576 }); }
  catch { throw new Error('Invalid web response encoding'); }
}

const lowerAscii = text => text.replace(/[A-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + 32));
const SKIPPED_ELEMENTS = new Set(['script', 'style', 'noscript', 'template']);
const isNameStart = c => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
const isSpace = c => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

// Attributes of the tag whose name ends at `from` and whose closing '>' is at `to`. One linear scan, names lower-cased.
function parseAttrs(html, from, to) {
  const attrs = new Map();
  let i = from;
  while (i < to) {
    while (i < to && (isSpace(html[i]) || html[i] === '/')) i++;
    if (i >= to) break;
    if (html[i] === '=') { i++; continue; }
    const start = i;
    while (i < to && !isSpace(html[i]) && html[i] !== '=' && html[i] !== '/') i++;
    if (i === start) i++;
    const name = lowerAscii(html.slice(start, i));
    while (i < to && isSpace(html[i])) i++;
    let value = '';
    if (html[i] === '=') {
      i++;
      while (i < to && isSpace(html[i])) i++;
      if (html[i] === '"' || html[i] === "'") {
        const close = html.indexOf(html[i], i + 1);
        const stop = close === -1 || close > to ? to : close;
        value = html.slice(i + 1, stop); i = stop + 1;
      } else { const vs = i; while (i < to && !isSpace(html[i])) i++; value = html.slice(vs, i); }
    }
    if (name && !attrs.has(name)) attrs.set(name, value);
  }
  return attrs;
}

const HIDDEN_STYLES = [
  /display\s*:\s*none/, /visibility\s*:\s*(?:hidden|collapse)/,
  /font-size\s*:\s*(?:0+(?:\.0*)?|\.0+)\s*(?:px|pt|em|rem|ex|ch|vw|vh|%)?\s*(?:;|!|$)/,
  /opacity\s*:\s*(?:0+(?:\.0*)?|\.0+)\s*(?:;|!|$)/,
  /(?:^|[;\s])(?:left|top|right|bottom|text-indent|margin-left|margin-top)\s*:\s*-\s*(?:\d{4,}|\d{3,}\s*(?:em|rem|vw|vh|%))/,
  /clip\s*:\s*rect\(\s*0/, /clip-path\s*:\s*inset\(\s*(?:50|100)%/,
];
function isHiddenByStyle(style) {
  const css = lowerAscii(style.slice(0, 4096).replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]+);/g, entity)).replace(/\/\*[^]*?\*\//g, '').replace(/\\/g, '');
  if (HIDDEN_STYLES.some(re => re.test(css))) return true;
  return /(?:^|[;\s])(?:width|height|max-height|max-width)\s*:\s*0(?:px)?\s*(?:;|!|$)/.test(css) && /overflow\s*:\s*hidden/.test(css);
}
function isHiddenElement(attrs) {
  if (attrs.has('hidden')) return true;
  if (lowerAscii((attrs.get('aria-hidden') ?? '').trim()) === 'true') return true;
  return attrs.has('style') && isHiddenByStyle(attrs.get('style'));
}

// Zero-width, bidi-control, variation-selector, tag and C0/C1 control characters carry no visible text.
const INVISIBLE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB\u0000-\u0008\u000E-\u001F\u007F-\u009F]|[\u{E0000}-\u{E01EF}]/gu;

// Index just past the '>' that ends a tag starting at `from`, honouring quoted attribute values; -1 if unterminated.
function tagEnd(html, from) {
  let quote = '';
  for (let i = from; i < html.length; i++) {
    const c = html[i];
    if (quote) { if (c === quote) quote = ''; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === '>') return i + 1;
  }
  return -1;
}

function entity(match, body) {
  if (body[0] === '#') {
    const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' ';
  }
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[body] ?? match;
}

export function htmlToText(html) {
  const lower = lowerAscii(html);
  const out = [];
  let i = 0, textStart = 0;
  let hiddenName = '', hiddenDepth = 0, textHidden = false; // inside an element hidden from view: its text is dropped
  const flush = end => { if (!textHidden && end > textStart) out.push(html.slice(textStart, end)); };
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    const next = html[lt + 1] ?? '';
    let end = -1;
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      end = close === -1 ? html.length : close + 3;
    } else if (html.startsWith('<![CDATA[', lt)) {
      const close = html.indexOf(']]>', lt + 9);
      end = close === -1 ? html.length : close + 3;
    } else if (next === '!' || next === '?') {
      end = tagEnd(html, lt + 2);
      if (end === -1) end = html.length;
    } else if (next === '/' && isNameStart(html[lt + 2] ?? '')) {
      end = tagEnd(html, lt + 2);
      if (end === -1) end = html.length;
      if (hiddenName) {
        let n = lt + 2;
        while (n < html.length && !isSpace(html[n]) && html[n] !== '>' && html[n] !== '/') n++;
        if (lower.slice(lt + 2, n) === hiddenName && --hiddenDepth === 0) hiddenName = '';
      }
    } else if (isNameStart(next)) {
      let n = lt + 1;
      while (n < html.length && !isSpace(html[n]) && html[n] !== '>' && html[n] !== '/') n++;
      const name = lower.slice(lt + 1, n);
      end = tagEnd(html, n);
      if (end === -1) end = html.length;
      else if (!SKIPPED_ELEMENTS.has(name) && !VOID_ELEMENTS.has(name)) {
        if (hiddenName) { if (name === hiddenName) hiddenDepth++; }
        else if (isHiddenElement(parseAttrs(html, n, end - 1))) { hiddenName = name; hiddenDepth = 1; }
      }
      if (end !== html.length && SKIPPED_ELEMENTS.has(name) && html[end - 2] !== '/') {
        let search = end, closeAt = -1;
        while ((search = lower.indexOf(`</${name}`, search)) !== -1) {
          const after = lower[search + 2 + name.length] ?? '>';
          if (isSpace(after) || after === '>' || after === '/') { closeAt = search; break; }
          search += 2;
        }
        if (closeAt === -1) end = html.length;
        else { const close = tagEnd(html, closeAt + 2); end = close === -1 ? html.length : close; }
      }
    } else { i = lt + 1; continue; }
    flush(lt); out.push(' ');
    i = textStart = end; textHidden = hiddenName !== '';
  }
  flush(html.length);
  return out.join('').replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]+);/g, entity).replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
}

// ---- Redaction: keep secrets out of the returned url and content ----
const SENSITIVE_KEYS = new Set(['token', 'key', 'secret', 'password', 'passwd', 'pwd', 'pass', 'auth', 'authorization', 'signature', 'sig',
  'code', 'session', 'sessionid', 'sid', 'credential', 'credentials', 'apikey', 'jwt', 'bearer', 'cookie']);
const sensitiveKey = key => lowerAscii(key).split(/[^a-z0-9]+/).some(part => SENSITIVE_KEYS.has(part) || /(?:token|secret|password|apikey|sessionid)$/.test(part));
const safeDecode = text => { try { return decodeURIComponent(text.replace(/\+/g, ' ')); } catch { return text; } };
const maskPairs = text => text.split('&').map(pair => {
  const eq = pair.indexOf('=');
  return eq > 0 && sensitiveKey(safeDecode(pair.slice(0, eq))) ? `${pair.slice(0, eq)}=[REDACTED]` : pair;
}).join('&');

export function redactUrl(url) {
  const hash = url.hash.slice(1);
  return `${url.protocol}//${url.host}${url.pathname}${url.search.length > 1 ? `?${maskPairs(url.search.slice(1))}` : ''}${hash ? `#${hash.includes('=') ? maskPairs(hash) : hash}` : ''}`;
}

// Quantifiers are bounded so a hostile page cannot make these scans super-linear.
const SECRET_PATTERNS = [
  /\beyJ[A-Za-z0-9_-]{4,512}\.[A-Za-z0-9_-]{4,512}\.[A-Za-z0-9_-]{4,512}/g,
  /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,512}/gi,
  /\bsk-[A-Za-z0-9_-]{10,512}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,255}/g, /\bgithub_pat_[A-Za-z0-9_]{20,255}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,255}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, /\bAIza[0-9A-Za-z_-]{35}/g,
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g,
];
function entropy(text) {
  const counts = new Map();
  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / text.length) * Math.log2(n / text.length);
  return bits;
}
const maskGeneric = token => /[a-z]/.test(token) && /[A-Z]/.test(token) && /[0-9]/.test(token) && entropy(token) >= 4.2 ? '[REDACTED]' : token;

export function redactText(text) {
  let out = String(text);
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[REDACTED]');
  return out.replace(/[A-Za-z0-9_+\/=-]{40,512}/g, maskGeneric);
}

// The result links of a search page, which the plain text loses. DuckDuckGo wraps each in a redirect.
export function searchResults(html, limit = 8) {
  const out = [];
  for (const [, attrs, inner] of String(html).matchAll(/<a\s([^<>]{0,2000})>([\s\S]{0,500}?)<\/a>/g)) {
    if (!/class=['"]result-link['"]/.test(attrs)) continue;
    const href = /href=['"]([^'"]{1,2000})['"]/.exec(attrs)?.[1]?.replace(/&amp;/g, '&');
    if (!href) continue;
    let url;
    try { url = new URL(href, 'https://duckduckgo.com'); if (url.pathname === '/l/') url = new URL(url.searchParams.get('uddg')); } catch { continue; }
    // Ads stay on duckduckgo.com.
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || /(^|\.)duckduckgo\.com$/.test(url.hostname)) continue;
    out.push({ title: htmlToText(inner).replace(/\s+/g, ' ').trim().slice(0, 140), url: url.href });
    if (out.length >= limit) break;
  }
  return out;
}

export async function fetchPublicText(input, { resolver = lookup, request = requestPinned, maxBytes = 1048576, maxChars = 16000, timeoutMs = 15000, redact } = {}) {
  const scrub = text => { const clean = redactText(text); return typeof redact === 'function' ? String(redact(clean)) : clean; };
  let url = new URL(input);
  const signal = AbortSignal.timeout(timeoutMs);
  for (let redirects = 0; redirects <= 4; redirects++) {
    const address = await resolvePublic(url, resolver, signal);
    const response = await raceSignal(Promise.resolve().then(() => request(url, address, signal, maxBytes)), signal);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.headers.location || redirects === 4) throw new Error('Web redirect limit exceeded');
      url = new URL(response.headers.location, url); continue;
    }
    if (response.status < 200 || response.status >= 300) throw new Error(`Web request failed (${response.status})`);
    const contentType = String(response.headers['content-type'] || '');
    if (!TEXT_TYPES.has(contentType.split(';')[0].trim().toLowerCase())) throw new Error('Unsupported web content type');
    const encoding = String(response.headers['content-encoding'] || '').trim().toLowerCase();
    if (encoding && encoding !== 'identity') throw new Error('Unsupported web content encoding');
    // Redact, then neutralise anything that still looks like markup, then cap, so a cut never leaves half a secret or a live tag.
    const body = decodeBody(response.body, contentType);
    const text = scrub(htmlToText(body)).replace(/<(?=[A-Za-z\/!?])/g, '&lt;').replace(/\s+/g, ' ').trim();
    let content = text.slice(0, maxChars);
    if (/[\ud800-\udbff]$/.test(content)) content = content.slice(0, -1);
    const results = url.hostname === 'lite.duckduckgo.com' ? searchResults(body).map(r => ({ title: scrub(r.title), url: scrub(redactUrl(new URL(r.url))) })) : [];
    return { url: scrub(redactUrl(url)), source: url.hostname, content, truncated: text.length > maxChars, untrusted: true, ...(results.length ? { results } : {}) };
  }
}

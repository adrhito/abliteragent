// Sentinel: a small opt-in egress proxy (HTTP + CONNECT) for the sandbox worker. No dependencies.
// It sees only host:port. HTTPS content is never inspected. Private/loopback/link-local/metadata targets are
// ALWAYS refused (after DNS resolution, and the connection goes to the resolved IP, so DNS rebinding cannot
// swap the address between check and connect) unless the host is listed in SENTINEL_ALLOW_PRIVATE.
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MODES = new Set(['log', 'allowlist', 'blocklist']);
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

export const parseList = v => String(v ?? '').split(/[\s,]+/).map(s => s.trim().toLowerCase()).filter(Boolean);

export function normalizeHost(host) {
  // eslint-disable-next-line no-control-regex
  let h = String(host ?? '').replace(/[\u0000-\u001f\u007f\s]/g, '').toLowerCase();
  h = h.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  return h.slice(0, 255);
}

/** "example.com" = exact; ".example.com" or "*.example.com" = example.com and every subdomain. */
export function hostMatches(host, entries) {
  const h = normalizeHost(host);
  for (const raw of entries) {
    let e = raw.toLowerCase();
    if (e.startsWith('*.')) e = e.slice(1);
    if (e.startsWith('.')) { const apex = e.slice(1); if (h === apex || h.endsWith(e)) return true; }
    else if (h === normalizeHost(e)) return true;
  }
  return false;
}

function ipv4ToInt(ip) {
  if (net.isIP(ip) !== 4) return null;
  const p = ip.split('.').map(Number);
  return p.length === 4 && p.every(n => Number.isInteger(n) && n >= 0 && n <= 255) ? ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0 : null;
}
const V4_RANGES = [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]].map(([a, bits]) => [ipv4ToInt(a), bits]);
function privateV4(n) { return n === null || V4_RANGES.some(([base, bits]) => ((n ^ base) >>> (32 - bits)) === 0); }

/** Parses any valid IPv6 spelling (compression, leading zeros, dotted-quad tail, %zone) into a 128-bit BigInt; null if invalid. */
function parseIPv6(input) {
  let s = String(input).trim().toLowerCase().replace(/^\[|\]$/g, '');
  const z = s.indexOf('%'); if (z >= 0) s = s.slice(0, z);
  if (net.isIP(s) !== 6) return null;
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const v4 = ipv4ToInt(dotted[2]); if (v4 === null) return null;
    s = `${dotted[1]}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = s.split('::'); if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (groups.length !== 8 || !groups.every(g => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n);
}
const inV6 = (n, base, bits) => (n >> BigInt(128 - bits)) === (base >> BigInt(128 - bits));
const low32 = n => Number(n & 0xffffffffn);

/**
 * True when the address must not be reached: loopback, RFC1918, link-local (incl. 169.254.169.254), CGNAT, unspecified,
 * multicast, ULA fc00::/7, fe80::/10 and the IPv6 spellings that embed an IPv4 address (mapped, IPv4-compatible,
 * NAT64 64:ff9b::/96, 6to4 2002::/16, Teredo 2001::/32). Addresses are parsed numerically; anything unparseable is refused.
 */
export function isPrivateIp(ip) {
  const s = String(ip ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const kind = net.isIP(s.split('%')[0]);
  if (kind === 4) return s.includes('%') ? true : privateV4(ipv4ToInt(s));
  if (kind !== 6) return true; // unparseable: refuse
  const n = parseIPv6(s);
  if (n === null) return true;
  if (inV6(n, 0n, 96)) return true;                                        // ::/96 unspecified, loopback, IPv4-compatible
  if (inV6(n, 0xffffn << 32n, 96)) return privateV4(low32(n));             // ::ffff:0:0/96 IPv4-mapped
  if (inV6(n, 0xffffn << 48n, 96)) return privateV4(low32(n));      // ::ffff:0:0:0/96 SIIT
  if (inV6(n, 0x0064ff9bn << 96n, 96)) return privateV4(low32(n));         // 64:ff9b::/96 NAT64
  if (inV6(n, 0x0064ff9b0001n << 80n, 48)) return true;                    // 64:ff9b:1::/48 local-use NAT64
  if (inV6(n, 0x2002n << 112n, 16)) return privateV4(Number((n >> 80n) & 0xffffffffn)); // 6to4
  if (inV6(n, 0x20010000n << 96n, 32)) return true;                        // Teredo (embeds server + obfuscated client)
  if (inV6(n, 0x20010db8n << 96n, 32)) return true;                        // documentation
  if (inV6(n, 0x0100n << 112n, 64)) return true;                           // discard-only
  return inV6(n, 0xfc00n << 112n, 7) || inV6(n, 0xfe80n << 112n, 10) || inV6(n, 0xfec0n << 112n, 10) || inV6(n, 0xffn << 120n, 8);
}

function parseTarget(target) {
  const m = /^(\[[0-9a-fA-F:.]+\]|[^:\s/?#@\\]+):(\d{1,5})$/.exec(String(target ?? ''));
  if (!m) return null;
  const port = Number(m[2]);
  const host = normalizeHost(m[1]);
  return host && port >= 1 && port <= 65535 ? { host, port } : null;
}

/** SENTINEL_ALLOW_PORTS: list of ports (or '*'); extends the 80/443 default that `log` mode enforces. */
export function normalizePorts(v) {
  const list = Array.isArray(v) ? v.map(x => String(x).trim()) : parseList(v);
  return list.filter(x => x === '*' || (/^\d{1,5}$/.test(x) && Number(x) >= 1 && Number(x) <= 65535)).map(x => (x === '*' ? x : Number(x)));
}

export function createSentinel(options = {}) {
  const mode = MODES.has(options.mode) ? options.mode : 'log';
  const allow = options.allow ?? [];
  const block = options.block ?? [];
  const allowPrivate = options.allowPrivate ?? [];
  const allowPorts = normalizePorts(options.allowPorts);
  const lookup = options.lookup ?? ((host, cb) => dns.lookup(host, { all: true, verbatim: true }, cb));
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;
  const limits = {
    maxConnections: options.maxConnections ?? 256, maxTunnels: options.maxTunnels ?? 64,
    connectTimeoutMs: options.connectTimeoutMs ?? 15_000, idleTimeoutMs: options.idleTimeoutMs ?? 120_000,
    tunnelMaxMs: options.tunnelMaxMs ?? 30 * 60_000, headerBytes: options.headerBytes ?? 16 * 1024,
    maxHeaders: options.maxHeaders ?? 100, requestTimeoutMs: options.requestTimeoutMs ?? 10 * 60_000,
  };
  const startedAt = now();
  const counters = { allowed: 0, blocked: 0, tunnels: 0, httpRequests: 0 };
  let activeTunnels = 0;
  const recent = [];

  const lookupAsync = host => new Promise((resolveFn, reject) => lookup(host, (err, res) => (err ? reject(err) : resolveFn(Array.isArray(res) ? res : [{ address: res, family: net.isIP(res) }]))));
  const privateAllowed = host => allowPrivate.includes('*') || hostMatches(host, allowPrivate);

  function record(method, host, port, decision, reason) {
    if (decision === 'allow') counters.allowed++; else counters.blocked++;
    const entry = { ts: new Date(now()).toISOString(), method, host: normalizeHost(host), port, decision, reason, mode };
    recent.push({ ts: entry.ts, host: entry.host, port, decision, reason });
    if (recent.length > 50) recent.shift();
    try { log(entry); } catch { /* logging must never break proxying */ }
  }

  /** -> { allow, reason, ip? }. Never touches the network for policy-denied hosts. */
  async function decide(host, port) {
    const h = normalizeHost(host);
    if (!h) return { allow: false, reason: 'bad-host' };
    if (mode === 'allowlist' && !hostMatches(h, allow)) return { allow: false, reason: 'not-in-allowlist' };
    if (mode === 'blocklist' && hostMatches(h, block)) return { allow: false, reason: 'blocklisted' };
    if (mode === 'log' && ![80, 443].includes(port) && !allowPorts.includes('*') && !allowPorts.includes(port)) return { allow: false, reason: 'port-not-allowed' };
    const literal = net.isIP(h) !== 0;
    let addresses;
    if (literal) addresses = [{ address: h, family: net.isIP(h) }];
    else {
      try { addresses = await lookupAsync(h); } catch { return { allow: false, reason: 'dns-failed' }; }
      if (!addresses.length) return { allow: false, reason: 'dns-failed' };
    }
    // EVERY answer is checked (not just the one we connect to); a single private/unparseable record refuses the host.
    const privates = addresses.some(a => isPrivateIp(a.address));
    if (privates && !privateAllowed(h)) return { allow: false, reason: 'private-address' };
    return { allow: true, reason: privates ? 'private-allowed' : mode === 'log' ? 'logged' : 'policy', ip: addresses[0].address, port };
  }

  const server = http.createServer({ maxHeaderSize: limits.headerBytes, requestTimeout: limits.requestTimeoutMs, headersTimeout: 15_000, keepAliveTimeout: 5_000 });
  server.maxHeadersCount = limits.maxHeaders;
  server.maxConnections = limits.maxConnections;
  server.on('clientError', (_err, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* gone */ } });

  const deny = (res, status, text) => { if (!res.headersSent) res.writeHead(status, { 'content-type': 'text/plain', connection: 'close' }); res.end(`${text}\n`); };

  server.on('request', async (req, res) => {
    counters.httpRequests++;
    let url;
    try { url = new URL(req.url); } catch { return deny(res, 400, 'Absolute URL required (this is a proxy)'); }
    if (url.protocol !== 'http:') return deny(res, 400, 'Only http: URLs are proxied; use CONNECT for https');
    const port = Number(url.port || 80);
    const d = await decide(url.hostname, port);
    record(req.method, url.hostname, port, d.allow ? 'allow' : 'block', d.reason);
    if (!d.allow) return deny(res, 403, `Blocked by sentinel (${d.reason})`);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
    headers.host = url.host;
    const upstream = http.request({ host: d.ip, port, method: req.method, path: `${url.pathname}${url.search}`, headers, agent: false, timeout: limits.idleTimeoutMs }, up => {
      const out = {};
      for (const [k, v] of Object.entries(up.headers)) if (!HOP.has(k)) out[k] = v;
      res.writeHead(up.statusCode, out);
      up.pipe(res);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', () => deny(res, 502, 'Upstream error'));
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });

  server.on('connect', async (req, clientSocket, head) => {
    clientSocket.on('error', () => {});
    const target = parseTarget(req.url);
    const bye = (status, text) => { try { clientSocket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* gone */ } void text; };
    if (!target) { record('CONNECT', String(req.url).split(':')[0], 0, 'block', 'bad-target'); return bye('400 Bad Request'); }
    if (activeTunnels >= limits.maxTunnels) { record('CONNECT', target.host, target.port, 'block', 'tunnel-cap'); return bye('503 Service Unavailable'); }
    activeTunnels++;
    let released = false;
    const release = () => { if (!released) { released = true; activeTunnels--; } };
    clientSocket.once('close', release);
    const d = await decide(target.host, target.port);
    record('CONNECT', target.host, target.port, d.allow ? 'allow' : 'block', d.reason);
    if (!d.allow) { release(); return bye('403 Forbidden'); }
    counters.tunnels++;
    const upstream = net.connect({ host: d.ip, port: target.port });
    const cleanup = () => { upstream.destroy(); clientSocket.destroy(); };
    upstream.setTimeout(limits.connectTimeoutMs, () => upstream.destroy());
    upstream.on('error', () => { if (!clientSocket.destroyed) bye('502 Bad Gateway'); cleanup(); });
    upstream.once('connect', () => {
      upstream.setTimeout(0);
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.setTimeout(limits.idleTimeoutMs, cleanup);
      clientSocket.setTimeout(limits.idleTimeoutMs, cleanup);
      const cap = setTimeout(cleanup, limits.tunnelMaxMs); cap.unref?.();
      upstream.once('close', () => { clearTimeout(cap); clientSocket.destroy(); });
      clientSocket.once('close', () => { clearTimeout(cap); upstream.destroy(); });
      clientSocket.pipe(upstream); upstream.pipe(clientSocket);
    });
  });

  const status = () => ({ name: 'sentinel', mode, uptimeSec: Math.round((now() - startedAt) / 1000), activeTunnels, counters: { ...counters }, allowCount: allow.length, blockCount: block.length, allowPrivateCount: allowPrivate.length, recent: recent.slice(-20) });
  const statusServer = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/status' || req.url === '/healthz' || req.url === '/')) {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(status()));
    } else { res.writeHead(404); res.end(); }
  });

  const listen = (srv, port, host) => new Promise((resolveFn, reject) => { srv.once('error', reject); srv.listen(port, host, () => { srv.off('error', reject); resolveFn(srv.address()); }); });
  return {
    decide, status, server, statusServer,
    async start({ port = 3128, host = '0.0.0.0', statusPort = 3129, statusHost = '127.0.0.1' } = {}) {
      const proxy = await listen(server, port, host);
      const stat = statusPort === false ? null : await listen(statusServer, statusPort, statusHost);
      return { proxyPort: proxy.port, statusPort: stat?.port ?? null };
    },
    async stop() {
      for (const s of [server, statusServer]) { try { s.closeAllConnections?.(); } catch { /* ignore */ } await new Promise(r => (s.listening ? s.close(() => r()) : r())); }
    },
  };
}

export function optionsFromEnv(env = process.env) {
  const mode = String(env.SENTINEL_MODE || 'log').toLowerCase();
  const logFile = env.SENTINEL_LOG_FILE;
  return {
    mode: MODES.has(mode) ? mode : 'log', rawMode: mode,
    allow: parseList(env.SENTINEL_ALLOW), block: parseList(env.SENTINEL_BLOCK), allowPrivate: parseList(env.SENTINEL_ALLOW_PRIVATE), allowPorts: normalizePorts(env.SENTINEL_ALLOW_PORTS),
    log: entry => {
      const line = `${JSON.stringify(entry)}\n`;
      process.stdout.write(line);
      if (logFile) { try { appendFileSync(logFile, line, { mode: 0o600 }); } catch { /* ignore */ } }
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = optionsFromEnv();
  if (opts.rawMode !== opts.mode) process.stderr.write(`sentinel: unknown SENTINEL_MODE, using ${opts.mode}\n`);
  const sentinel = createSentinel(opts);
  const ports = await sentinel.start({ port: Number(process.env.SENTINEL_PORT) || 3128, statusPort: Number(process.env.SENTINEL_STATUS_PORT) || 3129 });
  process.stdout.write(`${JSON.stringify({ event: 'listening', mode: opts.mode, ...ports })}\n`);
  const quit = () => sentinel.stop().finally(() => process.exit(0));
  process.on('SIGTERM', quit); process.on('SIGINT', quit);
}

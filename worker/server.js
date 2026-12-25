import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createLog, createRedactor } from './log.js';

export const VERSION = '1.0.0';
export const BODY_LIMIT = 2 * 1024 * 1024; // room for a 1 MiB fs write after JSON escaping
const CAPABILITIES = ['shell', 'fs', 'browser', 'desktop'];
const WILDCARD = new Set(['0.0.0.0', '::', '[::]', '0:0:0:0:0:0:0:0', '::0', '']);
// Any spelling that resolves to "all interfaces": 0, 0.0, 0x0, ::ffff:0.0.0.0, 0000::, ::0.0.0.0 ...
function isWildcardBind(value) {
  const v = String(value).trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (WILDCARD.has(v)) return true;
  if (/^(0x[0-9a-f]+|0[0-7]*|\d+)(\.(0x[0-9a-f]+|0[0-7]*|\d+)){0,3}$/.test(v)) {
    const parts = v.split('.').map(p => Number(p));
    return parts.length > 0 && parts.every(n => n === 0);
  }
  if (v.includes(':')) {
    const tail = v.replace(/^(?:0{0,4}:){0,7}(?:ffff:)?/, '');
    return /^(0{0,4}:?)*$/.test(v) || /^[0:]*(ffff:)?0+(\.0+){3}$/.test(v) || (tail !== v && /^(0+(\.0+){0,3})?$/.test(tail));
  }
  return false;
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

export function loadConfig(env = process.env) {
  const home = os.homedir();
  const disabled = new Set(String(env.WORKER_DISABLE || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
  return {
    token: env.WORKER_TOKEN || '',
    bind: env.WORKER_BIND ?? '127.0.0.1',
    port: env.WORKER_PORT === undefined || env.WORKER_PORT === '' ? 8787 : Number(env.WORKER_PORT),
    root: path.resolve(env.WORKER_ROOT || path.join(home, 'worker-files')),
    logDir: path.resolve(env.WORKER_LOG_DIR || path.join(home, 'worker-logs')),
    browserProfile: env.WORKER_BROWSER_PROFILE || path.join(home, 'worker-browser-profile'),
    browserPath: env.WORKER_BROWSER_PATH || '',
    allowAnyInterface: String(env.WORKER_ALLOW_ANY_INTERFACE).toLowerCase() === 'true',
    disabled
  };
}

export function validateConfig(config) {
  if (typeof config.token !== 'string' || config.token.length < 32) throw new Error('WORKER_TOKEN must be set to at least 32 characters');
  if (isWildcardBind(config.bind) && !config.allowAnyInterface) {
    throw new Error('Refusing to bind to all interfaces; set WORKER_BIND to the overlay IP or WORKER_ALLOW_ANY_INTERFACE=true');
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw new Error('WORKER_PORT is invalid');
}

function createAuthLimiter({ max = 5, windowMs = 60000, now = Date.now } = {}) {
  let failures = [], lockedUntil = 0;
  return {
    locked() { return now() < lockedUntil; },
    retryAfterSec() { return Math.max(1, Math.ceil((lockedUntil - now()) / 1000)); },
    fail() { const t = now(); failures = failures.filter(x => t - x < windowMs); failures.push(t); if (failures.length >= max) { lockedUntil = t + windowMs; failures = []; } },
    ok() { failures = []; }
  };
}

function authorized(req, token) {
  const supplied = req.headers.authorization;
  if (typeof supplied !== 'string') return false;
  const expected = Buffer.from(`Bearer ${token}`), candidate = Buffer.from(supplied);
  return expected.length === candidate.length && timingSafeEqual(expected, candidate);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let length = 0, failed = false; const chunks = [];
    req.on('data', chunk => {
      length += chunk.length;
      if (length > limit) { if (!failed) { failed = true; chunks.length = 0; reject(httpError(413, 'Request too large')); } }
      else if (!failed) chunks.push(chunk);
    });
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', () => reject(httpError(400, 'Request interrupted')));
  });
}

async function loadOptional(name, dynamicImport) {
  try {
    const mod = await dynamicImport(name);
    if (typeof mod?.createModule !== 'function') return { error: 'no createModule export' };
    return { factory: mod.createModule };
  } catch (error) { return { error: error?.code === 'ERR_MODULE_NOT_FOUND' ? 'not installed' : String(error?.message || error).slice(0, 200) }; }
}

export async function createWorker({ env = process.env, config = loadConfig(env), importer = (n) => import(`./${n}.js`), now = Date.now } = {}) {
  validateConfig(config);
  const redact = createRedactor([config.token]);
  const log = createLog({ dir: config.logDir, redact });
  const limiter = createAuthLimiter({ now });
  const modules = new Map(), problems = {};
  const started = Date.now();

  for (const name of CAPABILITIES) {
    if (config.disabled.has(name)) continue;
    const { factory, error } = await loadOptional(name, importer);
    if (!factory) { problems[name] = error; continue; }
    try {
      const mod = await factory({ config: { ...config, WORKER_ROOT: config.root, WORKER_BROWSER_PROFILE: config.browserProfile, WORKER_BROWSER_PATH: config.browserPath }, log });
      if (mod && mod.routes) modules.set(name, mod); else problems[name] = 'invalid module';
    } catch (err) { problems[name] = String(err?.message || err).slice(0, 200); }
  }
  const capabilities = Object.fromEntries(CAPABILITIES.map(name => { const m = modules.get(name); return [name, Boolean(m) && m.capable !== false && m.capability !== false]; }));

  function send(res, status, body, headers = {}) {
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload), 'Cache-Control': 'no-store', ...headers });
    res.end(payload);
  }
  const fail = (res, status, message, headers) => send(res, status, { ok: false, error: redact(message) }, headers);

  async function handle(req, res) {
    const began = Date.now();
    let op = 'unknown', args = null, outcome = 'error';
    // Credentials and unavailable-module bodies are never logged: for those only the route name and outcome are recorded.
    const loggedArgs = () => {
      if (op === 'browser/login' || outcome === 'unavailable' || outcome === 'disabled') return null;
      return /\/type$/.test(op) && args && typeof args === 'object' ? { ...args, text: `[${String(args.text ?? '').length} chars not logged]` } : args;
    };
    const finish = (record = true) => { if (record) log.record({ op, args: loggedArgs(), outcome, durationMs: Date.now() - began }); };
    try {
      if (limiter.locked()) { outcome = 'locked'; op = 'auth'; return fail(res, 429, 'Too many failed attempts; try again later', { 'Retry-After': String(limiter.retryAfterSec()) }); }
      if (!authorized(req, config.token)) { limiter.fail(); op = 'auth'; outcome = 'unauthorized'; return fail(res, 401, 'Unauthorized'); }
      limiter.ok();
      const url = new URL(req.url, 'http://worker.local');
      const match = /^\/v1\/([a-z]+)(?:\/([a-z0-9_]+))?$/.exec(url.pathname);
      if (!match) { op = url.pathname.slice(0, 80); outcome = 'not_found'; return fail(res, 404, 'Not found'); }
      const [, area, sub] = match;
      op = sub ? `${area}/${sub}` : area;
      if (area === 'health' && !sub) {
        if (req.method !== 'GET') { outcome = 'method'; return fail(res, 405, 'Use GET', { Allow: 'GET' }); }
        outcome = 'ok';
        return send(res, 200, { ok: true, version: VERSION, os: `${process.platform} ${os.release()}`, capabilities, uptimeSec: Math.floor((Date.now() - started) / 1000) });
      }
      if (req.method !== 'POST') { outcome = 'method'; return fail(res, 405, 'Use POST', { Allow: 'POST' }); }
      if (!CAPABILITIES.includes(area)) { outcome = 'not_found'; return fail(res, 404, 'Not found'); }
      if (config.disabled.has(area)) { outcome = 'disabled'; return fail(res, 403, `${area} is disabled on this worker`); }
      const mod = modules.get(area);
      if (!mod) { outcome = 'unavailable'; return fail(res, 404, `${area} is not available on this worker${problems[area] ? ` (${problems[area]})` : ''}`); }
      const routeName = sub ?? 'run';
      const handler = Object.hasOwn(mod.routes, routeName) ? mod.routes[routeName] : (sub === undefined && Object.hasOwn(mod.routes, '') ? mod.routes[''] : undefined);
      if (typeof handler !== 'function' || (area === 'shell' && sub)) { outcome = 'not_found'; return fail(res, 404, 'Not found'); }
      let raw;
      try { raw = await readBody(req, BODY_LIMIT); }
      catch (error) { outcome = 'body'; if (error.status === 413) res.once('finish', () => req.destroy()); return fail(res, error.status ?? 400, error.message); }
      try { args = raw.trim() ? JSON.parse(raw) : {}; } catch { outcome = 'bad_json'; return fail(res, 400, 'Invalid JSON'); }
      if (!args || typeof args !== 'object' || Array.isArray(args)) { outcome = 'bad_json'; return fail(res, 400, 'Body must be a JSON object'); }
      try {
        const result = await handler(args);
        outcome = 'ok';
        return send(res, 200, { ok: true, ...(result && typeof result === 'object' ? result : {}) });
      } catch (error) {
        const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : (error?.operational === true || area === 'browser' || area === 'desktop' ? 422 : 500);
        outcome = `error:${status}`;
        return fail(res, status, status < 500 ? (error.message || 'Request failed') : 'Internal error');
      }
    } catch { outcome = 'error:500'; if (!res.headersSent) fail(res, 500, 'Internal error'); }
    finally { finish(op !== 'unknown'); }
  }

  const server = http.createServer((req, res) => { handle(req, res); });
  server.requestTimeout = 30000; server.headersTimeout = 15000;
  let stopping;

  return {
    config, capabilities, problems, server, log,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.bind, () => { server.removeListener('error', reject); resolve(server.address()); });
      });
    },
    stop() {
      stopping ??= (async () => {
        await new Promise(resolve => { if (!server.listening) return resolve(); server.close(resolve); server.closeIdleConnections?.(); setTimeout(() => server.closeAllConnections?.(), 2000).unref(); });
        for (const mod of modules.values()) { try { await mod.close?.(); } catch {} }
      })();
      return stopping;
    }
  };
}

async function main() {
  let worker;
  try { worker = await createWorker(); }
  catch (error) { console.error(`worker: ${error.message}`); process.exit(1); }
  try {
    const address = await worker.start();
    console.log(`worker listening on http://${address.address}:${address.port} capabilities=${JSON.stringify(worker.capabilities)}`);
  } catch (error) { console.error(`worker: cannot listen: ${error.message}`); process.exit(1); }
  const shutdown = () => { worker.stop().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 8000).unref(); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();

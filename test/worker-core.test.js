import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorker, loadConfig } from '../worker/server.js';
import { scrubEnv } from '../worker/shell.js';
import { createRedactor } from '../worker/log.js';

const TOKEN = 'unit-test-token-0123456789-abcdefghijklmnop';
const win = process.platform === 'win32';

async function boot(extra = {}, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-test-'));
  const env = { WORKER_TOKEN: TOKEN, WORKER_BIND: '127.0.0.1', WORKER_PORT: '0', WORKER_ROOT: path.join(dir, 'root'), WORKER_LOG_DIR: path.join(dir, 'logs'), ...extra };
  const worker = await createWorker({ env, ...opts });
  const addr = await worker.start();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (route, body, { token = TOKEN, method = 'POST', raw } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(base + route, { method, headers, body: method === 'GET' ? undefined : (raw ?? JSON.stringify(body ?? {})) });
    return { status: res.status, body: await res.json(), headers: res.headers };
  };
  const close = async () => { await worker.stop(); fs.rmSync(dir, { recursive: true, force: true , maxRetries: 10, retryDelay: 100}); };
  return { worker, call, dir, root: env.WORKER_ROOT, logDir: env.WORKER_LOG_DIR, close };
}

test('refuses short token and wildcard bind', async () => {
  await assert.rejects(createWorker({ env: { WORKER_TOKEN: 'short' } }), /32/);
  for (const bind of ['0.0.0.0', '::']) {
    await assert.rejects(createWorker({ env: { WORKER_TOKEN: TOKEN, WORKER_BIND: bind } }), /all interfaces/);
  }
  assert.equal(loadConfig({ WORKER_TOKEN: TOKEN }).bind, '127.0.0.1');
  // explicit opt-in passes validation (not started)
  const w = await createWorker({ env: { WORKER_TOKEN: TOKEN, WORKER_BIND: '0.0.0.0', WORKER_ALLOW_ANY_INTERFACE: 'true', WORKER_ROOT: path.join(os.tmpdir(), 'wk-optin'), WORKER_LOG_DIR: path.join(os.tmpdir(), 'wk-optin-log') } });
  await w.stop();
  fs.rmSync(path.join(os.tmpdir(), 'wk-optin'), { recursive: true, force: true });
});

test('auth, health, JSON errors, lockout', async () => {
  const t = await boot();
  try {
    const ok = await t.call('/v1/health', null, { method: 'GET' });
    assert.equal(ok.status, 200); assert.equal(ok.body.ok, true);
    assert.equal(ok.body.capabilities.shell, true); assert.equal(ok.body.capabilities.fs, true);
    const bad = await t.call('/v1/health', null, { method: 'GET', token: 'x'.repeat(40) });
    assert.equal(bad.status, 401); assert.equal(bad.body.ok, false);
    assert.ok(!JSON.stringify(bad.body).includes(TOKEN));
    assert.equal((await t.call('/v1/nope', {})).status, 404);
    assert.equal((await t.call('/v1/shell', null, { method: 'GET' })).status, 405);
    assert.equal((await t.call('/v1/fs/read', null, { raw: '{bad' })).status, 400);
    assert.equal((await t.call('/v1/fs/read', null, { raw: '[1]' })).status, 400);
    for (let i = 0; i < 5; i++) await t.call('/v1/health', null, { method: 'GET', token: 'y'.repeat(40) });
    // 5 consecutive failures -> locked, even the right token is refused
    const locked = await t.call('/v1/health', null, { method: 'GET' });
    assert.equal(locked.status, 429); assert.ok(locked.headers.get('retry-after'));
  } finally { await t.close(); }
});

test('body limit returns 413', async () => {
  const t = await boot();
  try {
    const res = await t.call('/v1/fs/write', { path: 'a.txt', content: 'x'.repeat(3 * 1024 * 1024) }).catch(() => ({ status: 413 }));
    assert.equal(res.status, 413);
    assert.ok(!fs.existsSync(path.join(t.root, 'a.txt')));
  } finally { await t.close(); }
});

test('shell: exit codes, UTF-8, stderr, cwd, env scrub', async () => {
  const t = await boot({ WORKER_SECRET_THING: 'shh-value-123456' });
  try {
    const out = await t.call('/v1/shell', { command: 'echo hello' });
    assert.equal(out.status, 200); assert.equal(out.body.exitCode, 0); assert.match(out.body.stdout, /hello/);
    const code = await t.call('/v1/shell', { command: win ? 'exit 7' : 'exit 7' });
    assert.equal(code.body.exitCode, 7);
    const utf = await t.call('/v1/shell', { command: win ? "Write-Output 'héllo ✓ 日本'" : "printf 'héllo ✓ 日本'" });
    assert.match(utf.body.stdout, /héllo ✓ 日本/);
    const err = await t.call('/v1/shell', { command: win ? '[Console]::Error.WriteLine("oops"); exit 3' : 'echo oops 1>&2; exit 3' });
    assert.equal(err.body.exitCode, 3); assert.match(err.body.stderr, /oops/);
    process.env.WORKER_TOKEN_TEST_LEAK = 'leakme'; process.env.MY_API_KEY = 'leakme2';
    const env = await t.call('/v1/shell', { command: win ? 'Get-ChildItem Env: | ForEach-Object { $_.Name }' : 'env' });
    assert.ok(!/WORKER_|MY_API_KEY|leakme/.test(env.body.stdout));
    delete process.env.WORKER_TOKEN_TEST_LEAK; delete process.env.MY_API_KEY;
    assert.equal((await t.call('/v1/shell', { command: '' })).status, 400);
    assert.equal((await t.call('/v1/shell', { command: 'echo', cwd: 'missing-dir' })).status, 400);
    const keys = Object.keys(scrubEnv({ A: '1', WORKER_TOKEN: 'x', GITHUB_TOKEN: 'y', PATH: 'p' }));
    assert.deepEqual(keys.sort(), ['A', 'PATH']);
  } finally { await t.close(); }
});

test('shell: timeout kills, output bounded, queue serializes', async () => {
  const t = await boot();
  try {
    const started = Date.now();
    const slow = await t.call('/v1/shell', { command: win ? 'Start-Sleep -Seconds 30' : 'sleep 30', timeoutMs: 1000 });
    assert.equal(slow.body.timedOut, true); assert.equal(slow.body.exitCode, null);
    assert.ok(Date.now() - started < 12000);
    const flood = await t.call('/v1/shell', { command: win ? '1..200000 | ForEach-Object { "line $_ padding padding padding" }' : 'yes "line padding padding padding" | head -n 200000', timeoutMs: 30000 });
    assert.equal(flood.body.truncated, true); assert.ok(flood.body.stdout.length <= 100000);
    const mark = Date.now();
    const [a, b] = await Promise.all([
      t.call('/v1/shell', { command: win ? 'Start-Sleep -Milliseconds 1500' : 'sleep 1.5' }),
      t.call('/v1/shell', { command: win ? 'Start-Sleep -Milliseconds 1500' : 'sleep 1.5' })
    ]);
    assert.equal(a.body.exitCode, 0); assert.equal(b.body.exitCode, 0);
    assert.ok(Date.now() - mark >= 2900, 'two 1.5s commands must run back to back');
  } finally { await t.close(); }
});

test('fs: read/write/list and confinement', async () => {
  const t = await boot();
  try {
    const w = await t.call('/v1/fs/write', { path: 'sub/a.txt', content: 'héllo' });
    assert.equal(w.body.written, true); assert.equal(w.body.bytes, 6);
    assert.equal((await t.call('/v1/fs/read', { path: 'sub/a.txt' })).body.content, 'héllo');
    const list = await t.call('/v1/fs/list', { path: 'sub' });
    assert.deepEqual(list.body.entries, [{ name: 'a.txt', type: 'file', size: 6 }]);
    assert.equal((await t.call('/v1/fs/read', { path: 'nope.txt' })).status, 404);
    for (const bad of ['../x.txt', 'sub/../../x.txt', path.resolve(t.dir, 'outside.txt'), 'a.txt:stream', 'CON', 'sub/nul.txt', 'aux.log', 'bad.', 'q?.txt']) {
      const r = await t.call('/v1/fs/write', { path: bad, content: 'x' });
      assert.ok(r.status === 400 || r.status === 403, `${bad} -> ${r.status}`);
    }
    assert.ok(!fs.existsSync(path.join(t.dir, 'x.txt')) && !fs.existsSync(path.join(t.dir, 'outside.txt')));
    fs.writeFileSync(path.join(t.root, 'large.txt'), 'z'.repeat(1024 * 1024 + 500));
    const large = await t.call('/v1/fs/read', { path: 'large.txt' });
    assert.equal(large.body.truncated, true); assert.equal(large.body.content.length, 1024 * 1024);
  } finally { await t.close(); }
});

test('fs: symlink escape is rejected', async (ctx) => {
  const t = await boot();
  try {
    const outside = path.join(t.dir, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 's.txt'), 'secret');
    try { fs.symlinkSync(outside, path.join(t.root, 'link'), 'junction'); }
    catch { return ctx.skip('cannot create symlink here'); }
    assert.equal((await t.call('/v1/fs/read', { path: 'link/s.txt' })).status, 403);
    assert.equal((await t.call('/v1/fs/write', { path: 'link/new.txt', content: 'x' })).status, 403);
    assert.equal((await t.call('/v1/fs/list', { path: 'link' })).status, 403);
    assert.ok(!fs.existsSync(path.join(outside, 'new.txt')));
  } finally { await t.close(); }
});

test('missing optional modules: capability false, 404; WORKER_DISABLE honoured', async () => {
  const t = await boot({ WORKER_DISABLE: 'fs' }, { importer: async (n) => { if (n === 'desktop') return { createModule: () => ({ name: 'desktop', routes: { click: async () => ({ clicked: true }) } }) }; return import(`../worker/${n}.js`); } });
  try {
    const h = (await t.call('/v1/health', null, { method: 'GET' })).body;
    assert.equal(h.capabilities.fs, false); assert.equal(h.capabilities.shell, true); assert.equal(h.capabilities.desktop, true);
    assert.equal((await t.call('/v1/fs/list', { path: '.' })).status, 403);
    assert.equal((await t.call('/v1/desktop/click', {})).body.clicked, true);
    assert.equal((await t.call('/v1/desktop/type', {})).status, 404);
  } finally { await t.close(); }
  const u = await boot({}, { importer: async (n) => { if (n === 'browser') { const e = new Error('x'); e.code = 'ERR_MODULE_NOT_FOUND'; throw e; } if (n === 'desktop') throw new Error('boom'); return import(`../worker/${n}.js`); } });
  try {
    const h = (await u.call('/v1/health', null, { method: 'GET' })).body;
    assert.equal(h.capabilities.browser, false); assert.equal(h.capabilities.desktop, false);
    const r = await u.call('/v1/browser/open', { url: 'http://x' });
    assert.equal(r.status, 404); assert.equal(r.body.ok, false);
  } finally { await u.close(); }
});

test('operation log is JSONL and redacts secrets', async () => {
  const t = await boot();
  try {
    await t.call('/v1/shell', { command: `echo ok # Authorization: Bearer ${TOKEN} password=hunter2hunter2` });
    await new Promise(r => setTimeout(r, 200));
    const file = path.join(t.logDir, 'worker-ops.jsonl');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const entry = lines.find(l => l.op === 'shell');
    assert.ok(entry && entry.outcome === 'ok' && /^[0-9a-f]{64}$/.test(entry.argsSha256) && typeof entry.durationMs === 'number');
    assert.ok(entry.args.length <= 200);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes(TOKEN) && !text.includes('hunter2hunter2'));
    const r = createRedactor(['supersecretvalue']);
    assert.equal(r('a supersecretvalue b'), 'a [REDACTED] b');
  } finally { await t.close(); }
});

test('route names may contain digits (fs/read_base64 returns file contents as base64)', async () => {
  const h = await boot();
  try {
    await h.call('/v1/fs/write', { path: 'bin.txt', content: 'hello' });
    const r = await h.call('/v1/fs/read_base64', { path: 'bin.txt' });
    assert.equal(r.status, 200);
    assert.equal(Buffer.from(r.body.base64, 'base64').toString(), 'hello');
  } finally { await h.close(); }
});

test('log never records login args (no hash, no body) and never raw args for an unavailable module', async () => {
  const importer = async (n) => {
    if (n === 'browser') return { createModule: async () => ({ routes: { login: async (args) => { args.sha256 = 'deadbeefdeadbeef'; args.password = '[redacted]'; return { done: true }; } } }) };
    if (n === 'desktop') { const e = new Error('x'); e.code = 'ERR_MODULE_NOT_FOUND'; throw e; }
    return import(`../worker/${n}.js`);
  };
  const t = await boot({}, { importer });
  try {
    assert.equal((await t.call('/v1/browser/login', { url: 'https://x.test', username: 'alice', password: 'Sup3rSecretPw!' })).status, 200);
    await t.call('/v1/desktop/type', { text: 'Sup3rSecretPw!' });
    await new Promise(r => setTimeout(r, 200));
    const text = fs.readFileSync(path.join(t.logDir, 'worker-ops.jsonl'), 'utf8');
    assert.ok(!/Sup3rSecretPw|alice|deadbeef/.test(text), text);
    const lines = text.trim().split('\n').map(l => JSON.parse(l));
    const login = lines.find(l => l.op === 'browser/login');
    assert.equal(login.outcome, 'ok'); assert.equal(login.args, 'null');
    const missing = lines.find(l => l.op === 'desktop/type');
    assert.equal(missing.outcome, 'unavailable'); assert.equal(missing.args, 'null');
  } finally { await t.close(); }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRemote, checkWorkerUrl } from '../src/connectors/remote.js';

const TOKEN = 'tok_' + 'a1b2c3d4'.repeat(5);

async function startWorker(options = {}) {
  const seen = [];
  const state = { caps: { shell: true, fs: true, browser: true, desktop: true }, ...options };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { ok: false, error: 'unauthorized' });
      if (req.url === '/v1/health') return send(200, { ok: true, version: '1', os: 'test', capabilities: state.caps, uptimeSec: 1 });
      if (state.handler) return state.handler(req, res, body, send);
      send(200, { ok: true, echo: body, route: req.url });
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, state, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) };
}
const make = (w, extra = {}, deps = {}) => createRemote({ config: { remoteWorkerUrl: w.url, remoteWorkerToken: TOKEN, ...extra }, ...deps });

test('definitions gated by reported capabilities, probed lazily and cached', async () => {
  const w = await startWorker({ caps: { shell: true, fs: false, browser: false, desktop: false } });
  try {
    const r = make(w);
    assert.deepEqual(r.definitions(), []);
    await r.refresh();
    const names = r.definitions().map(d => d.function.name);
    assert.deepEqual(names, ['remote_shell']);
    const calls = w.seen.length;
    r.definitions(); r.definitions();
    assert.equal(w.seen.length, calls, 'cached for 30 s');
    for (const d of r.definitions()) assert.equal(d.function.parameters.additionalProperties, false);
    await assert.rejects(r.execute('remote_fs_list', { path: '.' }), /fs capability/);
  } finally { await w.close(); }
});

test('all 16 tools map to routes with bearer auth', async () => {
  const w = await startWorker();
  try {
    const r = make(w);
    await r.refresh();
    assert.equal(r.definitions().length, 16);
    const cases = [
      ['remote_shell', { command: 'ls' }, '/v1/shell'],
      ['remote_fs_list', { path: '.' }, '/v1/fs/list'],
      ['remote_fs_read', { path: 'a.txt' }, '/v1/fs/read'],
      ['remote_fs_write', { path: 'a.txt', content: 'hi' }, '/v1/fs/write'],
      ['remote_browser_open', { url: 'https://example.com' }, '/v1/browser/open'],
      ['remote_browser_text', {}, '/v1/browser/text'],
      ['remote_browser_click', { selector: '#go' }, '/v1/browser/click'],
      ['remote_browser_type', { selector: '#q', text: 'x', submit: true }, '/v1/browser/type'],
      ['remote_browser_screenshot', {}, '/v1/browser/screenshot'],
      ['remote_browser_close', {}, '/v1/browser/close'],
      ['remote_desktop_screenshot', {}, '/v1/desktop/screenshot'],
      ['remote_desktop_ui_tree', { depth: 3 }, '/v1/desktop/ui_tree'],
      ['remote_desktop_click', { x: 1, y: 2, double: true }, '/v1/desktop/click'],
      ['remote_desktop_type', { text: 'abc' }, '/v1/desktop/type'],
      ['remote_desktop_key', { keys: 'ctrl+l' }, '/v1/desktop/key'],
      ['remote_desktop_scroll', { x: 1, y: 2, dy: -5 }, '/v1/desktop/scroll'],
    ];
    for (const [name, args, route] of cases) {
      const out = await r.execute(name, args);
      assert.equal(out.route, route);
      assert.deepEqual(out.echo, args);
      assert.equal(out.untrusted, true);
      assert.equal(out.source, 'remote_worker');
      assert.equal(out.ok, undefined);
    }
    for (const s of w.seen) assert.equal(s.auth, `Bearer ${TOKEN}`);
  } finally { await w.close(); }
});

test('schema rejection happens before any request', async () => {
  const w = await startWorker();
  try {
    const r = make(w);
    await r.refresh();
    const n = w.seen.length;
    const bad = [
      ['remote_shell', {}], ['remote_shell', { command: '' }], ['remote_shell', { command: 'x', extra: 1 }],
      ['remote_shell', { command: 'x', timeoutMs: 600001 }], ['remote_shell', { command: 5 }],
      ['remote_fs_write', { path: 'a', content: 'x'.repeat(200001) }], ['remote_browser_open', { url: 'file:///etc/passwd' }],
      ['remote_browser_click', {}], ['remote_browser_click', { selector: 'a', purchase: { merchant: 'm', amountUsd: -1, description: 'd' } }],
      ['remote_browser_click', { selector: 'a', purchase: { merchant: 'm', amountUsd: 5, description: 'd', x: 1 } }],
      ['remote_desktop_click', { x: 1.5, y: 2 }], ['remote_desktop_click', { x: 1, y: 2, button: 'back' }],
      ['remote_desktop_scroll', { x: 1, y: 2 }], ['remote_nope', {}],
    ];
    for (const [name, args] of bad) await assert.rejects(r.execute(name, args), undefined, `${name} ${JSON.stringify(args)}`);
    await assert.rejects(r.execute('remote_shell', ['x']), /plain object/);
    assert.equal(w.seen.length, n);
  } finally { await w.close(); }
});

test('shell request timeout adds 10 s headroom and other timeouts apply', async () => {
  const timers = [];
  const realSet = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => { timers.push(ms); return realSet(fn, ms, ...rest); };
  const w = await startWorker();
  try {
    const r = make(w, { remoteTimeoutMs: 7000 });
    await r.refresh();
    timers.length = 0;
    await r.execute('remote_shell', { command: 'ls', timeoutMs: 5000 });
    await r.execute('remote_fs_list', { path: '.' });
    assert.ok(timers.includes(15000));
    assert.ok(timers.includes(7000));
  } finally { globalThis.setTimeout = realSet; await w.close(); }
});

test('a hung worker times out with a local message', async () => {
  const w = await startWorker({ handler: () => {} });
  try {
    const r = make(w, { remoteTimeoutMs: 100 });
    await r.refresh();
    await assert.rejects(r.execute('remote_fs_list', { path: '.' }), /timed out/);
    assert.equal(r.status().verified, false);
  } finally { await w.close(); }
});

test('worker error text is passed back as a tool error and token redacted', async () => {
  const w = await startWorker({ handler: (_q, _s, _b, send) => send(400, { ok: false, error: `bad path, key ${TOKEN}` }) });
  try {
    const r = make(w);
    await r.refresh();
    const err = await r.execute('remote_fs_read', { path: 'x' }).then(() => null, e => e);
    assert.match(err.message, /Remote worker error: bad path/);
    assert.ok(!err.message.includes(TOKEN));
    assert.ok(!JSON.stringify(r.status()).includes(TOKEN));
    assert.match(r.status().error, /REDACTED/);
  } finally { await w.close(); }
});

test('token in results is redacted', async () => {
  const w = await startWorker({ handler: (_q, _s, _b, send) => send(200, { ok: true, stdout: `env ${TOKEN}` }) });
  try {
    const r = make(w);
    await r.refresh();
    const out = await r.execute('remote_shell', { command: 'env' });
    assert.equal(out.stdout, 'env [REDACTED]');
  } finally { await w.close(); }
});

test('response size cap', async () => {
  const w = await startWorker({ handler: (_q, _s, _b, send) => send(200, { ok: true, content: 'x'.repeat(5000) }) });
  try {
    const r = make(w, { remoteMaxResponseBytes: 1000 });
    await r.refresh();
    await assert.rejects(r.execute('remote_fs_read', { path: 'a' }), /byte limit/);
  } finally { await w.close(); }
});

test('status truthfulness', async () => {
  const off = createRemote({ config: {} });
  assert.equal(off.status().configured, false);
  assert.equal(off.status().disabled, true);
  assert.equal(off.status().connected, false);
  assert.deepEqual(off.definitions(), []);
  await assert.rejects(off.execute('remote_shell', { command: 'ls' }), /disconnected/);
  assert.equal(createRemote({ config: { remoteWorkerUrl: 'http://127.0.0.1:1' } }).status().configured, false);

  const w = await startWorker();
  try {
    const r = make(w);
    assert.equal(r.status().configured, true);
    assert.equal(r.status().verified, false, 'not verified before a health check');
    assert.equal(r.status().connected, false);
    await r.refresh();
    const s = r.status();
    assert.equal(s.verified, true);
    assert.equal(s.reachable, true);
    assert.deepEqual(s.capabilities, { shell: true, fs: true, browser: true, desktop: true });
    assert.ok(!JSON.stringify(s).includes(TOKEN));
  } finally { await w.close(); }
  const dead = createRemote({ config: { remoteWorkerUrl: w.url, remoteWorkerToken: TOKEN } });
  await assert.rejects(dead.refresh(), /request failed/);
  assert.equal(dead.status().verified, false);
  assert.match(dead.status().error, /request failed/);
});

test('wrong token fails the health check', async () => {
  const w = await startWorker();
  try {
    const r = createRemote({ config: { remoteWorkerUrl: w.url, remoteWorkerToken: 'z'.repeat(40) } });
    await assert.rejects(r.refresh(), /unauthorized/);
    assert.equal(r.status().verified, false);
    assert.deepEqual(r.definitions(), []);
  } finally { await w.close(); }
});

test('redirects are refused', async () => {
  const w = await startWorker({ handler: (_q, res) => { res.writeHead(302, { location: 'http://127.0.0.1:1/' }); res.end(); } });
  try {
    const r = make(w);
    await r.refresh();
    await assert.rejects(r.execute('remote_fs_list', { path: '.' }), /request failed/);
  } finally { await w.close(); }
});

test('URL policy', () => {
  for (const ok of ['http://127.0.0.1:8787', 'http://localhost:8787', 'http://[::1]:8787', 'http://10.1.2.3:8787', 'http://172.16.0.1', 'http://172.31.255.1', 'http://192.168.1.5:8787',
    'http://100.64.0.1:8787', 'http://100.127.255.255', 'http://[fd7a:115c:a1e0::1]:8787', 'http://box.tail1234.ts.net:8787', 'https://box.ts.net']) {
    assert.doesNotThrow(() => checkWorkerUrl(ok), ok);
  }
  for (const bad of ['http://8.8.8.8:8787', 'http://172.32.0.1', 'http://100.128.0.1', 'http://example.com', 'http://evilts.net', 'http://[2001:db8::1]', 'ftp://127.0.0.1', 'file:///x', 'not a url', 'http://user:pw@127.0.0.1']) {
    assert.throws(() => checkWorkerUrl(bad), undefined, bad);
  }
  assert.doesNotThrow(() => checkWorkerUrl('https://example.com', true));
  assert.throws(() => checkWorkerUrl('ftp://example.com', true));
  const r = createRemote({ config: { remoteWorkerUrl: 'http://8.8.8.8:8787', remoteWorkerToken: TOKEN } });
  assert.equal(r.status().connected, false);
  assert.match(r.status().error, /loopback, private or overlay/);
  assert.deepEqual(r.definitions(), []);
  assert.equal(createRemote({ config: { remoteWorkerUrl: 'http://127.0.0.1:1', remoteWorkerToken: 'short' } }).status().connected, false);
});

test('purchase hook: authorize first, approval attached, purchase not sent to worker', async () => {
  const w = await startWorker();
  try {
    const order = [];
    const orders = { authorize: async p => { order.push(['authorize', w.seen.length, p]); return { id: 'appr_1', amountUsd: p.amountUsd }; } };
    const r = make(w, {}, { orders });
    await r.refresh();
    const before = w.seen.length;
    const purchase = { merchant: 'Shop', amountUsd: 12.5, description: 'thing' };
    const out = await r.execute('remote_browser_click', { selector: '#buy', purchase });
    assert.equal(order.length, 1);
    assert.equal(order[0][1], before, 'authorized before the worker call');
    assert.deepEqual(order[0][2], purchase);
    assert.deepEqual(out.approval, { id: 'appr_1', amountUsd: 12.5 });
    assert.deepEqual(w.seen.at(-1).body, { selector: '#buy' });

    await r.execute('remote_browser_click', { selector: '#plain' });
    assert.equal(order.length, 1, 'no purchase, no hook');
  } finally { await w.close(); }
});

test('purchase refused when orders throws or is missing', async () => {
  const w = await startWorker();
  try {
    const purchase = { merchant: 'Shop', amountUsd: 999, description: 'big' };
    const r = make(w, {}, { orders: { authorize: async () => { throw new Error('over daily limit'); } } });
    await r.refresh();
    const n = w.seen.length;
    await assert.rejects(r.execute('remote_browser_click', { selector: '#buy', purchase }), /over daily limit/);
    assert.equal(w.seen.length, n, 'worker never called');
    const bare = make(w);
    await bare.refresh();
    await assert.rejects(bare.execute('remote_browser_click', { selector: '#buy', purchase }), /spending guard unavailable/);
  } finally { await w.close(); }
});

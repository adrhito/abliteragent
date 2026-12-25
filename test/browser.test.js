import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBrowser, detectBrowser } from '../src/connectors/browser.js';

const NEVER = Symbol('never');
const RECORDS = { 'public.test': '93.184.216.34', 'evil.test': '10.0.0.5', 'mixed.test': ['93.184.216.34', '127.0.0.1'] };
const resolver = async host => {
  const value = RECORDS[host];
  if (!value) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  return [].concat(value).map(address => ({ address, family: 4 }));
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await condition()) return true; await sleep(10); }
  return false;
}

function frame(text) {
  const payload = Buffer.from(text);
  const header = payload.length < 126 ? Buffer.from([0x81, payload.length]) : payload.length < 65536
    ? Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255])
    : Buffer.concat([Buffer.from([0x81, 127]), Buffer.alloc(8)]);
  if (payload.length >= 65536) header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

// Loopback fake of the browser side of CDP: minimal RFC 6455 server answering the protocol.
async function fakeCdp({ text = 'Hello page', title = 'Fake title', redirects = {} } = {}) {
  const log = [];
  const overrides = new Map();
  let socket = null;
  const server = http.createServer();
  const send = obj => socket?.writable && socket.write(frame(JSON.stringify(obj)));
  const emit = (method, params, sessionId) => send({ method, params, ...(sessionId ? { sessionId } : {}) });
  const defaults = {
    'Target.getTargets': () => ({ targetInfos: [{ targetId: 'T1', type: 'page' }] }),
    'Target.attachToTarget': () => ({ sessionId: 'S1' }),
    'Page.captureScreenshot': () => ({ data: Buffer.from('PNGDATA').toString('base64') }),
    'Page.navigate': msg => {
      const final = redirects[msg.params.url] ?? msg.params.url;
      setImmediate(() => {
        emit('Page.frameNavigated', { frame: { id: 'F', url: final } }, 'S1');
        emit('Page.loadEventFired', { timestamp: 1 }, 'S1');
      });
      return { frameId: 'F' };
    },
    'Runtime.evaluate': msg => {
      const expression = msg.params.expression;
      if (expression === 'document.title') return { result: { type: 'string', value: title } };
      if (expression.includes('getBoundingClientRect')) return { result: { value: { found: true, x: 10, y: 20 } } };
      if (expression.includes('querySelector')) return { result: { value: { found: true } } };
      return { result: { type: 'string', value: typeof text === 'function' ? text() : text } };
    },
  };
  async function handle(msg) {
    log.push({ ...msg, at: Date.now() });
    const override = overrides.get(msg.method);
    let result = override ? await override(msg) : (defaults[msg.method]?.(msg) ?? {});
    if (result === NEVER) return;
    send({ id: msg.id, result, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) });
  }
  server.on('upgrade', (req, sock) => {
    socket = sock;
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buffer = Buffer.alloc(0);
    sock.on('error', () => {});
    sock.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        let length = buffer[1] & 127, offset = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
        else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        if (buffer.length < offset + 4 + length) return;
        const mask = buffer.subarray(offset, offset + 4);
        const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        const opcode = buffer[0] & 15;
        buffer = buffer.subarray(offset + 4 + length);
        if (opcode === 8) { sock.end(); return; }
        if (opcode === 1) handle(JSON.parse(payload.toString('utf8'))).catch(() => {});
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    log, emit, on: (method, fn) => overrides.set(method, fn),
    endpoint: `ws://127.0.0.1:${server.address().port}/devtools/browser/fake`,
    methods: () => log.map(m => m.method),
    count: method => log.filter(m => m.method === method).length,
    stop: async () => { socket?.destroy(); await new Promise(resolve => server.close(resolve)); },
  };
}

async function fixture(config = {}, serverOptions = {}) {
  const cdp = await fakeCdp(serverOptions);
  const launcher = {
    launches: [], kills: 0, exists: [],
    detect: () => 'C:\\fake\\msedge.exe',
    async launch({ userDataDir }) {
      this.launches.push(userDataDir); this.exists.push(fs.existsSync(userDataDir));
      return { endpoint: cdp.endpoint, pid: 4242, kill: async () => { this.kills++; } };
    },
  };
  const browser = createBrowser({ config: { browserEnabled: true, browserSettleMs: 0, ...config }, launcher, resolver });
  return { cdp, launcher, browser, async done() { await browser.close(); await cdp.stop(); } };
}

test('disabled by default: status says so, nothing launches, tools refuse', async () => {
  let launched = 0;
  const browser = createBrowser({ config: {}, launcher: { detect: () => 'x', launch: async () => { launched++; } } });
  assert.equal(browser.status().state, 'disabled');
  assert.deepEqual(browser.definitions(), []);
  await assert.rejects(browser.execute('browser_open', { url: 'https://93.184.216.34/' }), /disabled/);
  assert.equal(launched, 0);
});

test('unavailable when no Edge/Chrome is installed, reported truthfully', async () => {
  const browser = createBrowser({ config: { browserEnabled: true }, launcher: { detect: () => null, launch: async () => assert.fail('no launch') } });
  const status = browser.status();
  assert.equal(status.state, 'unavailable');
  assert.equal(status.connected, false);
  assert.match(status.error, /No Microsoft Edge or Google Chrome/);
  await assert.rejects(browser.execute('browser_open', { url: 'https://93.184.216.34/' }), /not available/);
  assert.equal(detectBrowser({ env: { PROGRAMFILES: 'C:\\P' }, platform: 'win32', exists: () => false }), null);
  assert.match(detectBrowser({ env: { PROGRAMFILES: 'C:\\P' }, platform: 'win32', exists: p => p.endsWith('chrome.exe') }), /chrome\.exe$/);
});

test('ready status, definitions and a full open/text session with correct protocol sequencing', async () => {
  const f = await fixture();
  try {
    assert.equal(f.browser.status().state, 'ready');
    assert.deepEqual(f.browser.definitions().map(d => d.function.name), ['browser_open', 'browser_text', 'browser_click', 'browser_type', 'browser_screenshot', 'browser_close']);
    const opened = await f.browser.execute('browser_open', { url: 'http://public.test/page' });
    assert.deepEqual(opened, { url: 'http://public.test/page', title: 'Fake title', untrusted: true });
    assert.equal(f.browser.status().state, 'active');
    const methods = f.cdp.methods();
    const at = m => methods.indexOf(m);
    assert.ok(at('Target.setDiscoverTargets') < at('Target.attachToTarget'));
    assert.ok(at('Browser.setDownloadBehavior') >= 0 && at('Browser.setDownloadBehavior') < at('Page.navigate'));
    assert.ok(at('Fetch.enable') >= 0 && at('Fetch.enable') < at('Page.navigate'));
    assert.equal(f.cdp.log.find(m => m.method === 'Browser.setDownloadBehavior').params.behavior, 'deny');
    const denied = f.cdp.log.filter(m => m.method === 'Browser.setPermission');
    for (const name of ['geolocation', 'notifications', 'videoCapture', 'audioCapture']) assert.ok(denied.some(m => m.params.permission.name === name && m.params.setting === 'denied'), name);
    assert.ok(f.cdp.log.filter(m => m.method.startsWith('Page.') || m.method.startsWith('Fetch.')).every(m => m.sessionId === 'S1'));
    // Throwaway profile under the OS temp dir, existing while the session runs.
    assert.equal(f.launcher.launches.length, 1);
    const profile = f.launcher.launches[0];
    assert.ok(path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.equal(f.launcher.exists[0], true);
    const text = await f.browser.execute('browser_text', {});
    assert.deepEqual(text, { url: 'http://public.test/page', content: 'Hello page', truncated: false, untrusted: true });
    await f.browser.execute('browser_close', {});
    assert.equal(f.launcher.kills, 1);
    assert.equal(fs.existsSync(profile), false);
    assert.equal(fs.existsSync(path.dirname(profile)), false);
    assert.equal(f.browser.status().state, 'ready');
  } finally { await f.done(); }
});

test('page text is bounded to 16000 characters and flagged untrusted', async () => {
  const f = await fixture({}, { text: 'x'.repeat(50000) });
  try {
    await f.browser.execute('browser_open', { url: 'https://public.test/' });
    const result = await f.browser.execute('browser_text', {});
    assert.equal(result.content.length, 16000);
    assert.equal(result.truncated, true);
    assert.equal(result.untrusted, true);
  } finally { await f.done(); }
});

test('URL policy rejects bad URLs before any browser is launched', async () => {
  const f = await fixture();
  try {
    for (const url of ['http://10.0.0.5/', 'http://127.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/', 'http://localhost/', 'http://evil.test/', 'http://mixed.test/',
      'http://nxdomain.test/', 'http://public.test:8080/', 'https://public.test:8443/', 'https://user:pw@public.test/', 'ftp://public.test/', 'file:///C:/Windows/win.ini',
      'data:text/html,hi', 'javascript:alert(1)', 'not a url']) {
      await assert.rejects(f.browser.execute('browser_open', { url }), /blocked|supported|Invalid URL/i, url);
    }
    assert.equal(f.launcher.launches.length, 0);
    assert.equal(f.cdp.count('Page.navigate'), 0);
    for (const bad of [{}, { url: 5 }, { url: 'https://public.test/', extra: 1 }, { url: 'x'.repeat(3000) }]) await assert.rejects(f.browser.execute('browser_open', bad));
    await assert.rejects(f.browser.execute('browser_nope', {}), /Unknown tool/);
  } finally { await f.done(); }
});

test('Fetch interception blocks requests to private addresses and allows public ones', async () => {
  const f = await fixture();
  try {
    await f.browser.execute('browser_open', { url: 'http://public.test/' });
    const paused = (requestId, url, resourceType = 'Image') => f.cdp.emit('Fetch.requestPaused', { requestId, request: { url }, resourceType }, 'S1');
    paused('r1', 'https://public.test/a.png');
    paused('r2', 'http://10.1.2.3/secret');
    paused('r3', 'http://evil.test/x');
    paused('r4', 'http://public.test:9999/x');
    paused('r5', 'data:text/plain,hi');
    paused('r6', 'file:///etc/passwd');
    assert.ok(await until(() => f.cdp.count('Fetch.continueRequest') + f.cdp.count('Fetch.failRequest') === 6));
    const ids = method => f.cdp.log.filter(m => m.method === method).map(m => m.params.requestId).sort();
    assert.deepEqual(ids('Fetch.continueRequest'), ['r1', 'r5']);
    assert.deepEqual(ids('Fetch.failRequest'), ['r2', 'r3', 'r4', 'r6']);
  } finally { await f.done(); }
});

test('redirect to a private address is aborted at the Document request and surfaces as blocked', async () => {
  const f = await fixture();
  try {
    f.cdp.on('Page.navigate', msg => {
      setImmediate(() => f.cdp.emit('Fetch.requestPaused', { requestId: 'redir', request: { url: 'http://10.0.0.9/admin' }, resourceType: 'Document' }, 'S1'));
      return { frameId: 'F', errorText: 'net::ERR_BLOCKED_BY_CLIENT' };
    });
    await assert.rejects(f.browser.execute('browser_open', { url: 'http://public.test/redirect' }), /Navigation blocked by URL policy/);
    assert.ok(await until(() => f.cdp.count('Fetch.failRequest') === 1));
    assert.equal(f.cdp.log.find(m => m.method === 'Fetch.failRequest').params.requestId, 'redir');
  } finally { await f.done(); }
});

test('Page.frameNavigated to a private address navigates away and poisons the session until reopened', async () => {
  const f = await fixture();
  try {
    await f.browser.execute('browser_open', { url: 'http://public.test/' });
    f.cdp.emit('Page.frameNavigated', { frame: { id: 'F', url: 'http://192.168.1.10/router' } }, 'S1');
    assert.ok(await until(() => f.cdp.log.filter(m => m.method === 'Page.navigate').some(m => m.params.url === 'about:blank')));
    await assert.rejects(f.browser.execute('browser_text', {}), /Navigation blocked by URL policy/);
    await assert.rejects(f.browser.execute('browser_screenshot', {}), /blocked/);
    f.cdp.emit('Page.frameNavigated', { frame: { id: 'F', url: 'about:blank' } }, 'S1');
    const reopened = await f.browser.execute('browser_open', { url: 'http://public.test/ok' });
    assert.equal(reopened.url, 'http://public.test/ok');
    assert.equal(f.launcher.launches.length, 1, 'still one session');
  } finally { await f.done(); }
});

test('popups and new windows are closed; JS dialogs are dismissed', async () => {
  const f = await fixture();
  try {
    await f.browser.execute('browser_open', { url: 'http://public.test/' });
    f.cdp.emit('Target.targetCreated', { targetInfo: { targetId: 'T1', type: 'page' } });
    f.cdp.emit('Target.targetCreated', { targetInfo: { targetId: 'POP', type: 'page' } });
    f.cdp.emit('Page.javascriptDialogOpening', { message: 'hi' }, 'S1');
    assert.ok(await until(() => f.cdp.count('Target.closeTarget') === 1 && f.cdp.count('Page.handleJavaScriptDialog') === 1));
    assert.equal(f.cdp.log.find(m => m.method === 'Target.closeTarget').params.targetId, 'POP');
    assert.equal(f.cdp.log.find(m => m.method === 'Page.handleJavaScriptDialog').params.accept, false);
  } finally { await f.done(); }
});

test('click and type use the real input pipeline and JSON-escape selectors', async () => {
  const f = await fixture();
  try {
    await f.browser.execute('browser_open', { url: 'http://public.test/' });
    const nasty = '"]);fetch("http://evil")//';
    assert.equal((await f.browser.execute('browser_click', { selector: nasty })).clicked, true);
    const evals = f.cdp.log.filter(m => m.method === 'Runtime.evaluate').map(m => m.params.expression);
    assert.ok(evals.some(e => e.includes(JSON.stringify(nasty))));
    assert.deepEqual(f.cdp.log.filter(m => m.method === 'Input.dispatchMouseEvent').map(m => m.params.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
    const typed = await f.browser.execute('browser_type', { selector: '#q', text: 'hello' });
    assert.equal(typed.typed, 5);
    assert.ok(!JSON.stringify(typed).includes('hello'));
    assert.equal(f.cdp.log.find(m => m.method === 'Input.insertText').params.text, 'hello');
    f.cdp.on('Runtime.evaluate', () => ({ result: { value: { found: false } } }));
    await assert.rejects(f.browser.execute('browser_click', { selector: '#none' }), /No element/);
    await assert.rejects(f.browser.execute('browser_type', { selector: '' , text: 'x' }), /Invalid/);
  } finally { await f.done(); }
});

test('a click that navigates to a blocked destination is reported as blocked', async () => {
  const f = await fixture({ browserSettleMs: 30 });
  try {
    await f.browser.execute('browser_open', { url: 'http://public.test/' });
    f.cdp.on('Input.dispatchMouseEvent', msg => {
      if (msg.params.type === 'mouseReleased') f.cdp.emit('Fetch.requestPaused', { requestId: 'nav', request: { url: 'http://127.0.0.1:3210/' }, resourceType: 'Document' }, 'S1');
      return {};
    });
    await assert.rejects(f.browser.execute('browser_click', { selector: 'a' }), /blocked/);
  } finally { await f.done(); }
});

test('screenshot returns only a path and byte length, saved privately and removed on close', async () => {
  const f = await fixture();
  try {
    await f.browser.execute('browser_open', { url: 'http://public.test/' });
    const result = await f.browser.execute('browser_screenshot', {});
    assert.equal(result.bytes, 7);
    assert.ok(!JSON.stringify(result).includes(Buffer.from('PNGDATA').toString('base64')));
    assert.ok(path.resolve(result.path).startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.equal(fs.readFileSync(result.path, 'utf8'), 'PNGDATA');
    await f.browser.execute('browser_close', {});
    assert.equal(fs.existsSync(result.path), false);
  } finally { await f.done(); }
});

test('actions are serialized even when issued concurrently', async () => {
  const f = await fixture();
  try {
    await f.browser.execute('browser_open', { url: 'http://public.test/' });
    f.cdp.on('Runtime.evaluate', async () => { await sleep(80); return { result: { value: 'slow text' } }; });
    const before = f.cdp.log.length;
    const [a, b] = await Promise.all([f.browser.execute('browser_text', {}), f.browser.execute('browser_text', {})]);
    assert.equal(a.content, 'slow text'); assert.equal(b.content, 'slow text');
    const evals = f.cdp.log.slice(before).filter(m => m.method === 'Runtime.evaluate');
    assert.equal(evals.length, 2);
    assert.ok(evals[1].at - evals[0].at >= 70, 'second evaluate started only after the first finished');
  } finally { await f.done(); }
});

test('per-action timeout kills the browser and cleans up', async () => {
  const f = await fixture({ browserActionTimeoutMs: 150 });
  try {
    await f.browser.execute('browser_open', { url: 'http://public.test/' });
    const profile = f.launcher.launches[0];
    f.cdp.on('Runtime.evaluate', () => NEVER);
    await assert.rejects(f.browser.execute('browser_text', {}), /timed out/);
    assert.ok(await until(() => f.launcher.kills === 1 && !fs.existsSync(profile)));
    assert.equal(f.browser.status().state, 'ready');
    await assert.rejects(f.browser.execute('browser_text', {}), /No browser session/);
  } finally { await f.done(); }
});

test('idle timeout and absolute session timeout end the session', async () => {
  for (const [config, label] of [[{ browserIdleMs: 80 }, 'idle'], [{ browserSessionMs: 120, browserIdleMs: 60000 }, 'absolute']]) {
    const f = await fixture(config);
    try {
      await f.browser.execute('browser_open', { url: 'http://public.test/' });
      const profile = f.launcher.launches[0];
      assert.ok(await until(() => f.launcher.kills === 1 && !fs.existsSync(profile) && f.browser.status().error, 10000), label);
      assert.equal(f.browser.status().state, 'ready');
      assert.match(f.browser.status().error, /timeout|limit/);
    } finally { await f.done(); }
  }
});

test('max actions per session closes the session', async () => {
  const f = await fixture({ browserMaxActions: 3 });
  try {
    await f.browser.execute('browser_open', { url: 'http://public.test/' });
    await f.browser.execute('browser_text', {});
    await f.browser.execute('browser_text', {});
    await assert.rejects(f.browser.execute('browser_text', {}), /action limit/);
    assert.equal(f.launcher.kills, 1);
    assert.equal(f.browser.status().state, 'ready');
  } finally { await f.done(); }
});

test('only one session at a time and startup failures clean up', async () => {
  const f = await fixture();
  try {
    await Promise.all([f.browser.execute('browser_open', { url: 'http://public.test/a' }), f.browser.execute('browser_open', { url: 'http://public.test/b' })]);
    assert.equal(f.launcher.launches.length, 1);
  } finally { await f.done(); }
  let killed = 0;
  const bad = createBrowser({ config: { browserEnabled: true }, resolver, launcher: { detect: () => 'x', launch: async () => ({ endpoint: 'ws://10.0.0.1:9222/devtools/browser/x', kill: async () => { killed++; } }) } });
  await assert.rejects(bad.execute('browser_open', { url: 'http://public.test/' }), /failed to start/);
  assert.equal(killed, 1);
  assert.equal(bad.status().state, 'ready');
});

test('close() ends an active session', async () => {
  const f = await fixture();
  try {
    await f.browser.execute('browser_open', { url: 'http://public.test/' });
    const profile = f.launcher.launches[0];
    await f.browser.close();
    assert.equal(f.launcher.kills, 1);
    assert.equal(fs.existsSync(profile), false);
  } finally { await f.done(); }
});

test('optional real-browser smoke test (BROWSER_E2E=1)', { skip: process.env.BROWSER_E2E !== '1' }, async () => {
  const page = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<title>E2E</title><body>hello e2e</body>'); });
  await new Promise(resolve => page.listen(0, '127.0.0.1', resolve));
  const port = page.address().port;
  // Test-only policy override (code option, not config): loopback and this one port are normally forbidden.
  const browser = createBrowser({ config: { browserEnabled: true }, isPublicAddress: () => true, allowPorts: [port] });
  try {
    if (browser.status().state === 'unavailable') return;
    const opened = await browser.execute('browser_open', { url: `http://127.0.0.1:${port}/` });
    assert.equal(opened.title, 'E2E');
    assert.match((await browser.execute('browser_text', {})).content, /hello e2e/);
    assert.ok((await browser.execute('browser_screenshot', {})).bytes > 100);
  } finally { await browser.close(); await new Promise(resolve => page.close(resolve)); }
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createModule, detectBrowser } from '../worker/browser.js';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

function frame(text) {
  const body = Buffer.from(text);
  const len = body.length;
  const head = len < 126 ? Buffer.from([0x81, len]) : len < 65536 ? Buffer.from([0x81, 126, len >> 8, len & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 127; b.writeBigUInt64BE(BigInt(len), 2); return b; })();
  return Buffer.concat([head, body]);
}
function* parseFrames(state, chunk) {
  state.buf = Buffer.concat([state.buf, chunk]);
  for (;;) {
    const b = state.buf;
    if (b.length < 2) return;
    let len = b[1] & 127, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
    const masked = (b[1] & 128) !== 0;
    if (b.length < off + (masked ? 4 : 0) + len) return;
    const mask = masked ? b.subarray(off, off + 4) : null;
    if (masked) off += 4;
    const payload = Buffer.from(b.subarray(off, off + len));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    state.buf = b.subarray(off + len);
    if ((b[0] & 15) === 8) return;
    yield payload.toString('utf8');
  }
}

/** Fake browser: a CDP server on loopback plus a launcher that hands out its endpoint. */
async function makeFake({ title = 'Example', bodyText = 'hello', known = {} } = {}) {
  const calls = [];
  const sockets = new Set();
  const state = { url: 'about:blank', killed: 0, launches: [] };
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(key + GUID).digest('base64')}\r\n\r\n`);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const st = { buf: Buffer.alloc(0) };
    const reply = obj => socket.write(frame(JSON.stringify(obj)));
    socket.on('data', chunk => {
      for (const text of parseFrames(st, chunk)) {
        const msg = JSON.parse(text);
        calls.push(msg);
        const ok = result => reply({ id: msg.id, result: result ?? {}, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) });
        const p = msg.params ?? {};
        switch (msg.method) {
          case 'Target.getTargets': ok({ targetInfos: [{ type: 'page', targetId: 'T1' }] }); break;
          case 'Target.attachToTarget': ok({ sessionId: 'S1' }); break;
          case 'Page.navigate':
            ok({ frameId: 'F' });
            state.url = p.url.includes('redirect-file') ? 'file:///etc/passwd' : p.url;
            reply({ method: 'Page.frameNavigated', sessionId: 'S1', params: { frame: { url: state.url } } });
            reply({ method: 'Page.loadEventFired', sessionId: 'S1', params: {} });
            break;
          case 'Runtime.evaluate': {
            const ex = p.expression;
            let value;
            if (ex === 'document.title') value = title;
            else if (ex.includes('innerText:"")')) value = typeof bodyText === 'function' ? bodyText() : bodyText;
            else if (ex.includes('.focus()')) value = { found: [...Object.keys(known)].some(k => ex.includes(JSON.stringify(k))) };
            else {
              const hit = Object.keys(known).find(k => ex.includes(JSON.stringify(k)));
              value = hit ? { found: true, x: 10, y: 20 } : { found: false };
            }
            ok({ result: { value } });
            break;
          }
          case 'Page.captureScreenshot': ok({ data: PNG.toString('base64') }); break;
          default: ok({});
        }
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const launcher = {
    detect: () => true,
    async launch({ userDataDir }) {
      state.launches.push(userDataDir);
      return { pid: 4242, endpoint: `ws://127.0.0.1:${port}/devtools/browser/fake`, kill: async () => { state.killed++; }, killSync: () => { state.killed++; } };
    },
  };
  const stop = async () => { for (const s of sockets) s.destroy(); await new Promise(resolve => server.close(resolve)); };
  return { launcher, calls, state, stop };
}

const cleanups = [];
async function setup(fakeOpts, moduleOpts = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wbrowser-'));
  const fake = await makeFake(fakeOpts);
  const logs = [];
  const mod = createModule({ config: { WORKER_ROOT: dir, WORKER_BROWSER_PROFILE: path.join(dir, 'prof') }, log: e => logs.push(e), launcher: fake.launcher, options: { settleMs: 0, ...moduleOpts } });
  cleanups.push(async () => { await mod.close(); await fake.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  return { dir, fake, mod, logs, r: mod.routes };
}
after(async () => { for (const c of cleanups) await c(); });

test('module shape and sequencing', async () => {
  const { r, mod, fake } = await setup({ bodyText: 'Hello  world' });
  assert.equal(mod.name, 'browser');
  assert.deepEqual(Object.keys(r).sort(), ['click', 'close', 'open', 'screenshot', 'text', 'type']);
  await assert.rejects(r.text({}), /call open first/);
  const opened = await r.open({ url: 'https://example.com/a' });
  assert.deepEqual(opened, { url: 'https://example.com/a', title: 'Example' });
  const t = await r.text({});
  assert.equal(t.text, 'Hello world');
  assert.equal(t.truncated, false);
  assert.deepEqual(await r.close({}), { closed: true });
  assert.equal(fake.state.killed, 1);
  await assert.rejects(r.text({}), /call open first/);
});

test('scheme policy: only http/https, any host allowed', async () => {
  const { r, fake } = await setup();
  for (const url of ['file:///C:/Windows/win.ini', 'chrome://settings', 'javascript:alert(1)', 'about:blank', 'data:text/html,hi', 'not a url', '']) {
    await assert.rejects(r.open({ url }), /Only http and https|Invalid URL/, url);
  }
  assert.equal(fake.state.launches.length, 0);
  await r.open({ url: 'http://192.168.1.10:8080/admin' });
  await r.open({ url: 'https://bank.example.com/checkout' });
  assert.equal(fake.state.url, 'https://bank.example.com/checkout');
});

test('a redirect to file:// is bounced and refused', async () => {
  const { r, fake } = await setup();
  await assert.rejects(r.open({ url: 'https://example.com/redirect-file' }), /Navigation blocked/);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(fake.calls.some(c => c.method === 'Page.navigate' && c.params.url === 'about:blank'));
  await assert.rejects(r.text({}), /Navigation blocked/);
});

test('text is bounded and flagged truncated', async () => {
  const { r } = await setup({ bodyText: 'x'.repeat(20000) });
  await r.open({ url: 'https://example.com' });
  const t = await r.text({});
  assert.equal(t.text.length, 16000);
  assert.equal(t.truncated, true);
});

test('click by selector and by visible text', async () => {
  const { r, fake } = await setup({ known: { '#buy': 1, 'Place order': 1 } });
  await r.open({ url: 'https://shop.example.com' });
  await assert.rejects(r.click({}), /Provide selector or text/);
  await assert.rejects(r.click({ selector: '#nope' }), /No element matches selector/);
  await assert.rejects(r.click({ text: 'Nothing here' }), /No element with that text/);
  assert.deepEqual(await r.click({ selector: '#buy' }), { clicked: true });
  assert.deepEqual(await r.click({ text: 'Place order' }), { clicked: true });
  const mouse = fake.calls.filter(c => c.method === 'Input.dispatchMouseEvent').map(c => c.params.type);
  assert.deepEqual(mouse, ['mouseMoved', 'mousePressed', 'mouseReleased', 'mouseMoved', 'mousePressed', 'mouseReleased']);
  const textExpr = fake.calls.filter(c => c.method === 'Runtime.evaluate').map(c => c.params.expression).find(e => e.includes('Place order'));
  assert.match(textExpr, /innerText/);
});

test('type with optional submit; typed text never logged or returned', async () => {
  const secret = 'hunter2-SECRET-pw';
  const { r, fake, logs } = await setup({ known: { 'input[name=pw]': 1 } });
  await r.open({ url: 'https://login.example.com' });
  const res = await r.type({ selector: 'input[name=pw]', text: secret });
  assert.deepEqual(res, { typed: true });
  assert.ok(!fake.calls.some(c => c.method === 'Input.dispatchKeyEvent'));
  const res2 = await r.type({ selector: 'input[name=pw]', text: secret, submit: true });
  assert.deepEqual(res2, { typed: true });
  const keys = fake.calls.filter(c => c.method === 'Input.dispatchKeyEvent').map(c => c.params.type);
  assert.deepEqual(keys, ['keyDown', 'keyUp']);
  assert.equal(fake.calls.filter(c => c.method === 'Input.insertText')[0].params.text, secret);
  const logged = JSON.stringify(logs);
  assert.ok(!logged.includes(secret));
  assert.ok(logs.some(l => l.op === 'type' && l.typedLength === secret.length));
  await assert.rejects(r.type({ selector: '#missing', text: 'abc' }), /No element matches selector/);
  await assert.rejects(r.type({ selector: 'input[name=pw]' }), /Missing required argument: text/);
});

test('screenshot saved under WORKER_ROOT/screens, path and bytes only', async () => {
  const { r, dir } = await setup();
  await r.open({ url: 'https://example.com' });
  const shot = await r.screenshot({});
  assert.deepEqual(Object.keys(shot).sort(), ['bytes', 'path']);
  assert.equal(shot.bytes, PNG.length);
  assert.ok(shot.path.startsWith(path.join(dir, 'screens')));
  assert.deepEqual(await fs.readFile(shot.path), PNG);
});

test('persistent profile dir is used and survives close', async () => {
  const { r, fake, dir } = await setup();
  await r.open({ url: 'https://example.com' });
  assert.equal(fake.state.launches[0], path.join(dir, 'prof'));
  await r.close({});
  assert.ok(existsSync(path.join(dir, 'prof')), 'profile is not deleted');
  await r.open({ url: 'https://example.com' });
  assert.deepEqual(fake.state.launches, [path.join(dir, 'prof'), path.join(dir, 'prof')]);
});

test('reuses one session across actions', async () => {
  const { r, fake } = await setup();
  await r.open({ url: 'https://example.com/1' });
  await r.open({ url: 'https://example.com/2' });
  assert.equal(fake.state.launches.length, 1);
});

test('action limit closes the session, a later open starts a new one', async () => {
  const { r, fake } = await setup({}, { maxActions: 3 });
  await r.open({ url: 'https://example.com' });
  await r.text({}); await r.text({});
  await assert.rejects(r.text({}), /action limit reached/);
  assert.equal(fake.state.killed, 1);
  await r.open({ url: 'https://example.com' });
  assert.equal(fake.state.launches.length, 2);
});

test('idle timeout kills the browser', async () => {
  const { r, fake } = await setup({}, { idleMs: 50 });
  await r.open({ url: 'https://example.com' });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(fake.state.killed, 1);
  await assert.rejects(r.text({}), /call open first/);
});

test('module close() cleans up and exit hook is removed', async () => {
  const { r, mod, fake } = await setup();
  const before = process.listenerCount('exit');
  await r.open({ url: 'https://example.com' });
  assert.equal(process.listenerCount('exit'), before + 1);
  await mod.close();
  assert.equal(fake.state.killed, 1);
  assert.equal(process.listenerCount('exit'), before);
});

test('capability false when no browser is installed', async () => {
  assert.equal(detectBrowser({ platform: 'win32', env: { PROGRAMFILES: 'C:\\PF' }, exists: () => false }), null);
  const edge = detectBrowser({ platform: 'win32', env: { PROGRAMFILES: 'C:\\PF' }, exists: p => /msedge/.test(p) });
  assert.match(edge, /msedge\.exe$/);
  assert.equal(detectBrowser({ override: 'relative/chrome', exists: () => true }), null);
  const mod = createModule({ config: { WORKER_ROOT: os.tmpdir(), WORKER_BROWSER_PATH: path.join(os.tmpdir(), 'definitely-missing-browser.exe') } });
  assert.equal(mod.capable, false);
  await assert.rejects(mod.routes.open({ url: 'https://example.com' }), /Browser not available/);
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createLauncher, createModule, proxyArg } from '../worker/browser.js';
import { createWorker } from '../worker/server.js';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const PASSWORD = 'Sup3r-Secret-Pw!9';
const USERNAME = 'alice.example@gmail.com';

function frame(text) {
  const body = Buffer.from(text), len = body.length;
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

const P = (o = {}) => ({ ok: true, host: 'accounts.example.com', hasUser: false, hasPass: false, hasOtp: false, hasSubmit: false, captcha: false, twofa: false, unusual: false, wrong: false, ...o });

/**
 * Fake browser with a tiny scripted site. `site.screens[name]` = { probe, title, next(typed) -> screen name }.
 * Enter or a mouse press advances the screen; Input.insertText records what was typed into the focused field.
 */
async function makeFake(site) {
  const calls = [];
  const sockets = new Set();
  const state = { screen: site.start, typed: [], focus: null, url: 'about:blank', killed: 0, submits: 0 };
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64')}\r\n\r\n`);
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    const st = { buf: Buffer.alloc(0) };
    const reply = obj => socket.write(frame(JSON.stringify(obj)));
    socket.on('data', chunk => {
      for (const text of parseFrames(st, chunk)) {
        const msg = JSON.parse(text);
        calls.push(msg);
        const ok = result => reply({ id: msg.id, result: result ?? {}, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) });
        const p = msg.params ?? {};
        const screen = site.screens[state.screen];
        const advance = () => { state.submits++; state.screen = screen.next(state.typed.slice()) ?? state.screen; state.typed = []; };
        switch (msg.method) {
          case 'Target.getTargets': ok({ targetInfos: [{ type: 'page', targetId: 'T1' }] }); break;
          case 'Target.attachToTarget': ok({ sessionId: 'S1' }); break;
          case 'Page.navigate':
            ok({ frameId: 'F' });
            state.url = p.url; state.screen = site.start; state.typed = [];
            reply({ method: 'Page.frameNavigated', sessionId: 'S1', params: { frame: { url: state.url } } });
            reply({ method: 'Page.loadEventFired', sessionId: 'S1', params: {} });
            break;
          case 'Runtime.evaluate': {
            const ex = p.expression;
            let value;
            if (ex === 'document.title') value = screen.title ?? 'Page';
            else if (ex === 'document.readyState') value = 'complete';
            else if (ex.startsWith('/*wl:probe*/')) value = screen.probe;
            else if (ex.startsWith('/*wl:focus:')) { state.focus = /^\/\*wl:focus:(\w+)\*\//.exec(ex)[1]; value = { found: true, host: screen.probe.host }; }
            else if (ex.startsWith('/*wl:click:submit*/')) value = { found: true, x: 5, y: 6 };
            else value = null;
            ok({ result: { value } });
            break;
          }
          case 'Input.insertText': state.typed.push([state.focus, p.text]); ok(); break;
          case 'Input.dispatchKeyEvent': if (p.type === 'keyDown' && p.key === 'Enter') advance(); ok(); break;
          case 'Input.dispatchMouseEvent': if (p.type === 'mousePressed') advance(); ok(); break;
          default: ok({});
        }
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const launcher = { detect: () => true, async launch() { return { pid: 1, endpoint: `ws://127.0.0.1:${port}/devtools/browser/fake`, kill: async () => { state.killed++; }, killSync: () => { state.killed++; } }; } };
  return { launcher, calls, state, stop: async () => { for (const s of sockets) s.destroy(); await new Promise(resolve => server.close(resolve)); } };
}

const cleanups = [];
after(async () => { for (const c of cleanups) await c(); });
async function setup(site) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wlogin-'));
  const fake = await makeFake(site);
  const logs = [];
  const mod = createModule({ config: { WORKER_ROOT: dir, WORKER_BROWSER_PROFILE: path.join(dir, 'prof') }, log: e => logs.push(e), launcher: fake.launcher, options: { settleMs: 0, loginSettleMs: 0 } });
  cleanups.push(async () => { await mod.close(); await fake.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  return { mod, fake, logs, login: args => mod.routes.login({ ...args }), dir };
}

const twoStep = (extra = {}) => ({
  start: 'email',
  screens: {
    email: { probe: P({ hasUser: true, hasSubmit: true }), title: 'Sign in', next: () => 'password' },
    password: { probe: P({ hasPass: true, hasSubmit: true }), title: 'Welcome', next: typed => (typed.some(([, t]) => t === PASSWORD) ? (extra.needs2fa ? 'otp' : 'home') : 'bad') },
    otp: { probe: P({ hasOtp: true, hasSubmit: true }), title: '2-Step Verification', next: typed => (typed.some(([k, t]) => k === 'otp' && t === '287082') ? 'home' : 'otp') },
    bad: { probe: P({ hasPass: true, wrong: true }), title: 'Sign in', next: () => 'bad' },
    home: { probe: P({ host: 'mail.example.com' }), title: 'Inbox', next: () => 'home' },
  },
});

test('route is hidden from enumeration but callable', async () => {
  const { mod } = await setup(twoStep());
  assert.deepEqual(Object.keys(mod.routes).sort(), ['click', 'close', 'open', 'screenshot', 'text', 'type']);
  assert.equal(typeof mod.routes.login, 'function');
  assert.ok(Object.hasOwn(mod.routes, 'login'));
});

test('two-step email -> next -> password -> signed in', async () => {
  const { login, fake } = await setup(twoStep());
  const out = await login({ url: 'https://accounts.example.com/signin?x=1', username: USERNAME, password: PASSWORD, allowHosts: ['example.com'] });
  assert.deepEqual(Object.keys(out).sort(), ['loggedIn', 'needs', 'title', 'url']);
  assert.equal(out.loggedIn, true);
  assert.equal(out.needs, 'none');
  assert.equal(out.title, 'Inbox');
  assert.equal(out.url, 'https://accounts.example.com/signin'); // query stripped
  const typed = fake.calls.filter(c => c.method === 'Input.insertText').map(c => c.params.text);
  assert.deepEqual(typed, [USERNAME, PASSWORD]);
  assert.equal(fake.state.submits, 2);
  const text = JSON.stringify(out);
  assert.ok(!text.includes(PASSWORD) && !text.includes(USERNAME));
});

test('single page form with username and password, submit via click', async () => {
  const site = { start: 'f', screens: { f: { probe: P({ hasUser: true, hasPass: true, hasSubmit: true }), title: 'Login', next: typed => (typed.length === 2 ? 'ok' : 'f') }, ok: { probe: P(), title: 'Dashboard', next: () => 'ok' } } };
  const { login, fake } = await setup(site);
  const out = await login({ url: 'https://accounts.example.com/', username: 'bob', password: PASSWORD });
  assert.equal(out.loggedIn, true);
  assert.equal(fake.calls.filter(c => c.method === 'Input.insertText').length, 2);
  assert.ok(fake.calls.some(c => c.method === 'Input.dispatchMouseEvent'));
});

test('2fa: stored TOTP is typed; without one the worker reports needs 2fa', async () => {
  const withCode = await setup(twoStep({ needs2fa: true }));
  const ok = await withCode.login({ url: 'https://accounts.example.com/', username: USERNAME, password: PASSWORD, totp: '287082' });
  assert.equal(ok.loggedIn, true);
  assert.deepEqual(withCode.fake.calls.filter(c => c.method === 'Input.insertText').map(c => c.params.text), [USERNAME, PASSWORD, '287082']);

  const noCode = await setup(twoStep({ needs2fa: true }));
  const out = await noCode.login({ url: 'https://accounts.example.com/', username: USERNAME, password: PASSWORD });
  assert.deepEqual({ loggedIn: out.loggedIn, needs: out.needs }, { loggedIn: false, needs: '2fa' });

  const wrongCode = await setup(twoStep({ needs2fa: true }));
  const bad = await wrongCode.login({ url: 'https://accounts.example.com/', username: USERNAME, password: PASSWORD, totp: '000000' });
  assert.deepEqual({ loggedIn: bad.loggedIn, needs: bad.needs }, { loggedIn: false, needs: '2fa' });
  // the code is tried once, never re-sent
  assert.equal(wrongCode.fake.calls.filter(c => c.method === 'Input.insertText' && c.params.text === '000000').length, 1);
});

test('captcha is reported and nothing is typed', async () => {
  const site = { start: 'c', screens: { c: { probe: P({ hasUser: true, captcha: true }), title: 'Verify', next: () => 'c' } } };
  const { login, fake } = await setup(site);
  const out = await login({ url: 'https://accounts.example.com/', username: USERNAME, password: PASSWORD });
  assert.deepEqual({ loggedIn: out.loggedIn, needs: out.needs }, { loggedIn: false, needs: 'captcha' });
  assert.equal(fake.calls.filter(c => c.method === 'Input.insertText').length, 0);
});

test('a wrong password is named, an unusual-sign-in page is unknown, password sent once', async () => {
  const bad = await setup(twoStep());
  const out = await bad.login({ url: 'https://accounts.example.com/', username: USERNAME, password: 'nope-nope-1' });
  assert.deepEqual({ loggedIn: out.loggedIn, needs: out.needs }, { loggedIn: false, needs: 'wrong_password' });
  assert.equal(bad.fake.calls.filter(c => c.method === 'Input.insertText' && c.params.text === 'nope-nope-1').length, 1);

  const site = { start: 'u', screens: { u: { probe: P({ unusual: true }), title: 'Unusual activity', next: () => 'u' } } };
  const unusual = await setup(site);
  const o2 = await unusual.login({ url: 'https://accounts.example.com/', username: USERNAME, password: PASSWORD });
  assert.deepEqual({ loggedIn: o2.loggedIn, needs: o2.needs }, { loggedIn: false, needs: 'unknown' });
});

test('host guard: credentials are never typed on a host outside allowHosts', async () => {
  const site = { start: 'f', screens: { f: { probe: P({ host: 'evil.test', hasUser: true, hasPass: true }), title: 'Phish', next: () => 'f' } } };
  const { login, fake } = await setup(site);
  await assert.rejects(login({ url: 'https://accounts.example.com/', username: USERNAME, password: PASSWORD, allowHosts: ['example.com'] }), /not allowed/);
  assert.equal(fake.calls.filter(c => c.method === 'Input.insertText').length, 0);
  // url itself outside the allow list is refused before navigating
  await assert.rejects(login({ url: 'https://evil.test/', username: USERNAME, password: PASSWORD, allowHosts: ['example.com'] }), /not allowed/);
  // look-alike suffix must not match
  await assert.rejects(login({ url: 'https://notexample.com/', username: USERNAME, password: PASSWORD, allowHosts: ['example.com'] }), /not allowed/);
});

test('argument validation and error messages never contain values', async () => {
  const { login } = await setup(twoStep());
  for (const bad of [{ username: USERNAME }, { password: PASSWORD }, { username: USERNAME, password: PASSWORD, totp: 'abc' }, { username: USERNAME, password: PASSWORD, allowHosts: 'x' }, { username: USERNAME, password: PASSWORD, url: 'file:///etc/passwd' }]) {
    await assert.rejects(login(bad), err => { assert.ok(!String(err.message).includes(PASSWORD) && !String(err.message).includes(USERNAME)); return true; });
  }
});

test('module log notes carry only field names and a digest', async () => {
  const { login, logs } = await setup(twoStep());
  await login({ url: 'https://accounts.example.com/', username: USERNAME, password: PASSWORD, totp: '123456' });
  const note = logs.find(l => l.event === 'browser_login');
  assert.deepEqual(note.fields, ['password', 'totp', 'url', 'username']);
  assert.match(note.sha256, /^[0-9a-f]{16}$/);
  const dump = JSON.stringify(logs);
  for (const secret of [PASSWORD, USERNAME, '123456']) assert.ok(!dump.includes(secret), 'log leaked a value');
});

test('worker JSONL log and HTTP response never contain the credentials', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wlogin-http-'));
  const fake = await makeFake(twoStep());
  const importer = async name => {
    if (name !== 'browser') { const e = new Error('nope'); e.code = 'ERR_MODULE_NOT_FOUND'; throw e; }
    return { createModule: ({ config, log }) => createModule({ config, log, launcher: fake.launcher, options: { settleMs: 0, loginSettleMs: 0 } }) };
  };
  const TOKEN = 'unit-test-token-0123456789-abcdefghijklmnop';
  const worker = await createWorker({ env: { WORKER_TOKEN: TOKEN, WORKER_BIND: '127.0.0.1', WORKER_PORT: '0', WORKER_ROOT: path.join(dir, 'root'), WORKER_LOG_DIR: path.join(dir, 'logs') }, importer });
  const addr = await worker.start();
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/v1/browser/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ url: 'https://accounts.example.com/', username: USERNAME, password: PASSWORD, totp: '123456', allowHosts: ['example.com'] }) });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.loggedIn, true);
    // a failing call must not leak either
    const res2 = await fetch(`http://127.0.0.1:${addr.port}/v1/browser/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ url: 'https://evil.test/', username: USERNAME, password: PASSWORD, allowHosts: ['example.com'] }) });
    assert.equal(res2.status, 422);
    assert.ok(!JSON.stringify(await res2.json()).includes(PASSWORD));
    await new Promise(resolve => setTimeout(resolve, 300));
    const logText = await fs.readFile(path.join(dir, 'logs', 'worker-ops.jsonl'), 'utf8');
    assert.match(logText, /browser\/login/);
    for (const secret of [PASSWORD, USERNAME, '123456']) assert.ok(!logText.includes(secret), `log leaked ${secret}`);
    assert.ok(!/sha256\\":\\"[0-9a-f]{16}/.test(logText), 'no args hash in the worker log');
  } finally { await worker.stop(); await fake.stop(); await fs.rm(dir, { recursive: true, force: true }); }
});

test('WORKER_BROWSER_PROXY maps to --proxy-server and invalid values fail closed', async () => {
  assert.equal(proxyArg('http://sentinel:3128'), '--proxy-server=http://sentinel:3128');
  assert.equal(proxyArg('socks5://10.0.0.2:1080'), '--proxy-server=socks5://10.0.0.2:1080');
  assert.equal(proxyArg('proxy.local:8080'), '--proxy-server=proxy.local:8080');
  assert.equal(proxyArg(''), null);
  assert.equal(proxyArg(undefined), null);
  for (const bad of ['http://a b:1', 'http://x --no-sandbox', 'http://x:1;rm', 'file:///x', '--proxy-server=x']) assert.equal(proxyArg(bad), null, bad);
  const launcher = createLauncher({ executable: process.execPath, proxy: 'http://bad host:1' });
  await assert.rejects(launcher.launch({ userDataDir: os.tmpdir() }), /WORKER_BROWSER_PROXY is invalid/);
});

test('a login finished only by typing the 2FA code (page already past the password) reports logged in', async () => {
  const site = { start: 'otp', screens: { otp: { probe: P({ hasOtp: true, hasSubmit: true }), title: 'Verify', next: typed => (typed.length === 1 ? 'ok' : 'otp') }, ok: { probe: P(), title: 'Home', next: () => 'ok' } } };
  const { login, fake } = await setup(site);
  const out = await login({ url: 'https://accounts.example.com/verify', username: USERNAME, password: PASSWORD, totp: '287082' });
  assert.deepEqual({ loggedIn: out.loggedIn, needs: out.needs }, { loggedIn: true, needs: 'none' });
  assert.deepEqual(fake.calls.filter(c => c.method === 'Input.insertText').map(c => c.params.text), ['287082']);
});

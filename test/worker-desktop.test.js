import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createModule, parseKeys, normalizeText, chunkText, encodeCommand, powershellArgs,
  createPowerShellRunner, clickScript, keyScript,
} from '../worker/desktop.js';
import { EventEmitter } from 'node:events';

function fake(replies = null) {
  const calls = [];
  const run = async (script, opts) => {
    calls.push({ script, opts });
    const r = typeof replies === "function" ? replies(script, calls.length) : replies;
    return r ?? { stdout: JSON.stringify({ ok: true }), stderr: '', exitCode: 0 };
  };
  return { run, calls };
}
const make = (f, extra = {}) => createModule({ config: { root: 'C:\\wk', platform: 'win32', ...extra }, run: f.run, log: extra.log });
const okJson = (o) => ({ stdout: JSON.stringify({ ok: true, ...o }) + '\r\n', stderr: '', exitCode: 0 });

test('module shape and capability', () => {
  const m = make(fake());
  assert.equal(m.name, 'desktop');
  assert.equal(m.capability, true);
  assert.deepEqual(Object.keys(m.routes).sort(), ['click', 'key', 'screenshot', 'scroll', 'type', 'ui_tree']);
});

test('capability off on non-Windows and no script runs', async () => {
  const f = fake();
  const m = createModule({ config: { platform: 'linux' }, run: f.run });
  assert.equal(m.capability, false);
  for (const [op, args] of Object.entries({ screenshot: {}, ui_tree: {}, click: { x: 1, y: 1 }, type: { text: 'a' }, key: { keys: 'enter' }, scroll: { x: 1, y: 1, dy: 1 } })) {
    await assert.rejects(m.routes[op](args), (e) => e.status === 501);
  }
  assert.equal(f.calls.length, 0);
});

test('encoding is UTF-16LE base64 with safe flags', () => {
  const s = "Write-Output 'héllo ☃'";
  assert.equal(Buffer.from(encodeCommand(s), 'base64').toString('utf16le'), s);
  const a = powershellArgs(s);
  assert.deepEqual(a.slice(0, 2), ['-NoProfile', '-NonInteractive']);
  assert.ok(a.includes('-EncodedCommand'));
});

test('screenshot script and result', async () => {
  const f = fake(() => okJson({ path: 'C:\\wk\\screens\\x.png', width: 1920, height: 1080, bytes: 1234 }));
  const r = await make(f).routes.screenshot();
  assert.deepEqual(r, { path: 'C:\\wk\\screens\\x.png', width: 1920, height: 1080, bytes: 1234 });
  const s = f.calls[0].script;
  assert.match(s, /CopyFromScreen/);
  assert.match(s, /ImageFormat\]::Png/);
  assert.match(s, /InitDpi/);
  assert.match(s, /C:\\wk\\screens\\desktop-\d+-[0-9a-f]{6}\.png/);
});

test('ui_tree script, defaults, clamping, truncation', async () => {
  const f = fake(() => okJson({ text: 'x'.repeat(500), truncated: false }));
  const m = make(f);
  const r = await m.routes.ui_tree({ depth: 99, maxChars: 300 });
  assert.equal(r.text.length, 300);
  assert.equal(r.truncated, true);
  assert.match(f.calls[0].script, /\$maxDepth = 12/);
  assert.match(f.calls[0].script, /\$maxChars = 300/);
  assert.match(f.calls[0].script, /IsPassword/);
  assert.match(f.calls[0].script, /AutomationElement\]::FromHandle/);
  await m.routes.ui_tree({});
  assert.match(f.calls[1].script, /\$maxDepth = 4/);
  assert.match(f.calls[1].script, /\$maxChars = 8000/);
  await assert.rejects(m.routes.ui_tree({ depth: 'deep' }), (e) => e.status === 400);
});

test('click: button, double, rounding, validation', async () => {
  const f = fake();
  const m = make(f);
  assert.deepEqual(await m.routes.click({ x: 10.4, y: 20.6 }), { clicked: true });
  assert.match(f.calls[0].script, /\$x = 10\n\$y = 21/);
  assert.match(f.calls[0].script, /Mouse\(2, 0\)/);
  assert.match(f.calls[0].script, /\$i -lt 1;/);
  await m.routes.click({ x: 1, y: 1, button: 'RIGHT', double: true });
  assert.match(f.calls[1].script, /Mouse\(8, 0\)/);
  assert.match(f.calls[1].script, /\$i -lt 2;/);
  await assert.rejects(m.routes.click({ x: 1, y: 1, button: 'back' }), (e) => e.status === 400);
  await assert.rejects(m.routes.click({ x: '1', y: 1 }), (e) => e.status === 400);
  await assert.rejects(m.routes.click({ x: NaN, y: 1 }), (e) => e.status === 400);
  await assert.rejects(m.routes.click({ x: 1e9, y: 1 }), (e) => e.status === 400);
  assert.equal(f.calls.length, 2);
});

test('bounds are enforced in the script and its error maps to 400', async () => {
  assert.match(clickScript(5, 5, 'left', false), /OUT_OF_BOUNDS/);
  assert.match(clickScript(5, 5, 'left', false), /PrimaryScreen\.Bounds/);
  const f = fake(() => ({ stdout: JSON.stringify({ ok: false, message: 'OUT_OF_BOUNDS: point 5000,5 is outside the screen' }), exitCode: 1 }));
  await assert.rejects(make(f).routes.click({ x: 5000, y: 5 }), (e) => e.status === 400 && /OUT_OF_BOUNDS/.test(e.message));
});

test('scroll: sign, zero, limits', async () => {
  const f = fake();
  const m = make(f);
  await m.routes.scroll({ x: 5, y: 6, dy: 3 });
  assert.match(f.calls[0].script, /Mouse\(2048, -360\)/);
  await m.routes.scroll({ x: 5, y: 6, dy: -2 });
  assert.match(f.calls[1].script, /Mouse\(2048, 240\)/);
  await assert.rejects(m.routes.scroll({ x: 5, y: 6, dy: 0 }), (e) => e.status === 400);
  await assert.rejects(m.routes.scroll({ x: 5, y: 6, dy: 101 }), (e) => e.status === 400);
  await assert.rejects(m.routes.scroll({ x: 5, y: 6 }), (e) => e.status === 400);
});

test('key chord parsing', () => {
  assert.deepEqual(parseKeys('ctrl+shift+t'), [[{ vk: 0x11, ext: false }, { vk: 0x10, ext: false }, { vk: 0x54, ext: false }]]);
  assert.deepEqual(parseKeys('ALT+F4')[0].map((k) => k.vk), [0x12, 0x73]);
  assert.deepEqual(parseKeys('win+r')[0].map((k) => k.vk), [0x5b, 0x52]);
  assert.deepEqual(parseKeys('enter'), [[{ vk: 13, ext: false }]]);
  assert.deepEqual(parseKeys('ctrl+l enter').length, 2);
  assert.equal(parseKeys('down')[0][0].ext, true);
  assert.deepEqual(parseKeys('win')[0].map((k) => k.vk), [0x5b]);
  assert.deepEqual(parseKeys('ctrl+ctrl+a')[0].length, 2);
  assert.deepEqual(parseKeys('ctrl+plus')[0].map((k) => k.vk), [0x11, 0xbb]);
  assert.deepEqual(parseKeys('f12')[0][0].vk, 0x7b);
});

test('key parsing rejects unknown and malformed input', () => {
  for (const bad of ['', '   ', 'ctrl+', '+a', 'ctrl++a', 'hyper+a', 'ctrl+foo', 'f25', 'f0', 'a;b', "a'; calc; '", 'ctrl+$(x)', 'a'.repeat(300), 5, null, 'a b c d e f g h i j k']) {
    assert.throws(() => parseKeys(bad), (e) => e.status === 400, String(bad).slice(0, 20));
  }
});

test('key script presses in order and releases in finally', async () => {
  const f = fake();
  await make(f).routes.key({ keys: 'ctrl+shift+t' });
  const s = f.calls[0].script;
  assert.match(s, /\$spec = '17:0,16:0,84:0'/);
  assert.match(s, /finally/);
  assert.match(keyScript(parseKeys('left')), /'37:1'/);
  await assert.rejects(make(f).routes.key({ keys: 'ctrl+bogus' }), (e) => e.status === 400);
  assert.equal(f.calls.length, 1);
});

test('type: text goes base64, never raw, never logged', async () => {
  const logged = [];
  const f = fake();
  const secret = "pa$$w0rd {ENTER} ' \" `n ☃ 😀\nline2\ttab";
  const m = make(f, { log: (e) => logged.push(e) });
  assert.deepEqual(await m.routes.type({ text: secret }), { typed: true });
  const s = f.calls[0].script;
  assert.ok(!s.includes('pa$$w0rd'));
  const b64 = /FromBase64String\('([^']+)'\)/.exec(s)[1];
  assert.equal(Buffer.from(b64, 'base64').toString('utf8'), secret);
  assert.match(s, /Uni\(\$ch/);
  assert.equal(logged.length, 1);
  assert.deepEqual(logged[0], { op: 'desktop.type', length: secret.length });
  assert.ok(!JSON.stringify(logged).includes('pa$$'));
});

test('type: normalization, limits, chunking', async () => {
  assert.equal(normalizeText('a\r\nb\rc'), 'a\nb\nc');
  assert.throws(() => normalizeText(''), (e) => e.status === 400);
  assert.throws(() => normalizeText(5), (e) => e.status === 400);
  assert.throws(() => normalizeText('a\u0000b'), (e) => e.status === 400);
  assert.throws(() => normalizeText('a\u001bb'), (e) => e.status === 400);
  assert.throws(() => normalizeText('x'.repeat(20001)), (e) => e.status === 400);
  const chunks = chunkText('😀'.repeat(5), 2);
  assert.deepEqual(chunks, ['😀😀', '😀😀', '😀']);
  const f = fake();
  await make(f).routes.type({ text: 'y'.repeat(2000) });
  assert.equal(f.calls.length, 3);
  await assert.rejects(make(f).routes.type({}), (e) => e.status === 400);
});

test('generated scripts are single-quote safe for paths', async () => {
  const f = fake(() => okJson({ path: 'x', width: 1, height: 1, bytes: 1 }));
  const m = createModule({ config: { root: "C:\\o'brien", platform: 'win32' }, run: f.run });
  await m.routes.screenshot();
  assert.match(f.calls[0].script, /C:\\o''brien\\screens/);
  const bad = createModule({ config: { root: 'C:\\a\nb', platform: 'win32' }, run: f.run });
  await assert.rejects(bad.routes.screenshot(), (e) => e.status === 400);
});

test('error mapping: runner throws, non-JSON output, exit code, foreground, string output', async () => {
  const m1 = make({ run: async () => { throw new Error('boom'); } });
  await assert.rejects(m1.routes.click({ x: 1, y: 1 }), (e) => e.status === 500 && /boom/.test(e.message));
  const m2 = make(fake(() => ({ stdout: 'garbage', stderr: 'Add-Type : broke', exitCode: 1 })));
  await assert.rejects(m2.routes.key({ keys: 'enter' }), (e) => e.status === 500 && /exit 1/.test(e.message));
  const m3 = make(fake(() => ({ stdout: JSON.stringify({ ok: false, message: 'NO_FOREGROUND: no foreground window' }), exitCode: 1 })));
  await assert.rejects(m3.routes.ui_tree({}), (e) => e.status === 409);
  const m4 = make(fake(() => '{"ok":true}'));
  assert.deepEqual(await m4.routes.key({ keys: 'enter' }), { pressed: true });
  const m5 = make(fake(() => ({ stdout: '{"ok":true}', exitCode: 3 })));
  await assert.rejects(m5.routes.key({ keys: 'enter' }), (e) => e.status === 500);
  const m6 = make(fake(() => ({ stdout: 'WARNING: noise\r\n{"ok":true}\r\n', exitCode: 0 })));
  assert.deepEqual(await m6.routes.key({ keys: 'enter' }), { pressed: true });
});

test('timeouts: runner flag and hung runner both give 504', async () => {
  const m1 = make(fake(() => ({ stdout: '', stderr: '', exitCode: null, timedOut: true })));
  await assert.rejects(m1.routes.key({ keys: 'enter' }), (e) => e.status === 504);
  const m2 = createModule({ config: { platform: 'win32', desktopTimeoutMs: 20 }, run: () => new Promise(() => {}) });
  const t0 = Date.now();
  await assert.rejects(m2.routes.key({ keys: 'enter' }), (e) => e.status === 504);
  assert.ok(Date.now() - t0 < 5000);
});

test('runner passes the timeout option', async () => {
  const f = fake();
  await make(f, { desktopTimeoutMs: 1234 }).routes.key({ keys: 'enter' });
  assert.equal(f.calls[0].opts.timeoutMs, 1234);
});

test('default runner: spawn args, utf8 output, timeout kill', async () => {
  let seen;
  const mk = (behave) => (exe, args, opts) => {
    seen = { exe, args, opts };
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.killed = false;
    c.kill = () => { c.killed = true; setImmediate(() => c.emit('close', null)); };
    behave(c);
    return c;
  };
  const run = createPowerShellRunner({ spawnImpl: mk((c) => setImmediate(() => {
    c.stdout.emit('data', Buffer.from('{"ok":true,"t":"☃"}'));
    c.emit('close', 0);
  })) });
  const r = await run('Write-Output 1', { timeoutMs: 1000 });
  assert.equal(r.stdout, '{"ok":true,"t":"☃"}');
  assert.equal(seen.exe, 'powershell.exe');
  assert.deepEqual(seen.args.slice(0, 2), ['-NoProfile', '-NonInteractive']);
  assert.equal(seen.opts.windowsHide, true);
  const hung = createPowerShellRunner({ spawnImpl: mk(() => {}) });
  const r2 = await hung('x', { timeoutMs: 15 });
  assert.equal(r2.timedOut, true);
  const bad = createPowerShellRunner({ spawnImpl: () => { throw new Error('ENOENT'); } });
  await assert.rejects(bad('x'), (e) => e.status === 500);
});

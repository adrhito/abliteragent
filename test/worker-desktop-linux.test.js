import test from 'node:test';
import assert from 'node:assert/strict';
import { createModule } from '../worker/desktop.js';
import { parseLinuxKeys, createExecRunner } from '../worker/desktop-linux.js';

const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });

function fake(handler) {
  const calls = [];
  const execFile = async (bin, args, opts) => {
    calls.push({ bin, args, opts });
    if (handler) {
      const r = await handler(bin, args, calls.length);
      if (r !== undefined) return r;
    }
    if (bin === 'xdotool' && args[0] === 'getdisplaygeometry') return ok('1280 720\n');
    return ok();
  };
  return { execFile, calls };
}
const fakeFs = (size = 1234) => ({ mkdir: async () => {}, stat: async () => ({ size }) });
const make = (f, extra = {}) => createModule({
  config: { root: '/wk', platform: 'linux', ...extra }, execFile: f.execFile, fs: fakeFs(), platform: 'linux',
});
const status = (code) => (e) => e.status === code;

test('linux module is supported and exposes the same routes', () => {
  const m = make(fake());
  assert.equal(m.name, 'desktop');
  assert.equal(m.capability, true);
  assert.deepEqual(Object.keys(m.routes).sort(), ['click', 'key', 'screenshot', 'scroll', 'type', 'ui_tree']);
});

test('screenshot uses scrot, saves under root/screens, returns shape', async () => {
  const f = fake();
  const r = await make(f).routes.screenshot();
  const scrot = f.calls.find((c) => c.bin === 'scrot');
  assert.ok(scrot);
  assert.equal(scrot.args[0], '--overwrite');
  assert.match(scrot.args[1], /^\/wk\/screens\/desktop-\d+-[0-9a-f]{6}\.png$/);
  assert.deepEqual(Object.keys(r).sort(), ['bytes', 'height', 'path', 'width']);
  assert.equal(r.path, scrot.args[1]);
  assert.equal(r.width, 1280);
  assert.equal(r.height, 720);
  assert.equal(r.bytes, 1234);
  assert.equal(scrot.opts.env.DISPLAY, process.env.DISPLAY || ':99');
});

test('screenshot falls back to ImageMagick import when scrot is missing', async () => {
  const f = fake((bin) => { if (bin === 'scrot') { const e = new Error('nope'); e.code = 'ENOENT'; throw e; } });
  const r = await make(f).routes.screenshot();
  const imp = f.calls.find((c) => c.bin === 'import');
  assert.deepEqual(imp.args.slice(0, 2), ['-window', 'root']);
  assert.equal(r.path, imp.args[2]);
});

test('missing binaries map to a clear 501', async () => {
  const enoent = () => { const e = new Error('spawn xdotool ENOENT'); e.code = 'ENOENT'; throw e; };
  const m = make(fake(enoent));
  await assert.rejects(m.routes.click({ x: 1, y: 1 }), (e) => e.status === 501 && /'xdotool' is not installed/.test(e.message));
  await assert.rejects(m.routes.type({ text: 'a' }), status(501));
  await assert.rejects(m.routes.key({ keys: 'enter' }), status(501));
  const none = make(fake((bin) => { if (bin !== 'xdotool') enoent(); }));
  await assert.rejects(none.routes.screenshot(), (e) => e.status === 501 && /scrot/.test(e.message) && /import/.test(e.message));
});

test('non-zero exit and no display are mapped', async () => {
  const bad = make(fake((bin, args) => (args[0] === 'getdisplaygeometry' ? undefined : { stdout: '', stderr: 'boom', exitCode: 1 })));
  await assert.rejects(bad.routes.key({ keys: 'enter' }), (e) => e.status === 500 && /xdotool failed \(exit 1\): boom/.test(e.message));
  const nodisp = make(fake(() => ({ stdout: '', stderr: "Error: Can't open display: :99", exitCode: 1 })));
  await assert.rejects(nodisp.routes.click({ x: 1, y: 1 }), (e) => e.status === 503 && /Xvfb/.test(e.message));
  const to = make(fake(() => ({ stdout: '', stderr: '', exitCode: null, timedOut: true })));
  await assert.rejects(to.routes.key({ keys: 'enter' }), status(504));
});

test('click builds an argv array with numeric coordinates', async () => {
  const f = fake();
  const m = make(f);
  assert.deepEqual(await m.routes.click({ x: 10.4, y: 20.6 }), { clicked: true });
  assert.deepEqual(f.calls.at(-1).args, ['mousemove', '--sync', '10', '21', 'click', '1']);
  await m.routes.click({ x: 5, y: 6, button: 'RIGHT', double: true });
  assert.deepEqual(f.calls.at(-1).args, ['mousemove', '--sync', '5', '6', 'click', '--repeat', '2', '--delay', '60', '3']);
  await m.routes.click({ x: 0, y: 0, button: 'middle' });
  assert.equal(f.calls.at(-1).args.at(-1), '2');
});

test('click and scroll reject bad coordinates before any mouse command', async () => {
  const f = fake();
  const m = make(f);
  for (const bad of [-1, NaN, Infinity, '5', null, undefined, '1; rm -rf /', 1e9]) {
    await assert.rejects(m.routes.click({ x: bad, y: 1 }), status(400));
    await assert.rejects(m.routes.scroll({ x: 1, y: bad, dy: 1 }), status(400));
  }
  await assert.rejects(m.routes.click({ x: -5, y: 3 }), (e) => e.status === 400 && /OUT_OF_BOUNDS/.test(e.message));
  await assert.rejects(m.routes.click({ x: 1280, y: 3 }), (e) => e.status === 400 && /OUT_OF_BOUNDS/.test(e.message));
  await assert.rejects(m.routes.click({ x: 1, y: 1, button: 'left; id' }), status(400));
  assert.ok(f.calls.every((c) => !c.args.includes('mousemove')));
});

test('scroll maps dy to wheel buttons 4/5 and enforces limits', async () => {
  const f = fake();
  const m = make(f);
  await m.routes.scroll({ x: 100, y: 100, dy: 3 });
  assert.deepEqual(f.calls.at(-1).args, ['mousemove', '--sync', '100', '100', 'click', '--repeat', '3', '--delay', '15', '5']);
  await m.routes.scroll({ x: 100, y: 100, dy: -2 });
  assert.deepEqual(f.calls.at(-1).args.slice(-4), ['2', '--delay', '15', '4']);
  await assert.rejects(m.routes.scroll({ x: 1, y: 1, dy: 0 }), status(400));
  await assert.rejects(m.routes.scroll({ x: 1, y: 1, dy: 101 }), status(400));
});

test('type passes text only as a single argv element after "--"', async () => {
  const f = fake();
  const m = make(f);
  const nasty = `it's "q"; $(reboot) \`id\` | cat && -rf --delay 0\nline2\ttab`;
  assert.deepEqual(await m.routes.type({ text: nasty }), { typed: true });
  const c = f.calls.filter((x) => x.bin === 'xdotool');
  assert.equal(c.length, 1);
  assert.deepEqual(c[0].args.slice(0, 5), ['type', '--clearmodifiers', '--delay', '12', '--']);
  assert.equal(c[0].args.length, 6);
  assert.equal(c[0].args[5], nasty);
  // leading dash cannot become an option
  await m.routes.type({ text: '--help' });
  assert.deepEqual(f.calls.at(-1).args.slice(-2), ['--', '--help']);
  // CRLF normalised
  await m.routes.type({ text: 'a\r\nb' });
  assert.equal(f.calls.at(-1).args.at(-1), 'a\nb');
});

test('type validates and chunks, and logs length only', async () => {
  const f = fake();
  const logs = [];
  const m = createModule({ config: { root: '/wk' }, platform: 'linux', execFile: f.execFile, fs: fakeFs(), log: (e) => logs.push(e) });
  await assert.rejects(m.routes.type({ text: '' }), status(400));
  await assert.rejects(m.routes.type({ text: 42 }), status(400));
  await assert.rejects(m.routes.type({ text: 'a\u0000b' }), status(400));
  await assert.rejects(m.routes.type({ text: 'x'.repeat(20001) }), status(400));
  assert.equal(f.calls.length, 0);
  await m.routes.type({ text: 'secret-pw'.repeat(100) }); // 900 chars -> 3 chunks of 400
  assert.equal(f.calls.length, 3);
  assert.deepEqual(logs, [{ op: 'desktop.type', length: 900 }]);
  assert.ok(!JSON.stringify(logs).includes('secret'));
});

test('key names map to xdotool keysyms', async () => {
  assert.deepEqual(parseLinuxKeys('ctrl+shift+t alt+f4 enter'), ['ctrl+shift+t', 'alt+F4', 'Return']);
  assert.deepEqual(parseLinuxKeys('win+d pgdn esc'), ['super+d', 'Next', 'Escape']);
  assert.deepEqual(parseLinuxKeys('Control+Alt+Delete'), ['ctrl+alt+Delete']);
  assert.deepEqual(parseLinuxKeys('win'), ['super']);
  const f = fake();
  const m = make(f);
  assert.deepEqual(await m.routes.key({ keys: 'ctrl+l' }), { pressed: true });
  assert.deepEqual(f.calls.at(-1).args, ['key', '--', 'ctrl+l']);
});

test('key rejects injection attempts and bad input', async () => {
  const f = fake();
  const m = make(f);
  for (const keys of ['', '   ', 5, null, 'ctrl+;rm', 'a;b', 'ctrl+$(id)', '+x', 'ctrl+', 'bogus', 'hyper+a', 'a '.repeat(11), 'x'.repeat(201), '--help', 'ctrl+a\nctrl+b+zz']) {
    await assert.rejects(m.routes.key({ keys }), status(400), String(keys).slice(0, 20));
  }
  assert.equal(f.calls.length, 0);
});

test('ui_tree reports honestly that there is no a11y tree, with title and wmctrl list', async () => {
  const f = fake((bin, args) => {
    if (bin === 'xdotool' && args[0] === 'getactivewindow') return ok('Mozilla Firefox\n');
    if (bin === 'wmctrl') return ok('0x01200003  0 host Mozilla Firefox\n0x01400004  0 host Terminal\n');
  });
  const r = await make(f).routes.ui_tree({ depth: 3 });
  assert.match(r.text, /No accessibility tree is available/);
  assert.match(r.text, /Active window: "Mozilla Firefox"/);
  assert.match(r.text, /0x01400004 0 host Terminal/);
  assert.equal(r.truncated, false);
  assert.deepEqual(f.calls.find((c) => c.bin === 'wmctrl').args, ['-l']);
  const small = await make(f).routes.ui_tree({ maxChars: 200 });
  assert.ok(small.text.length <= 200);
  assert.equal(small.truncated, true);
});

test('ui_tree degrades when there is no window manager or no wmctrl', async () => {
  const f = fake((bin, args) => {
    if (bin === 'xdotool' && args[0] === 'getactivewindow') return { stdout: '', stderr: 'no window', exitCode: 1 };
    if (bin === 'wmctrl') { const e = new Error('x'); e.code = 'ENOENT'; throw e; }
  });
  const r = await make(f).routes.ui_tree();
  assert.match(r.text, /Active window: none/);
  assert.match(r.text, /'wmctrl' is not installed/);
  await assert.rejects(make(fake(() => { const e = new Error('x'); e.code = 'ENOENT'; throw e; })).routes.ui_tree(), status(501));
  await assert.rejects(make(fake()).routes.ui_tree({ maxChars: 'big' }), status(400));
});

test('DISPLAY defaults to :99 and config.display overrides it', async () => {
  const saved = process.env.DISPLAY;
  delete process.env.DISPLAY;
  try {
    const f = fake();
    await make(f).routes.key({ keys: 'a' });
    assert.equal(f.calls[0].opts.env.DISPLAY, ':99');
    const g = fake();
    await make(g, { display: ':5' }).routes.key({ keys: 'a' });
    assert.equal(g.calls[0].opts.env.DISPLAY, ':5');
  } finally {
    if (saved !== undefined) process.env.DISPLAY = saved;
  }
});

test('default runner uses execFile with argv (no shell) and maps ENOENT / exit codes', async () => {
  let seen;
  const impl = (bin, args, opts, cb) => { seen = { bin, args, opts }; cb(null, 'out', ''); };
  const run = createExecRunner({ execFileImpl: impl });
  assert.deepEqual(await run('xdotool', ['key', 'a'], { timeoutMs: 5 }), { stdout: 'out', stderr: '', exitCode: 0, timedOut: false });
  assert.equal(seen.opts.timeout, 5);
  assert.equal(seen.opts.shell, undefined);
  const nz = createExecRunner({ execFileImpl: (b, a, o, cb) => cb(Object.assign(new Error('x'), { code: 2 }), '', 'bad') });
  assert.equal((await nz('x', [])).exitCode, 2);
  const missing = createExecRunner({ execFileImpl: (b, a, o, cb) => cb(Object.assign(new Error('x'), { code: 'ENOENT' }), '', '') });
  await assert.rejects(missing('x', []), (e) => e.code === 'ENOENT');
  const killed = createExecRunner({ execFileImpl: (b, a, o, cb) => cb(Object.assign(new Error('x'), { code: null, killed: true, signal: 'SIGTERM' }), '', '') });
  assert.equal((await killed('x', [])).timedOut, true);
});

test('linux with an injected PowerShell-style run stays unsupported (legacy behaviour)', async () => {
  const m = createModule({ config: { platform: 'linux' }, run: async () => ok() });
  assert.equal(m.capability, false);
  await assert.rejects(m.routes.screenshot(), status(501));
});

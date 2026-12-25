// Linux desktop backend for the remote worker (Debian container with Xvfb on
// DISPLAY=:99, xdotool, scrot or ImageMagick `import`, wmctrl). Every external
// program is started with child_process.execFile and an argv array, never a shell
// string. Typed text is never logged (length only).
//
// Honest scope: X11 has no accessibility tree here, so ui_tree returns the active
// window title and the window list only.
import { execFile as nodeExecFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fail, normalizeText, chunkText } from './desktop.js';

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const TYPE_CHUNK_CHARS = 400;
const MAX_TREE_CHARS = 16000;
const DEFAULT_TREE_CHARS = 8000;
const MAX_CHORDS = 10;
const MAX_SCROLL = 100;
const DEFAULT_DISPLAY = ':99';

// ---------- Default runner ----------

// run(bin, args, {timeoutMs, env}) -> {stdout, stderr, exitCode, timedOut}
// Resolves for any exit code; rejects only when the program cannot be started
// (err.code === 'ENOENT' when the binary is missing).
export function createExecRunner({ execFileImpl = nodeExecFile } = {}) {
  return function runProgram(bin, args, { timeoutMs = DEFAULT_TIMEOUT_MS, env } = {}) {
    return new Promise((resolve, reject) => {
      try {
        execFileImpl(bin, args, { timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, env, encoding: 'utf8', windowsHide: true }, (err, stdout, stderr) => {
          if (err && (err.code === 'ENOENT' || err.code === 'EACCES')) { reject(err); return; }
          const timedOut = Boolean(err && (err.killed || err.signal === 'SIGTERM') && err.code === null);
          const exitCode = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
          resolve({ stdout: String(stdout || ''), stderr: String(stderr || ''), exitCode, timedOut });
        });
      } catch (e) {
        reject(e);
      }
    });
  };
}

// ---------- Key mapping (our key names -> xdotool/X11 keysyms) ----------

const NAMED_KEYS = {
  enter: 'Return', return: 'Return', tab: 'Tab', esc: 'Escape', escape: 'Escape', space: 'space',
  backspace: 'BackSpace', delete: 'Delete', del: 'Delete', insert: 'Insert', ins: 'Insert',
  home: 'Home', end: 'End', pageup: 'Prior', pgup: 'Prior', pagedown: 'Next', pgdn: 'Next',
  left: 'Left', up: 'Up', right: 'Right', down: 'Down',
  capslock: 'Caps_Lock', printscreen: 'Print', menu: 'Menu',
  minus: 'minus', equals: 'equal', equal: 'equal', plus: 'plus', comma: 'comma', period: 'period', dot: 'period',
  slash: 'slash', backslash: 'backslash', semicolon: 'semicolon', quote: 'apostrophe', backtick: 'grave',
  lbracket: 'bracketleft', rbracket: 'bracketright',
};
const MODIFIERS = {
  ctrl: 'ctrl', control: 'ctrl', shift: 'shift', alt: 'alt',
  win: 'super', windows: 'super', meta: 'super', super: 'super',
};

function keysym(name) {
  if (/^[a-z]$/.test(name) || /^[0-9]$/.test(name)) return name;
  const f = /^f([1-9]|1\d|2[0-4])$/.exec(name);
  if (f) return `F${f[1]}`;
  if (Object.prototype.hasOwnProperty.call(NAMED_KEYS, name)) return NAMED_KEYS[name];
  return null;
}

// "ctrl+shift+t alt+f4" -> ["ctrl+shift+t", "alt+F4"] (xdotool chord strings)
export function parseLinuxKeys(input) {
  if (typeof input !== 'string' || !input.trim()) throw fail(400, 'keys must be a non-empty string');
  if (input.length > 200) throw fail(400, 'keys too long');
  const chordTexts = input.trim().toLowerCase().split(/\s+/);
  if (chordTexts.length > MAX_CHORDS) throw fail(400, `at most ${MAX_CHORDS} chords per call`);
  return chordTexts.map((text) => {
    const parts = text === '+' ? ['plus'] : text.split('+');
    if (parts.some((p) => p === '')) throw fail(400, `invalid key chord: ${text.slice(0, 40)}`);
    const main = parts[parts.length - 1];
    const mods = [];
    for (const m of parts.slice(0, -1)) {
      const x = MODIFIERS[m];
      if (x === undefined) throw fail(400, `unknown modifier: ${m.slice(0, 20)}`);
      if (!mods.includes(x)) mods.push(x);
    }
    let mainSym = keysym(main);
    if (mainSym === null && MODIFIERS[main] !== undefined) mainSym = MODIFIERS[main];
    if (mainSym === null) throw fail(400, `unknown key: ${main.slice(0, 20)}`);
    if (mods.includes(mainSym)) return mods.join('+');
    return [...mods, mainSym].join('+');
  });
}

// ---------- Validation ----------

function toInt(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw fail(400, `${name} must be a finite number`);
  const n = Math.round(value);
  if (Math.abs(n) > 100000) throw fail(400, `${name} is out of range`);
  return n;
}

function clampInt(value, def, min, max, name) {
  if (value === undefined || value === null) return def;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw fail(400, `${name} must be a number`);
  return Math.min(max, Math.max(min, Math.round(value)));
}

const BUTTONS = { left: '1', middle: '2', right: '3' };

// ---------- Backend ----------

export function createLinuxRoutes({ config = {}, log, execFile, fs = fsp, env = process.env } = {}) {
  const runner = execFile || createExecRunner();
  const timeoutMs = Number(config.desktopTimeoutMs) > 0 ? Number(config.desktopTimeoutMs) : DEFAULT_TIMEOUT_MS;
  const root = config.root || config.workerRoot || config.WORKER_ROOT || path.posix.join(os.homedir().replace(/\\/g, '/'), 'worker-files');
  const childEnv = { ...env, DISPLAY: config.display || env.DISPLAY || DEFAULT_DISPLAY };

  function note(entry) {
    try {
      if (typeof log === 'function') log(entry);
      else if (log && typeof log.info === 'function') log.info(entry);
    } catch { /* logging must never break an operation */ }
  }

  // Run one program. Returns {stdout, stderr, exitCode}; maps start failures and
  // timeouts to HTTP-style errors. Non-zero exit is returned to the caller unless
  // `check` is true.
  async function sh(bin, args, { check = true } = {}) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(fail(504, 'desktop operation timed out')), timeoutMs + 2000);
    });
    let res;
    try {
      res = await Promise.race([Promise.resolve(runner(bin, args.map(String), { timeoutMs, env: childEnv })), timeout]);
    } catch (e) {
      if (e && e.status) throw e;
      if (e && e.code === 'ENOENT') throw fail(501, `required program '${bin}' is not installed in the worker container`);
      if (e && e.code === 'EACCES') throw fail(501, `required program '${bin}' is not executable in the worker container`);
      throw fail(500, `desktop runner failed: ${String(e && e.message ? e.message : e).slice(0, 200)}`);
    } finally {
      clearTimeout(timer);
    }
    if (typeof res === 'string') res = { stdout: res, stderr: '', exitCode: 0 };
    res = res || {};
    if (res.timedOut) throw fail(504, 'desktop operation timed out');
    const out = { stdout: String(res.stdout || ''), stderr: String(res.stderr || ''), exitCode: res.exitCode || 0 };
    if (check && out.exitCode !== 0) {
      const detail = (out.stderr || out.stdout).trim().replace(/\s+/g, ' ').slice(0, 200);
      if (/can'?not open display|unable to open display|can't open display/i.test(detail)) {
        throw fail(503, `no X display available (DISPLAY=${childEnv.DISPLAY}); is Xvfb running?`);
      }
      throw fail(500, `${bin} failed (exit ${out.exitCode})${detail ? `: ${detail}` : ''}`);
    }
    return out;
  }

  async function screenSize() {
    const r = await sh('xdotool', ['getdisplaygeometry']);
    const m = /^\s*(\d+)\s+(\d+)/.exec(r.stdout);
    if (!m) throw fail(500, 'could not read screen size from xdotool');
    return { width: Number(m[1]), height: Number(m[2]) };
  }

  async function movePoint(x, y) {
    const { width, height } = await screenSize();
    if (x < 0 || y < 0 || x >= width || y >= height) {
      throw fail(400, `OUT_OF_BOUNDS: point ${x},${y} is outside the screen 0,0 to ${width - 1},${height - 1}`);
    }
  }

  const routes = {
    async screenshot() {
      const dir = path.posix.join(root, 'screens');
      const file = path.posix.join(dir, `desktop-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.png`);
      await fs.mkdir(dir, { recursive: true });
      try {
        await sh('scrot', ['--overwrite', file]);
      } catch (e) {
        if (e.status !== 501) throw e;
        // scrot missing: fall back to ImageMagick (its own 501 explains if both are absent)
        try {
          await sh('import', ['-window', 'root', file]);
        } catch (e2) {
          if (e2.status === 501) throw fail(501, "neither 'scrot' nor ImageMagick 'import' is installed in the worker container");
          throw e2;
        }
      }
      const { width, height } = await screenSize();
      const st = await fs.stat(file);
      return { path: file, width, height, bytes: st.size };
    },

    async ui_tree(args = {}) {
      const maxChars = clampInt(args.maxChars, DEFAULT_TREE_CHARS, 200, MAX_TREE_CHARS, 'maxChars');
      clampInt(args.depth, 0, 0, 12, 'depth'); // accepted for API parity; there is no tree depth on X11
      const title = await sh('xdotool', ['getactivewindow', 'getwindowname'], { check: false });
      const lines = ['No accessibility tree is available on this Linux desktop; this is the active window title and the window list only.'];
      const active = title.exitCode === 0 ? title.stdout.trim() : '';
      lines.push(active ? `Active window: "${active.replace(/\s+/g, ' ').slice(0, 200)}"` : 'Active window: none (no focused window or no window manager)');
      try {
        const wl = await sh('wmctrl', ['-l'], { check: false });
        if (wl.exitCode === 0) {
          const rows = wl.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          lines.push(rows.length ? 'Windows (id desktop host title):' : 'Windows: none');
          for (const r of rows) lines.push(`  ${r.replace(/\s+/g, ' ').slice(0, 200)}`);
        } else {
          lines.push('Window list unavailable (wmctrl failed; there may be no window manager).');
        }
      } catch (e) {
        if (e.status !== 501) throw e;
        lines.push("Window list unavailable ('wmctrl' is not installed).");
      }
      const full = lines.join('\n');
      return { text: full.slice(0, maxChars), truncated: full.length > maxChars };
    },

    async click(args = {}) {
      const x = toInt(args.x, 'x');
      const y = toInt(args.y, 'y');
      const button = args.button === undefined ? 'left' : String(args.button).toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(BUTTONS, button)) throw fail(400, 'button must be left, right or middle');
      await movePoint(x, y);
      const click = args.double === true
        ? ['click', '--repeat', '2', '--delay', '60', BUTTONS[button]]
        : ['click', BUTTONS[button]];
      await sh('xdotool', ['mousemove', '--sync', x, y, ...click]);
      return { clicked: true };
    },

    async type(args = {}) {
      const text = normalizeText(args.text);
      note({ op: 'desktop.type', length: text.length });
      for (const chunk of chunkText(text, TYPE_CHUNK_CHARS)) {
        // "--" so text starting with "-" is never read as an option
        await sh('xdotool', ['type', '--clearmodifiers', '--delay', '12', '--', chunk]);
      }
      return { typed: true };
    },

    async key(args = {}) {
      const chords = parseLinuxKeys(args.keys);
      await sh('xdotool', ['key', '--', ...chords]);
      return { pressed: true };
    },

    async scroll(args = {}) {
      const x = toInt(args.x, 'x');
      const y = toInt(args.y, 'y');
      const dy = toInt(args.dy, 'dy');
      if (dy === 0) throw fail(400, 'dy must not be zero');
      if (Math.abs(dy) > MAX_SCROLL) throw fail(400, `dy must be within +/-${MAX_SCROLL}`);
      await movePoint(x, y);
      // X11 wheel: button 4 = up, button 5 = down; positive dy scrolls down
      await sh('xdotool', ['mousemove', '--sync', x, y, 'click', '--repeat', Math.abs(dy), '--delay', '15', dy > 0 ? '5' : '4']);
      return { scrolled: true };
    },
  };

  return routes;
}

export default createLinuxRoutes;

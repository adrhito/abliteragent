// Desktop module for the remote worker (Windows only): screenshot, UI Automation
// tree, mouse, keyboard. Everything runs through PowerShell + .NET; the script is
// passed with -EncodedCommand. Typed text is never logged (length only).
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createLinuxRoutes } from './desktop-linux.js';

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const TYPE_CHUNK_CHARS = 800;
const MAX_TYPE_CHARS = 20000;
const MAX_TREE_DEPTH = 12;
const DEFAULT_TREE_DEPTH = 4;
const MAX_TREE_CHARS = 16000;
const DEFAULT_TREE_CHARS = 8000;
const MAX_CHORDS = 10;
const MAX_SCROLL = 100;

export function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// ---------- PowerShell plumbing ----------

export function encodeCommand(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

export function powershellArgs(script) {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodeCommand(script)];
}

// Default runner: run(script, {timeoutMs}) -> {stdout, stderr, exitCode, timedOut}
export function createPowerShellRunner({ spawnImpl = spawn, exe = 'powershell.exe' } = {}) {
  return function run(script, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnImpl(exe, powershellArgs(script), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        reject(fail(500, `cannot start PowerShell: ${e.message}`));
        return;
      }
      const out = [];
      const err = [];
      let size = 0;
      let timedOut = false;
      let done = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, timeoutMs);
      const take = (list) => (chunk) => {
        size += chunk.length;
        if (size <= MAX_OUTPUT_BYTES) list.push(chunk);
      };
      child.stdout?.on('data', take(out));
      child.stderr?.on('data', take(err));
      const finish = (fn) => { if (!done) { done = true; clearTimeout(timer); fn(); } };
      child.on('error', (e) => finish(() => reject(fail(500, `PowerShell error: ${e.message}`))));
      child.on('close', (code) => finish(() => resolve({
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        exitCode: code,
        timedOut,
      })));
    });
  };
}

// ---------- Key parsing ----------

const NAMED_KEYS = {
  enter: 0x0d, return: 0x0d, tab: 0x09, esc: 0x1b, escape: 0x1b, space: 0x20,
  backspace: 0x08, delete: 0x2e, del: 0x2e, insert: 0x2d, ins: 0x2d,
  home: 0x24, end: 0x23, pageup: 0x21, pgup: 0x21, pagedown: 0x22, pgdn: 0x22,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28,
  capslock: 0x14, printscreen: 0x2c, menu: 0x5d,
  minus: 0xbd, equals: 0xbb, equal: 0xbb, plus: 0xbb, comma: 0xbc, period: 0xbe, dot: 0xbe,
  slash: 0xbf, backslash: 0xdc, semicolon: 0xba, quote: 0xde, backtick: 0xc0,
  lbracket: 0xdb, rbracket: 0xdd,
};
const MODIFIERS = { ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, win: 0x5b, windows: 0x5b, meta: 0x5b, super: 0x5b };
const EXTENDED_VKS = new Set([0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2d, 0x2e, 0x5b, 0x5d, 0x2c]);

function keyVk(name) {
  if (/^[a-z]$/.test(name)) return name.charCodeAt(0) - 32; // 'a' -> 0x41
  if (/^[0-9]$/.test(name)) return name.charCodeAt(0);
  const f = /^f([1-9]|1\d|2[0-4])$/.exec(name);
  if (f) return 0x6f + Number(f[1]);
  if (Object.prototype.hasOwnProperty.call(NAMED_KEYS, name)) return NAMED_KEYS[name];
  return null;
}

// "ctrl+shift+t alt+f4" -> [[{vk,ext}, ...], ...] (modifiers first, main key last)
export function parseKeys(input) {
  if (typeof input !== 'string' || !input.trim()) throw fail(400, 'keys must be a non-empty string');
  if (input.length > 200) throw fail(400, 'keys too long');
  const chordTexts = input.trim().toLowerCase().split(/\s+/);
  if (chordTexts.length > MAX_CHORDS) throw fail(400, `at most ${MAX_CHORDS} chords per call`);
  return chordTexts.map((text) => {
    const parts = text === '+' ? ['plus'] : text.split('+');
    if (parts.some((p) => p === '')) throw fail(400, `invalid key chord: ${text.slice(0, 40)}`);
    const main = parts[parts.length - 1];
    const mods = parts.slice(0, -1);
    const seq = [];
    const seen = new Set();
    for (const m of mods) {
      const vk = MODIFIERS[m];
      if (vk === undefined) throw fail(400, `unknown modifier: ${m.slice(0, 20)}`);
      if (seen.has(vk)) continue;
      seen.add(vk);
      seq.push(vk);
    }
    let mainVk = keyVk(main);
    if (mainVk === null && MODIFIERS[main] !== undefined && mods.length === 0) mainVk = MODIFIERS[main]; // lone "win"
    if (mainVk === null && MODIFIERS[main] !== undefined) mainVk = MODIFIERS[main];
    if (mainVk === null) throw fail(400, `unknown key: ${main.slice(0, 20)}`);
    if (!seen.has(mainVk)) seq.push(mainVk);
    return seq.map((vk) => ({ vk, ext: EXTENDED_VKS.has(vk) }));
  });
}

// ---------- Script building ----------

const NATIVE_CS = String.raw`
using System;
using System.Runtime.InteropServices;
public static class WmNative {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
  [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  public static void InitDpi() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (Exception) { }
    try { SetProcessDPIAware(); } catch (Exception) { }
  }
  static void Send(INPUT i) {
    if (SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT))) != 1) throw new Exception("SendInput failed (" + Marshal.GetLastWin32Error() + ")");
  }
  public static void Move(int x, int y) { if (!SetCursorPos(x, y)) throw new Exception("SetCursorPos failed"); }
  public static void Mouse(uint flags, int data) {
    INPUT i = new INPUT(); i.type = 0; i.u.mi.dwFlags = flags; i.u.mi.mouseData = unchecked((uint)data); Send(i);
  }
  public static void Key(int vk, bool up, bool ext) {
    INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = (ushort)vk;
    i.u.ki.dwFlags = (up ? 2u : 0u) | (ext ? 1u : 0u); Send(i);
  }
  public static void Uni(char c, bool up) {
    INPUT i = new INPUT(); i.type = 1; i.u.ki.wScan = (ushort)c; i.u.ki.dwFlags = 4u | (up ? 2u : 0u); Send(i);
  }
}
`;

const PRELUDE = [
  "$ErrorActionPreference = 'Stop'",
  '$ProgressPreference = \'SilentlyContinue\'',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
].join('\n');

function nativePrelude() {
  return `Add-Type -TypeDefinition @'${NATIVE_CS}'@
[WmNative]::InitDpi()
Add-Type -AssemblyName System.Windows.Forms
`;
}

function wrap(body) {
  return `${PRELUDE}
try {
${body}
} catch {
  $m = $_.Exception.Message
  Write-Output (ConvertTo-Json -Compress @{ ok = $false; message = [string]$m })
  exit 1
}
`;
}

function psq(value) {
  const s = String(value);
  if (/[\u0000-\u001f]/.test(s)) throw fail(400, 'invalid control character in value');
  return `'${s.replace(/'/g, "''")}'`;
}

const BOUNDS_PS = `
$scr = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
if ($x -lt 0 -or $y -lt 0 -or $x -ge $scr.Width -or $y -ge $scr.Height) {
  throw ('OUT_OF_BOUNDS: point ' + $x + ',' + $y + ' is outside the screen 0,0 to ' + ($scr.Width - 1) + ',' + ($scr.Height - 1))
}
[WmNative]::Move($x, $y)
Start-Sleep -Milliseconds 30`;

export function screenshotScript(filePath) {
  const dir = path.win32.dirname(filePath);
  return wrap(`Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'${NATIVE_CS}'@
[WmNative]::InitDpi()
$p = ${psq(filePath)}
New-Item -ItemType Directory -Force -Path ${psq(dir)} | Out-Null
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
$g.Dispose()
$bmp.Save($p, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
$len = (Get-Item -LiteralPath $p).Length
Write-Output (ConvertTo-Json -Compress @{ ok = $true; path = $p; width = [int]$b.Width; height = [int]$b.Height; bytes = [int64]$len })`);
}

export function uiTreeScript(depth, maxChars) {
  return wrap(`Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'${NATIVE_CS}'@
[WmNative]::InitDpi()
$maxDepth = ${depth}
$maxChars = ${maxChars}
$maxNodes = 1500
$hwnd = [WmNative]::GetForegroundWindow()
if ($hwnd -eq [IntPtr]::Zero) { throw 'NO_FOREGROUND: no foreground window' }
$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$sb = New-Object System.Text.StringBuilder
$script:count = 0
$script:truncated = $false
function Clip([string]$s, [int]$n) {
  if ($null -eq $s) { return '' }
  $s = ($s -replace '[\\r\\n\\t]+', ' ')
  if ($s.Length -gt $n) { return $s.Substring(0, $n) + '...' }
  return $s
}
function Walk($el, [int]$d) {
  if ($script:truncated) { return }
  if ($script:count -ge $maxNodes -or $sb.Length -ge $maxChars) { $script:truncated = $true; return }
  $c = $el.Current
  if ($d -gt 0 -and $c.IsOffscreen) { return }
  $script:count++
  $type = $c.ControlType.ProgrammaticName -replace '^ControlType\\.', ''
  $r = $c.BoundingRectangle
  $rect = ''
  if (-not $r.IsEmpty -and -not [double]::IsInfinity($r.X)) { $rect = ' rect=' + [int]$r.X + ',' + [int]$r.Y + ',' + [int]$r.Width + ',' + [int]$r.Height }
  $line = ('  ' * $d) + '[' + $type + ']'
  if ($c.Name) { $line += ' "' + (Clip $c.Name 100) + '"' }
  if ($c.AutomationId) { $line += ' id=' + (Clip $c.AutomationId 60) }
  $line += $rect
  if (-not $c.IsPassword) {
    $pat = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pat)) {
      $v = $pat.Current.Value
      if ($v) { $line += ' value="' + (Clip $v 120) + '"' }
    }
  } else { $line += ' value=<hidden>' }
  [void]$sb.AppendLine($line)
  if ($d -ge $maxDepth) { return }
  $child = $walker.GetFirstChild($el)
  while ($null -ne $child) {
    Walk $child ($d + 1)
    if ($script:truncated) { return }
    $child = $walker.GetNextSibling($child)
  }
}
Walk $root 0
$text = $sb.ToString()
if ($text.Length -gt $maxChars) { $text = $text.Substring(0, $maxChars); $script:truncated = $true }
Write-Output (ConvertTo-Json -Compress @{ ok = $true; text = $text; truncated = [bool]$script:truncated })`);
}

const BUTTON_FLAGS = { left: [2, 4], right: [8, 16], middle: [32, 64] };

export function clickScript(x, y, button, dbl) {
  const [down, up] = BUTTON_FLAGS[button];
  const times = dbl ? 2 : 1;
  return wrap(`${nativePrelude()}$x = ${x}
$y = ${y}${BOUNDS_PS}
for ($i = 0; $i -lt ${times}; $i++) {
  [WmNative]::Mouse(${down}, 0)
  [WmNative]::Mouse(${up}, 0)
  if ($i -lt ${times - 1}) { Start-Sleep -Milliseconds 60 }
}
Write-Output (ConvertTo-Json -Compress @{ ok = $true })`);
}

export function scrollScript(x, y, dy) {
  const delta = -dy * 120; // positive dy scrolls down
  return wrap(`${nativePrelude()}$x = ${x}
$y = ${y}${BOUNDS_PS}
[WmNative]::Mouse(2048, ${delta})
Write-Output (ConvertTo-Json -Compress @{ ok = $true })`);
}

export function keyScript(chords) {
  const spec = chords.map((c) => c.map((k) => `${k.vk}:${k.ext ? 1 : 0}`).join(',')).join(';');
  return wrap(`${nativePrelude()}$spec = ${psq(spec)}
foreach ($chord in $spec.Split(';')) {
  $down = New-Object System.Collections.ArrayList
  try {
    foreach ($k in $chord.Split(',')) {
      $p = $k.Split(':')
      [WmNative]::Key([int]$p[0], $false, ([int]$p[1] -eq 1))
      [void]$down.Add($p)
    }
  } finally {
    for ($i = $down.Count - 1; $i -ge 0; $i--) {
      [WmNative]::Key([int]$down[$i][0], $true, ([int]$down[$i][1] -eq 1))
    }
  }
  Start-Sleep -Milliseconds 40
}
Write-Output (ConvertTo-Json -Compress @{ ok = $true })`);
}

export function typeScript(text) {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  return wrap(`${nativePrelude()}$t = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))
foreach ($ch in $t.ToCharArray()) {
  $n = [int]$ch
  if ($n -eq 10) { [WmNative]::Key(13, $false, $false); [WmNative]::Key(13, $true, $false) }
  elseif ($n -eq 9) { [WmNative]::Key(9, $false, $false); [WmNative]::Key(9, $true, $false) }
  else { [WmNative]::Uni($ch, $false); [WmNative]::Uni($ch, $true) }
  Start-Sleep -Milliseconds 3
}
Write-Output (ConvertTo-Json -Compress @{ ok = $true })`);
}

// ---------- Validation ----------

function toInt(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw fail(400, `${name} must be a finite number`);
  const n = Math.round(value);
  if (Math.abs(n) > 100000) throw fail(400, `${name} is out of range`);
  return n;
}

export function normalizeText(text) {
  if (typeof text !== 'string') throw fail(400, 'text must be a string');
  if (text.length === 0) throw fail(400, 'text must not be empty');
  if (text.length > MAX_TYPE_CHARS) throw fail(400, `text too long (max ${MAX_TYPE_CHARS} characters)`);
  const t = text.replace(/\r\n?/g, '\n');
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(t)) throw fail(400, 'text contains unsupported control characters');
  return t;
}

export function chunkText(text, size = TYPE_CHUNK_CHARS) {
  const chunks = [];
  let cur = '';
  let count = 0;
  for (const ch of text) { // by code point so surrogate pairs stay together
    cur += ch;
    count += 1;
    if (count >= size) { chunks.push(cur); cur = ''; count = 0; }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

function clampInt(value, def, min, max, name) {
  if (value === undefined || value === null) return def;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw fail(400, `${name} must be a number`);
  return Math.min(max, Math.max(min, Math.round(value)));
}

// ---------- Module ----------

export function createModule({ config = {}, log, run, platform, execFile, fs } = {}) {
  const plat = platform || config.platform || process.platform;
  // Linux backend (xdotool/scrot): used on linux unless a PowerShell-style `run` is injected.
  if (plat === 'linux' && !run) {
    const linuxRoutes = createLinuxRoutes({ config, log, execFile, ...(fs ? { fs } : {}) });
    return { name: 'desktop', capability: true, supported: true, routes: linuxRoutes };
  }
  const supported = plat === 'win32';
  const runner = run || createPowerShellRunner();
  const timeoutMs = Number(config.desktopTimeoutMs) > 0 ? Number(config.desktopTimeoutMs) : DEFAULT_TIMEOUT_MS;
  const root = config.root || config.workerRoot || config.WORKER_ROOT || path.join(os.homedir(), 'worker-files');

  function note(entry) {
    try {
      if (typeof log === 'function') log(entry);
      else if (log && typeof log.info === 'function') log.info(entry);
    } catch { /* logging must never break an operation */ }
  }

  function requireWindows() {
    if (!supported) throw fail(501, 'desktop control is only available on Windows');
  }

  async function exec(script) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(fail(504, 'desktop operation timed out')), timeoutMs + 2000);
    });
    let res;
    try {
      res = await Promise.race([Promise.resolve(runner(script, { timeoutMs })), timeout]);
    } catch (e) {
      if (e && e.status) throw e;
      throw fail(500, `desktop runner failed: ${String(e && e.message ? e.message : e).slice(0, 200)}`);
    } finally {
      clearTimeout(timer);
    }
    if (typeof res === 'string') res = { stdout: res, stderr: '', exitCode: 0 };
    res = res || {};
    if (res.timedOut) throw fail(504, 'desktop operation timed out');
    const lines = String(res.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let parsed = null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].startsWith('{')) {
        try { parsed = JSON.parse(lines[i]); break; } catch { /* keep looking */ }
      }
    }
    if (parsed && parsed.ok === false) throw mapError(String(parsed.message || 'desktop operation failed'));
    if (!parsed) {
      const detail = String(res.stderr || res.stdout || '').trim().slice(0, 200);
      throw fail(500, `desktop operation failed${res.exitCode ? ` (exit ${res.exitCode})` : ''}${detail ? `: ${detail}` : ''}`);
    }
    if (res.exitCode && res.exitCode !== 0) throw fail(500, `desktop operation failed (exit ${res.exitCode})`);
    return parsed;
  }

  function mapError(message) {
    const msg = message.slice(0, 300);
    if (msg.startsWith('OUT_OF_BOUNDS')) return fail(400, msg);
    if (msg.startsWith('NO_FOREGROUND')) return fail(409, msg.replace(/^NO_FOREGROUND:\s*/, ''));
    return fail(500, msg);
  }

  const routes = {
    async screenshot() {
      requireWindows();
      const file = path.win32.join(root, 'screens', `desktop-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.png`);
      const r = await exec(screenshotScript(file));
      return { path: r.path || file, width: r.width, height: r.height, bytes: r.bytes };
    },
    async ui_tree(args = {}) {
      requireWindows();
      const depth = clampInt(args.depth, DEFAULT_TREE_DEPTH, 0, MAX_TREE_DEPTH, 'depth');
      const maxChars = clampInt(args.maxChars, DEFAULT_TREE_CHARS, 200, MAX_TREE_CHARS, 'maxChars');
      const r = await exec(uiTreeScript(depth, maxChars));
      const text = String(r.text || '').slice(0, maxChars);
      return { text, truncated: Boolean(r.truncated) || String(r.text || '').length > maxChars };
    },
    async click(args = {}) {
      requireWindows();
      const x = toInt(args.x, 'x');
      const y = toInt(args.y, 'y');
      const button = args.button === undefined ? 'left' : String(args.button).toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(BUTTON_FLAGS, button)) throw fail(400, 'button must be left, right or middle');
      await exec(clickScript(x, y, button, args.double === true));
      return { clicked: true };
    },
    async type(args = {}) {
      requireWindows();
      const text = normalizeText(args.text);
      note({ op: 'desktop.type', length: text.length });
      for (const chunk of chunkText(text)) await exec(typeScript(chunk));
      return { typed: true };
    },
    async key(args = {}) {
      requireWindows();
      const chords = parseKeys(args.keys);
      await exec(keyScript(chords));
      return { pressed: true };
    },
    async scroll(args = {}) {
      requireWindows();
      const x = toInt(args.x, 'x');
      const y = toInt(args.y, 'y');
      const dy = toInt(args.dy, 'dy');
      if (dy === 0) throw fail(400, 'dy must not be zero');
      if (Math.abs(dy) > MAX_SCROLL) throw fail(400, `dy must be within +/-${MAX_SCROLL}`);
      await exec(scrollScript(x, y, dy));
      return { scrolled: true };
    },
  };

  return { name: 'desktop', capability: supported, supported, routes };
}

export default createModule;

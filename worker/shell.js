import { spawn, execFile } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_TIMEOUT = 60000, MAX_TIMEOUT = 600000;
const STREAM_LIMIT = 100000;   // characters returned per stream
const BYTE_CAP = 1024 * 1024;  // bytes read per stream before we stop collecting
const DRAIN_GRACE_MS = 250;
const SECRET_NAME = /(token|secret|passw(or)?d|passwd|passphrase|vault|credential|api[_-]?key|private[_-]?key|auth|cookie|session)/i;

const fail = (status, message) => Object.assign(new Error(message), { status });

export function scrubEnv(source = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (/^WORKER_/i.test(key) || SECRET_NAME.test(key)) continue;
    env[key] = value;
  }
  return env;
}

export function wrapPowerShell(command) {
  return [
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$OutputEncoding=[Console]::OutputEncoding;$global:LASTEXITCODE=0',
    command,
    'if ($LASTEXITCODE) { exit $LASTEXITCODE } elseif (-not $?) { exit 1 }'
  ].join('\n');
}

function cut(text, limit) {
  if (text.length <= limit) return { text, truncated: false };
  let out = text.slice(0, limit);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return { text: out, truncated: true };
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => { try { child.kill(); } catch {} });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
  }
}

function execute(command, cwd, timeoutMs, env) {
  const windows = process.platform === 'win32';
  const executable = windows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/sh';
  const args = windows ? ['-NoProfile', '-NonInteractive', '-Command', wrapPowerShell(command)] : ['-c', command];
  const started = Date.now();
  return new Promise((resolve) => {
    const dec = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    const text = { stdout: '', stderr: '' }, bytes = { stdout: 0, stderr: 0 };
    let done = false, timedOut = false, capped = false, drain, hardStop;
    const finish = (exitCode) => {
      if (done) return; done = true;
      clearTimeout(timer); clearTimeout(drain); clearTimeout(hardStop);
      text.stdout += dec.stdout.end(); text.stderr += dec.stderr.end();
      const out = cut(text.stdout, STREAM_LIMIT), err = cut(text.stderr, STREAM_LIMIT);
      resolve({
        exitCode: timedOut ? null : exitCode,
        stdout: out.text, stderr: err.text,
        truncated: capped || out.truncated || err.truncated,
        timedOut, durationMs: Date.now() - started
      });
    };
    let child;
    try { child = spawn(executable, args, { cwd, env, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { text.stderr = 'Shell process could not start'; return finish(null); }
    const collect = (name) => (chunk) => {
      if (done) return;
      if (bytes[name] >= BYTE_CAP) { if (!capped) { capped = true; killTree(child); } return; }
      const room = BYTE_CAP - bytes[name];
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      if (part.length < chunk.length && !capped) { capped = true; killTree(child); }
      bytes[name] += part.length;
      text[name] += dec[name].write(part);
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    child.on('error', () => { text.stderr = 'Shell process could not start'; finish(null); });
    const timer = setTimeout(() => {
      timedOut = true; killTree(child);
      // Never hold the queue if descendants keep pipes open.
      hardStop = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); finish(null); }, 5000);
    }, timeoutMs);
    // Resolve on exit (not close) so a grandchild holding a pipe cannot stall us.
    child.on('exit', (code) => { drain = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); finish(code); }, DRAIN_GRACE_MS); });
    child.on('close', (code) => finish(code));
  });
}

export function createModule({ config }) {
  let tail = Promise.resolve();
  const routes = {
    run(args = {}) {
      const { command, cwd, timeoutMs } = args;
      if (typeof command !== 'string' || !command.trim()) throw fail(400, 'command must be a non-empty string');
      if (command.length > 200000) throw fail(413, 'command too long');
      let timeout = DEFAULT_TIMEOUT;
      if (timeoutMs !== undefined) {
        if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw fail(400, 'timeoutMs must be a positive number');
        timeout = Math.min(Math.floor(timeoutMs), MAX_TIMEOUT);
      }
      let dir = config.root;
      if (cwd !== undefined) {
        if (typeof cwd !== 'string' || !cwd) throw fail(400, 'cwd must be a string');
        dir = path.resolve(config.root, cwd);
      }
      try { if (!fs.statSync(dir).isDirectory()) throw new Error(); } catch { throw fail(400, 'cwd is not a directory'); }
      const operation = tail.then(() => execute(command, dir, timeout, scrubEnv()));
      tail = operation.catch(() => {});
      return operation;
    }
  };
  return { name: 'shell', routes, close: () => tail };
}

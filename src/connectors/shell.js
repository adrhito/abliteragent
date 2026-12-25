import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import fs from 'node:fs';
import path from 'node:path';

const STDOUT_LIMIT = 16000;
const STDERR_LIMIT = 8000;
const BYTE_LIMIT = 32768;
// After the shell process exits, how long to wait for pipes held open by descendants.
const DRAIN_GRACE_MS = 250;

// Windows PowerShell wrapper: UTF-8 output without BOM, and a process exit code that
// reflects the last native command ($LASTEXITCODE) or 1 if the script itself errored.
export function wrapPowerShell(command) {
  return [
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$OutputEncoding=[Console]::OutputEncoding;$global:LASTEXITCODE=0',
    command,
    'if ($LASTEXITCODE) { exit $LASTEXITCODE } elseif (-not $?) { exit 1 }'
  ].join('\n');
}

// Drop a trailing lone high surrogate so a cut never leaves a broken character.
function cut(text, limit) {
  if (text.length <= limit) return { text, truncated: false };
  let out = text.slice(0, limit);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return { text: out, truncated: true };
}

// Strip terminal control noise the model cannot use: ANSI CSI/OSC/other ESC sequences and
// NUL; normalise CRLF; collapse carriage-return progress spam to the last segment per line.
// Runs on decoded strings (StringDecoder keeps UTF-8 boundaries intact).
const ANSI = /\u001b\[[0-?]*[ -\/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-Z\\-_]/g;
export function sanitizeOutput(text) {
  return String(text).replace(ANSI, '').replace(/\0/g, '').replace(/\r\n/g, '\n')
    .split('\n').map(line => {
      if (!line.includes('\r')) return line;
      const parts = line.split('\r').filter(part => part.length);
      return parts.length ? parts[parts.length - 1] : '';
    }).join('\n');
}

// Independent command log (JSON lines), separate from the store audit. NOT a sandbox: the
// shell runs as the owner and can read or edit this file, so treat it as best-effort
// evidence, not tamper-proof. Keep the directory outside the workspace root.
export const COMMAND_LOG_NAME = 'shell-commands.log';
export function commandLogStatus(dir) {
  if (!dir || typeof dir !== 'string') return { available: false };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return { available: true, path: path.join(dir, COMMAND_LOG_NAME) };
  } catch { return { available: false }; }
}
async function appendCommandLog(dir, command, commandHash, result, durationMs, redact) {
  if (!dir || typeof dir !== 'string') return true; // not configured: silent skip
  try {
    const entry = {
      time: new Date().toISOString(), sha256: commandHash,
      command: redact(command).slice(0, 200),
      exitCode: result ? result.exitCode : null, durationMs,
      timedOut: result ? result.timedOut : false, truncated: result ? result.truncated : false
    };
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.appendFile(path.join(dir, COMMAND_LOG_NAME), JSON.stringify(entry) + '\n', 'utf8');
    return true;
  } catch { return false; }
}

// Shared by every tools registry in this process, including different conversations.
let shellTail = Promise.resolve();
export function runShell({ command, cwd, timeoutMs, store, context, redact, commandLogDir }) {
  const operation = shellTail.then(async () => {
    const commandHash = createHash('sha256').update(command, 'utf8').digest('hex');
    const started = Date.now();
    // Audit policy: fail-closed BEFORE the run. If shell_started cannot be recorded the
    // command never runs and the error propagates. The final audit is best-effort: the
    // command already took effect, so its result must never be discarded (auditFailed flag).
    await store.audit({ type: 'shell_started', tool: 'shell_run', commandHash, conversationId: context.conversationId });
    let result, error;
    try {
      result = await execute(command, cwd, timeoutMs, redact);
    } catch (err) {
      error = err;
    }
    let auditFailed = false;
    try {
      await store.audit({ type: 'shell_finished', tool: 'shell_run', commandHash, durationMs: Date.now() - started, conversationId: context.conversationId });
    } catch (err) {
      auditFailed = true;
      console.error('shell_finished audit failed:', err?.message || err);
    }
    // Best-effort and never blocks or discards the result.
    const logged = await appendCommandLog(commandLogDir, command, commandHash, result, Date.now() - started, redact);
    if (error) throw error;
    const extra = {};
    if (auditFailed) extra.auditFailed = true;
    if (!logged) extra.commandLogFailed = true;
    return Object.keys(extra).length ? { ...result, ...extra } : result;
  });
  shellTail = operation.catch(() => {});
  return operation;
}

function execute(command, cwd, timeoutMs, redact) {
  const keys = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'COMSPEC'];
  const env = Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]]));
  const windows = process.platform === 'win32';
  const executable = windows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe') : '/bin/sh';
  const args = windows ? ['-NoProfile', '-NonInteractive', '-Command', wrapPowerShell(command)] : ['-c', command];
  return new Promise((resolve) => {
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    let stdout = '', stderr = '', bytes = 0, completed = false, stopping = false, timedOut = false, outputLimit = false, cleanupTimer, drainTimer;
    const spawnedAt = Date.now();
    const child = spawn(executable, args, { cwd, env, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = (exitCode, signal) => {
      if (completed) return;
      completed = true; clearTimeout(timer); clearTimeout(cleanupTimer); clearTimeout(drainTimer);
      stdout += decoders.stdout.end(); stderr += decoders.stderr.end();
      const out = cut(redact(sanitizeOutput(stdout)), STDOUT_LIMIT);
      const err = cut(redact(sanitizeOutput(stderr)), STDERR_LIMIT);
      resolve({
        exitCode: timedOut ? 'TIMEOUT' : outputLimit ? 'OUTPUT_LIMIT' : exitCode,
        signal, timedOut,
        truncated: outputLimit || out.truncated || err.truncated,
        stdoutTruncated: outputLimit || out.truncated,
        stderrTruncated: err.truncated,
        stdout: out.text, stderr: err.text, untrusted: true
      });
    };
    const stop = () => {
      if (stopping || completed) return;
      stopping = true;
      // Kill the tree before killing the parent so Windows can still discover it.
      // Windows has no Job Object without a native addon. After taskkill /T /F we sweep once:
      // any live process whose ParentProcessId chain reaches the shell pid (and was created
      // after spawn, guarding against pid reuse) is force-stopped. LIMITATION: a descendant
      // whose intermediate parent already exited has a broken chain and cannot be found.
      if (windows && child.pid) {
        const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/taskkill.exe');
        execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }, () => {
          sweepDescendants(child.pid, spawnedAt, () => { if (!completed) child.kill(); });
        });
      } else if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
      // Escaped/detached grandchildren may retain handles. Never hold the queue forever.
      cleanupTimer = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); child.kill(); finish('TERMINATION_UNCERTAIN', null); }, 9000);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const append = (stream, chunk) => {
      if (completed) return;
      bytes += chunk.length;
      if (bytes > BYTE_LIMIT) { outputLimit = true; stop(); return; }
      if (stream === 'stdout') stdout += decoders.stdout.write(chunk); else stderr += decoders.stderr.write(chunk);
    };
    child.stdout.on('data', chunk => append('stdout', chunk));
    child.stderr.on('data', chunk => append('stderr', chunk));
    child.on('error', () => { stderr = 'Shell process could not start'; finish('SPAWN_ERROR', null); });
    const result = (code) => code ?? (timedOut ? 'TIMEOUT' : 'TERMINATED');
    // Resolve on process exit, not stdio close: a grandchild holding the pipe must not
    // turn a finished command into a timeout. Give the pipes a short grace to drain.
    child.on('exit', (code, signal) => {
      drainTimer = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); finish(result(code), signal); }, DRAIN_GRACE_MS);
    });
    child.on('close', (code, signal) => finish(result(code), signal));
  });
}

function sweepDescendants(rootPid, spawnedAt, done) {
  const script = `$ErrorActionPreference='SilentlyContinue';$min=[DateTimeOffset]::FromUnixTimeMilliseconds(${Number(spawnedAt) - 2000}).UtcDateTime;`
    + `$all=@(Get-CimInstance Win32_Process|Where-Object{$_.CreationDate -and $_.CreationDate.ToUniversalTime() -ge $min});`
    + `$ids=@(${Number(rootPid)});$grew=$true;while($grew){$grew=$false;foreach($p in $all){if(($ids -contains [int]$p.ParentProcessId) -and -not ($ids -contains [int]$p.ProcessId)){$ids+=[int]$p.ProcessId;$grew=$true}}}`
    + `foreach($id in $ids){if($id -ne ${Number(rootPid)}){Stop-Process -Id $id -Force}}`;
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 5000 }, () => done());
}

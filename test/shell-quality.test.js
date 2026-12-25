import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runShell, sanitizeOutput, commandLogStatus } from '../src/connectors/shell.js';

const windows = process.platform === 'win32';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shellq-'));
const okStore = { audit: async () => {} };
const run = (command, { timeoutMs = 15000, store = okStore, commandLogDir, redact = s => s } = {}) =>
  runShell({ command, cwd: dir, timeoutMs, store, context: { conversationId: 't' }, redact, commandLogDir });

test('utf-8 output survives', { skip: !windows }, async () => {
  const r = await run('Write-Output "é€✓"');
  assert.equal(r.stdout.trim(), 'é€✓');
});

test('native exit code is reported', { skip: !windows }, async () => {
  assert.equal((await run('cmd /c exit 5')).exitCode, 5);
  assert.equal((await run('exit 3')).exitCode, 3);
  assert.equal((await run('Write-Output ok')).exitCode, 0);
  assert.equal((await run('throw "boom"')).exitCode, 1);
});

test('truncation is flagged per stream', async () => {
  const out = await run(windows ? '[Console]::Out.Write(("a"*20000))' : "head -c 20000 /dev/zero | tr '\\0' a");
  assert.equal(out.stdout.length, 16000);
  assert.equal(out.truncated, true);
  assert.equal(out.stdoutTruncated, true);
  assert.equal(out.stderrTruncated, false);
  const small = await run('echo hi');
  assert.equal(small.truncated, false);
});

test('output limit still stops the command', async () => {
  const r = await run(windows ? '1..100000 | % { "line $_" }' : 'yes line');
  assert.equal(r.exitCode, 'OUTPUT_LIMIT');
  assert.equal(r.truncated, true);
});

test('audit failure after run keeps the result', async () => {
  let n = 0;
  const store = { audit: async () => { if (++n === 2) throw new Error('disk full'); } };
  const r = await run('echo done', { store });
  assert.match(r.stdout, /done/);
  assert.equal(r.auditFailed, true);
});

test('audit failure before run blocks the command', async () => {
  const marker = path.join(dir, 'blocked.txt');
  const store = { audit: async () => { throw new Error('no audit'); } };
  await assert.rejects(run(windows ? `Set-Content '${marker}' x` : `echo x > '${marker}'`, { store }));
  assert.equal(fs.existsSync(marker), false);
});

test('descendant holding the pipe does not cause TIMEOUT', { skip: !windows }, async () => {
  const started = Date.now();
  const r = await run("Start-Process cmd -ArgumentList '/c','ping -n 6 127.0.0.1 >nul' -NoNewWindow; echo done", { timeoutMs: 12000 });
  assert.equal(r.exitCode, 0);
  assert.equal(r.timedOut, false);
  assert.match(r.stdout, /done/);
  assert.ok(Date.now() - started < 5000);
});

test('real timeout kills the process tree', { skip: !windows }, async () => {
  const marker = path.join(dir, 'grandchild.txt');
  const r = await run(`Start-Process cmd -ArgumentList '/c','ping -n 4 127.0.0.1 >nul & echo x> "${marker}"' -NoNewWindow; Start-Sleep 30`, { timeoutMs: 1500 });
  assert.equal(r.exitCode, 'TIMEOUT');
  assert.equal(r.timedOut, true);
  await new Promise(res => setTimeout(res, 5000));
  assert.equal(fs.existsSync(marker), false);
});

test('sanitizeOutput strips ANSI and NUL and collapses CR progress', () => {
  assert.equal(sanitizeOutput('\u001b[31mred\u001b[0m\u001b]0;title\u0007 ok\0'), 'red ok');
  assert.equal(sanitizeOutput('10%\r50%\r100%\nnext\r\nend'), '100%\nnext\nend');
  assert.equal(sanitizeOutput('é€✓😀'), 'é€✓😀');
});

test('ANSI and CR spam are cleaned in real output', async () => {
  const r = await run(windows ? '$e=[char]27;[Console]::Out.Write("a`r`r`rb$e[31mX$e[0m")' : "printf 'a\\r\\rb\\033[31mX\\033[0m'");
  assert.equal(r.stdout.trim(), 'bX');
});

test('command log records a redacted, hashed line and survives failure', async () => {
  const logDir = path.join(dir, 'cmdlog');
  const r = await run('echo hunter2-value', { commandLogDir: logDir, redact: s => s.split('hunter2-value').join('[REDACTED]') });
  assert.equal(r.exitCode, 0);
  const lines = fs.readFileSync(path.join(logDir, 'shell-commands.log'), 'utf8').trim().split('\n');
  const entry = JSON.parse(lines.at(-1));
  assert.match(entry.sha256, /^[0-9a-f]{64}$/);
  assert.equal(entry.command, 'echo [REDACTED]');
  assert.equal(entry.exitCode, 0);
  assert.equal(entry.timedOut, false);
  assert.equal(entry.truncated, false);
  assert.ok(entry.time && typeof entry.durationMs === 'number');
  assert.equal(JSON.stringify(entry).includes('hunter2-value'), false);
  // Unwritable log location (a file where the directory should be): result is kept.
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const bad = await run('echo still-here', { commandLogDir: path.join(blocker, 'sub') });
  assert.match(bad.stdout, /still-here/);
  assert.equal(bad.commandLogFailed, true);
  // Not configured: silent skip, status unavailable.
  assert.equal((await run('echo x')).commandLogFailed, undefined);
  assert.equal(commandLogStatus(undefined).available, false);
  assert.equal(commandLogStatus(logDir).available, true);
});

test('command is truncated to 200 chars in the log', async () => {
  const logDir = path.join(dir, 'cmdlog2');
  await run(`echo ${'a'.repeat(400)}`, { commandLogDir: logDir });
  const entry = JSON.parse(fs.readFileSync(path.join(logDir, 'shell-commands.log'), 'utf8').trim());
  assert.equal(entry.command.length, 200);
});

test('secret-looking parent environment variables do not reach the child', async () => {
  const names = ['SHELLQ_TOKEN', 'SHELLQ_SECRET', 'SHELLQ_API_KEY', 'SHELLQ_PASSWORD', 'SHELLQ_AUTH', 'SHELLQ_SID'];
  for (const n of names) process.env[n] = 'leak-canary';
  try {
    const r = await run(windows ? 'Get-ChildItem Env: | % { "$($_.Name)=$($_.Value)" }' : 'env');
    assert.equal(r.stdout.includes('leak-canary'), false);
    for (const line of r.stdout.split(/\r?\n/)) assert.doesNotMatch(line.split('=')[0], /TOKEN|SECRET|KEY|PASSWORD|AUTH|SID/i);
  } finally { for (const n of names) delete process.env[n]; }
});

test('timeout leaves no descendant alive', { skip: !windows }, async () => {
  const pidFile = path.join(dir, 'gc.pid');
  const r = await run(`$p = Start-Process ping -ArgumentList '-n','40','127.0.0.1' -NoNewWindow -PassThru; Set-Content '${pidFile}' $p.Id; Start-Sleep 30`, { timeoutMs: 2500 });
  assert.equal(r.exitCode, 'TIMEOUT');
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(pid > 0);
  await new Promise(res => setTimeout(res, 1500));
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  assert.equal(alive, false);
});

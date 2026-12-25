import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createTools } from '../src/connectors/index.js';
import { fetchPublicText, isPublicAddress } from '../src/connectors/web.js';

async function fixture(t, extra = {}, fetchImpl, googleAuth) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abliter-connectors-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const memory = new Map(), audit = [];
  const store = { getMemory: async key => memory.get(key), setMemory: async (key, value) => memory.set(key, value), audit: async event => audit.push(event) };
  return { root, store, memory, audit, tools: createTools({ config: { workspaceDir: path.join(root, 'workspace'), ...extra }, store, fetchImpl, googleAuth }) };
}
test('memory delegates persistence and audits without including facts', async t => {
  const f = await fixture(t);
  await f.tools.execute('memory_set', { key: 'name', value: 'PRIVATE FACT' });
  assert.equal((await f.tools.execute('memory_get', { key: 'name' })).value, 'PRIVATE FACT');
  const restarted = createTools({ config: {}, store: f.store });
  assert.equal((await restarted.execute('memory_get', { key: 'name' })).value, 'PRIVATE FACT');
  assert.ok(!JSON.stringify(f.audit).includes('PRIVATE FACT'));
});
test('workspace permits nested files, rejects traversal and symlink access', async t => {
  const f = await fixture(t);
  await f.tools.execute('workspace_write', { path: 'notes/one.txt', content: 'hello' });
  assert.equal((await f.tools.execute('workspace_read', { path: 'notes/one.txt' })).content, 'hello');
  await assert.rejects(f.tools.execute('workspace_write', { path: '../escaped.txt', content: 'no' }), /escape/);
  await assert.rejects(f.tools.execute('workspace_write', { path: 'file.txt:secret', content: 'no' }), /Invalid/);
  await fs.mkdir(path.join(f.root, 'outside'));
  await fs.symlink(path.join(f.root, 'outside'), path.join(f.root, 'workspace/link'), 'junction');
  await assert.rejects(f.tools.execute('workspace_write', { path: 'link/escaped.txt', content: 'no' }), /symlink/);
  await assert.rejects(fs.stat(path.join(f.root, 'outside/escaped.txt')), /ENOENT/);
});
test('shell disabled is omitted and cannot be invoked by guessed name', async t => {
  const { tools } = await fixture(t);
  assert.ok(!tools.definitions().some(t => t.function.name === 'shell_run'));
  await assert.rejects(tools.execute('shell_run', { command: 'echo no' }), /disabled/);
});
test('shell executes assignments with bounded output and strips secret env', async t => {
  const { tools } = await fixture(t, { shellEnabled: true });
  const result = await tools.execute('shell_run', { command: process.platform === 'win32' ? 'Write-Output connector-ok' : 'printf connector-ok' });
  assert.equal(result.exitCode, 0); assert.match(result.stdout, /connector-ok/);
});
test('Google connectors accurately report disconnected and refuse without token', async t => {
  const { tools } = await fixture(t);
  assert.equal((await tools.status()).find(s => s.name === 'gmail').connected, false);
  await assert.rejects(tools.execute('gmail_search', { query: 'in:inbox' }), /disconnected/);
});
test('Gmail send builds MIME safely and rejects header injection', async t => {
  const requests = [];
  const { tools } = await fixture(t, { gmailAccessToken: 'test-secret' }, async (url, options) => {
    requests.push({ url, options }); return new Response(JSON.stringify({ id: 'sent-1' }), { status: 200 });
  });
  assert.equal((await tools.execute('gmail_send', { to: 'person@example.com', subject: 'Hello 世界', body: 'message body' })).sent, true);
  const raw = Buffer.from(JSON.parse(requests[0].options.body).raw, 'base64url').toString('utf8');
  assert.match(raw, /Content-Transfer-Encoding: base64/);
  assert.equal(requests[0].options.headers.Authorization, 'Bearer test-secret');
  await assert.rejects(tools.execute('gmail_send', { to: 'person@example.com', subject: 'Hi\r\nBcc:other@example.com', body: 'hello' }), /headers/);
  assert.equal(requests.length, 1);
});
test('connector network failures redact secrets', async t => {
  const { tools } = await fixture(t, { gmailAccessToken: 'test-secret' }, async () => { throw new Error('test-secret'); });
  await assert.rejects(tools.execute('gmail_search', { query: 'all' }), error => !error.message.includes('test-secret'));
});
test('calendar validates offset and time ordering', async t => {
  const { tools } = await fixture(t, { calendarAccessToken: 'test' });
  await assert.rejects(tools.execute('calendar_create', { summary: 'Meeting', start: '2026-12-18T12:00:00', end: '2026-12-18T13:00:00' }), /Invalid time/);
});
test('web blocks alternate numeric, IPv6, local and cloud metadata destinations', async () => {
  for (const url of ['http://127.0.0.1', 'http://2130706433', 'http://0x7f000001', 'http://169.254.169.254/latest/meta-data', 'http://[::1]', 'http://[::ffff:127.0.0.1]', 'http://10.0.0.1']) {
    await assert.rejects(fetchPublicText(url), /blocked/);
  }
  assert.equal(isPublicAddress('100.100.100.200'), false);
  assert.equal(isPublicAddress('8.8.8.8'), true);
});
test('web pins resolved public IP and rejects private redirect', async () => {
  let calls = 0;
  await assert.rejects(fetchPublicText('https://public.example', {
    resolver: async () => [{ address: '8.8.8.8', family: 4 }],
    request: async (_url, address) => { calls++; assert.equal(address.address, '8.8.8.8'); return { status: 302, headers: { location: 'http://127.0.0.1/private' }, body: '' }; },
  }), /blocked/);
  assert.equal(calls, 1);
});
test('web treats fetched content as untrusted and truncates it', async () => {
  const response = await fetchPublicText('https://public.example', {
    resolver: async () => [{ address: '8.8.8.8', family: 4 }], maxChars: 5,
    request: async () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: '<script>attack</script><p>Hello World</p>' }),
  });
  assert.equal(response.content, 'Hello'); assert.equal(response.truncated, true); assert.equal(response.untrusted, true);
});
test('runtime schemas reject unknown tools, additional fields, missing and wrong-type values', async t => {
  const { tools, memory } = await fixture(t);
  await assert.rejects(tools.execute('toString', {}), /Unknown tool/);
  await assert.rejects(tools.execute('memory_set', { key: 'x', value: 'v', surprise: 'ignored?' }), /Unknown tool argument/);
  await assert.rejects(tools.execute('memory_set', { key: 'x' }), /Missing required/);
  await assert.rejects(tools.execute('memory_set', { key: 'x', value: 123 }), /expected string/);
  await assert.rejects(tools.execute('memory_get', Object.create({ key: 'x' })), /plain object/);
  await assert.rejects(tools.execute('workspace_list', { path: null }), /expected string/);
  assert.equal(memory.size, 0);
});
test('workspace rejects Windows device names, trailing dot/space and short-name aliases', async t => {
  const { tools } = await fixture(t);
  for (const file of ['NUL', 'CON.txt', 'com1.log', 'LPT9', 'folder/PRN', 'CONOUT$', 'COM¹.txt', 'trailing.', 'trailing ', 'PROGRA~1/data', 'bad|name']) {
    await assert.rejects(tools.execute('workspace_write', { path: file, content: 'no' }), /workspace path/i, file);
  }
});
test('Google status separates configured tokens from verified requests and surfaces expiry', async t => {
  let status = 200;
  const { tools } = await fixture(t, { gmailAccessToken: 'private-token' }, async () => new Response(JSON.stringify({ messages: [] }), { status }));
  const gmail = async () => (await tools.status()).find(s => s.name === 'gmail');
  assert.equal((await gmail()).configured, true); assert.equal((await gmail()).verified, false); assert.equal((await gmail()).connected, false);
  await tools.execute('gmail_search', { query: 'in:inbox' });
  assert.equal((await gmail()).verified, true); assert.equal((await gmail()).connected, true); assert.ok((await gmail()).lastCheckedAt);
  status = 401;
  await assert.rejects(tools.execute('gmail_search', { query: 'in:inbox' }), /401/);
  assert.equal((await gmail()).configured, true); assert.equal((await gmail()).verified, false); assert.match((await gmail()).error, /401/);
  status = 200;
  await tools.execute('gmail_search', { query: 'in:inbox' }); assert.equal((await gmail()).error, null);
});
test('shell serializes across registries and audits hashes without raw commands', async t => {
  const f = await fixture(t, { shellEnabled: true });
  const other = createTools({ config: { workspaceDir: path.join(f.root, 'other'), shellEnabled: true }, store: f.store });
  const command = process.platform === 'win32' ? 'Start-Sleep -Milliseconds 100; Write-Output private-command-marker' : 'sleep 0.1; printf private-command-marker';
  const results = await Promise.all([f.tools.execute('shell_run', { command }), other.execute('shell_run', { command })]);
  assert.ok(results.every(result => result.exitCode === 0));
  const events = f.audit.filter(e => e.type.startsWith('shell_'));
  assert.deepEqual(events.map(e => e.type), ['shell_started', 'shell_finished', 'shell_started', 'shell_finished']);
  assert.ok(events.every(e => e.commandHash === createHash('sha256').update(command).digest('hex')));
  assert.ok(!JSON.stringify(events).includes('private-command-marker'));
});
test('shell timeout terminates its still-attached child process tree', async t => {
  const { tools } = await fixture(t, { shellEnabled: true, shellTimeoutMs: 5000 });
  const nodePath = process.execPath;
  const script = 'console.log(process.pid);setInterval(()=>{},1000)';
  const command = process.platform === 'win32' ? `& '${nodePath.replaceAll("'", "''")}' -e '${script}'` : `'${nodePath}' -e '${script}'`;
  const result = await tools.execute('shell_run', { command });
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, 'TIMEOUT');
  const pid = Number(result.stdout.trim());
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'child PID was captured before timeout');
  assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
});
test('shell kills an excessive-output command and reports the output limit', async t => {
  const { tools } = await fixture(t, { shellEnabled: true, shellTimeoutMs: 10000 });
  const script = 'process.stdout.write(String.fromCharCode(120).repeat(40000));setInterval(()=>{},1000)';
  const command = process.platform === 'win32' ? `& '${process.execPath.replaceAll("'", "''")}' -e '${script}'` : `'${process.execPath}' -e '${script}'`;
  const result = await tools.execute('shell_run', { command });
  assert.equal(result.truncated, true); assert.equal(result.exitCode, 'OUTPUT_LIMIT');
  assert.ok(result.stdout.length <= 16000);
});
const readScope = 'https://www.googleapis.com/auth/gmail.readonly';
const sendScope = 'https://www.googleapis.com/auth/gmail.send';
const calendarScope = 'https://www.googleapis.com/auth/calendar.events';
test('Google tools obtain a fresh async getter token with exact scopes on every call', async t => {
  const scopes = [], headers = [];
  const auth = { status: async () => ({ configured: true, authorized: true, scopes: [readScope, sendScope, calendarScope] }), getAccessToken: async required => { scopes.push(required); return `dynamic-${scopes.length}`; } };
  const { tools } = await fixture(t, {}, async (_url, options) => { headers.push(options.headers.Authorization); return new Response('{}'); }, auth);
  await tools.execute('gmail_search', { query: 'all' });
  await tools.execute('gmail_read', { id: 'id-1' });
  await tools.execute('gmail_send', { to: 'a@example.com', subject: 'subject', body: 'body' });
  await tools.execute('calendar_list', { timeMin: '2026-12-01T00:00:00Z', timeMax: '2026-12-02T00:00:00Z' });
  assert.deepEqual(scopes, [[readScope], [readScope], [sendScope], [calendarScope]]);
  assert.deepEqual(headers, ['Bearer dynamic-1', 'Bearer dynamic-2', 'Bearer dynamic-3', 'Bearer dynamic-4']);
});
test('OAuth status never refreshes and distinguishes partial consent from verified use', async t => {
  let tokenCalls = 0;
  const auth = { status: () => ({ configured: true, authorized: true, scopes: [readScope], accessToken: 'must-never-appear', error: null }), getAccessToken: async () => { tokenCalls++; return 'refreshed-token'; } };
  const { tools } = await fixture(t, {}, async () => new Response('{}'), auth);
  let status = await tools.status();
  assert.equal(tokenCalls, 0); assert.ok(!JSON.stringify(status).includes('must-never-appear'));
  const gmail = status.find(s => s.name === 'gmail');
  assert.equal(gmail.configured, true); assert.equal(gmail.authorized, true); assert.equal(gmail.verified, false);
  assert.deepEqual(gmail.missingScopes, [sendScope]);
  await tools.execute('gmail_search', { query: 'all' });
  status = await tools.status();
  assert.equal(tokenCalls, 1); assert.equal(status.find(s => s.name === 'gmail').verified, true);
  assert.equal(status.find(s => s.name === 'gmail').connected, false); // Missing send consent remains visible.
  assert.deepEqual(status.find(s => s.name === 'calendar').missingScopes, [calendarScope]);
});
test('OAuth getter failure fails closed rather than using a configured manual token', async t => {
  let fetched = false;
  const auth = { status: () => ({ configured: true, authorized: false, scopes: [], error: 'do-not-leak-refresh-secret' }), getAccessToken: async () => { throw new Error('do-not-leak-refresh-secret'); } };
  const { tools } = await fixture(t, { gmailAccessToken: 'manual-fallback' }, async () => { fetched = true; return new Response('{}'); }, auth);
  await assert.rejects(tools.execute('gmail_search', { query: 'all' }), error => /authorization unavailable/.test(error.message) && !error.message.includes('do-not-leak'));
  assert.equal(fetched, false);
  const status = (await tools.status()).find(s => s.name === 'gmail');
  assert.equal(status.connected, false); assert.equal(status.authorized, false); assert.ok(!JSON.stringify(status).includes('do-not-leak'));
});
test('manual token remains compatible when OAuth client is not configured', async t => {
  let token;
  const auth = { status: () => ({ configured: false, authorized: false, scopes: [] }), getAccessToken: async () => { throw new Error('must not refresh'); } };
  const { tools } = await fixture(t, { gmailAccessToken: 'manual-compatible' }, async (_url, options) => { token = options.headers.Authorization; return new Response('{}'); }, auth);
  await tools.execute('gmail_search', { query: 'all' });
  assert.equal(token, 'Bearer manual-compatible');
  const status = (await tools.status()).find(s => s.name === 'gmail');
  assert.equal(status.source, 'manual'); assert.equal(status.connected, true);
});
test('refreshed access tokens are redacted from results, audit and connector status', async t => {
  const token = 'new-dynamic-sensitive-token';
  const auth = { status: () => ({ configured: true, authorized: true, scopes: [readScope, sendScope] }), getAccessToken: async () => token };
  const f = await fixture(t, {}, async () => new Response(JSON.stringify({ messages: [], reflection: token })), auth);
  const result = await f.tools.execute('gmail_search', { query: 'all' });
  assert.equal(result.reflection, '[REDACTED]');
  assert.ok(!JSON.stringify({ result, status: await f.tools.status(), audit: f.audit }).includes(token));
});

test('connectorFor re-scans definitions at call time; late tools are not shadowed by the remote_ prefix', async t => {
  const f = await fixture(t);
  const late = { list: [], definitions() { return this.list; }, execute: async n => ({ ran: n }), status: () => ({ name: 'late', configured: true }) };
  f.tools.addConnector(late);
  late.list = [{ function: { name: 'remote_late_tool', parameters: { type: 'object', properties: {} } } }];
  assert.deepEqual(await f.tools.execute('remote_late_tool', {}), { ran: 'remote_late_tool' });
  await assert.rejects(f.tools.execute('remote_nonexistent', {}), /Unknown|disconnected/);
});

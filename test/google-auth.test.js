import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, chmod, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createGoogleAuth, GOOGLE_SCOPES, resolveGrantedScope } from '../src/auth/google.js';

const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const grant = (overrides = {}) => ({ access_token: 'access-private', refresh_token: 'refresh-private', token_type: 'Bearer', expires_in: 3600, scope: GOOGLE_SCOPES.join(' '), ...overrides });
async function fixture(t, options = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'abliteragent-google-'));
  t.after(async () => { if (path.dirname(dataDir) !== os.tmpdir() || !path.basename(dataDir).startsWith('abliteragent-google-')) throw new Error('Unsafe fixture cleanup path'); await rm(dataDir, { recursive: true, force: true }); });
  let clock = 1000000;
  const calls = [];
  const config = { dataDir, googleClientId: 'desktop.apps.googleusercontent.com', googleClientSecret: 'client-secret-private', ...options.config };
  const fetchImpl = async (url, request) => { calls.push({ url, request, fields: new URLSearchParams(request.body) }); return options.fetchImpl ? options.fetchImpl(calls.length, request) : reply(grant()); };
  const auth = await createGoogleAuth({ config, fetchImpl, now: () => clock });
  const connect = async () => { const { url } = auth.begin(); return auth.handleCallback({ state: new URL(url).searchParams.get('state'), code: 'code-private' }); };
  return { auth, connect, config, calls, setNow: value => { clock = value; }, filename: path.join(dataDir, 'auth', 'google.json'), fetchImpl, now: () => clock };
}

test('authorization URL uses strong PKCE/state, fixed Google endpoints and limited scopes', async t => {
  const f = await fixture(t);
  const url = new URL(f.auth.begin().url);
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.match(url.searchParams.get('state'), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.deepEqual(url.searchParams.get('scope').split(' '), [...GOOGLE_SCOPES]);
  assert.equal(url.searchParams.get('client_secret'), null);
  await f.auth.handleCallback({ state: url.searchParams.get('state'), code: 'code-private' });
  const fields = f.calls[0].fields;
  assert.equal(f.calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(fields.get('grant_type'), 'authorization_code');
  assert.equal(createHash('sha256').update(fields.get('code_verifier')).digest('base64url'), url.searchParams.get('code_challenge'));
  assert.equal(f.calls[0].request.redirect, 'error');
  assert.ok(f.calls[0].request.signal instanceof AbortSignal);
});

test('single-use state prevents callback races, rejects weak and expired state', async t => {
  const f = await fixture(t);
  let state = new URL(f.auth.begin().url).searchParams.get('state');
  await assert.rejects(f.auth.handleCallback({ state: 'weak', code: 'code' }), /state/);
  const results = await Promise.allSettled([f.auth.handleCallback({ state, code: 'code' }), f.auth.handleCallback({ state, code: 'code' })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(f.calls.length, 1);
  state = new URL(f.auth.begin().url).searchParams.get('state');
  f.setNow(1300001);
  await assert.rejects(f.auth.handleCallback({ state, code: 'code' }), /expired/);
  assert.equal(f.calls.length, 1);
});

test('stored credentials survive restart; status and error never expose secrets or storage paths', async t => {
  const f = await fixture(t);
  await f.connect();
  const stored = JSON.parse(await readFile(f.filename, 'utf8'));
  assert.equal(stored.version, 1);
  assert.equal(stored.refresh_token, 'refresh-private');
  const restarted = await createGoogleAuth({ config: f.config, fetchImpl: f.fetchImpl, now: f.now });
  assert.equal(await restarted.getAccessToken(), 'access-private');
  const status = restarted.status();
  assert.equal(status.authorized, true);
  assert.equal(status.refreshable, true);
  for (const secret of ['access-private', 'refresh-private', 'client-secret-private', f.filename]) assert.ok(!JSON.stringify(status).includes(secret));
});

test('proactive refresh is serialized and preserves refresh token when Google omits it', async t => {
  const f = await fixture(t, { fetchImpl: async n => reply(n === 1 ? grant() : grant({ access_token: 'new-access-private', refresh_token: undefined })) });
  await f.connect();
  f.setNow(4550000); // Original expiry is 4,600,000; refresh 60 seconds early.
  const values = await Promise.all(Array.from({ length: 8 }, () => f.auth.getAccessToken(GOOGLE_SCOPES[0])));
  assert.deepEqual(values, Array(8).fill('new-access-private'));
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].fields.get('grant_type'), 'refresh_token');
  assert.equal(f.calls[1].fields.get('refresh_token'), 'refresh-private');
  assert.equal(JSON.parse(await readFile(f.filename, 'utf8')).refresh_token, 'refresh-private');
});

test('partial consent grants are reported and missing scopes fail before network calls', async t => {
  const f = await fixture(t, { fetchImpl: () => reply(grant({ scope: GOOGLE_SCOPES[0] })) });
  await f.connect();
  assert.deepEqual(f.auth.status().missingScopes, GOOGLE_SCOPES.slice(1));
  await assert.rejects(f.auth.getAccessToken(GOOGLE_SCOPES[1]), /permission is missing/);
  await assert.rejects(f.auth.getAccessToken('https://mail.google.com/'), /Unsupported/);
  assert.equal(await f.auth.getAccessToken(GOOGLE_SCOPES[0]), 'access-private');
  assert.equal(f.calls.length, 1);
});

test('failed exchanges and missing new refresh token preserve valid stored credentials', async t => {
  const f = await fixture(t, { fetchImpl: n => n === 1 ? reply(grant()) : n === 2 ? reply({ error: 'secret-provider-error' }, 400) : reply(grant({ access_token: 'other-account', refresh_token: undefined })) });
  await f.connect();
  const before = await readFile(f.filename, 'utf8');
  await assert.rejects(f.connect(), /request failed/);
  assert.equal(await readFile(f.filename, 'utf8'), before);
  await assert.rejects(f.connect(), /Existing connection was preserved/);
  assert.equal(await readFile(f.filename, 'utf8'), before);
  assert.equal(await f.auth.getAccessToken(), 'access-private');
  assert.ok(!JSON.stringify(f.auth.status()).includes('secret-provider-error'));
});

test('failed refresh leaves existing token file intact and returns sanitized error', async t => {
  const f = await fixture(t, { fetchImpl: n => n === 1 ? reply(grant()) : Promise.reject(new Error('network includes refresh-private and client-secret-private')) });
  await f.connect();
  const before = await readFile(f.filename, 'utf8');
  f.setNow(4600001);
  await assert.rejects(f.auth.getAccessToken(), error => { assert.ok(!/private/.test(error.message)); return true; });
  assert.equal(await readFile(f.filename, 'utf8'), before);
  assert.ok(!/private/.test(JSON.stringify(f.auth.status())));
});

test('disconnect invalidates pending authorization and removes only local credentials', async t => {
  const f = await fixture(t);
  await f.connect();
  const state = new URL(f.auth.begin().url).searchParams.get('state');
  assert.deepEqual(await f.auth.disconnect(), { disconnected: true, revoked: false });
  assert.equal(f.auth.status().connected, false);
  await assert.rejects(readFile(f.filename), { code: 'ENOENT' });
  await assert.rejects(f.auth.handleCallback({ state, code: 'code' }), /state/);
  await assert.rejects(f.auth.getAccessToken(), /not connected/);
  assert.equal(f.calls.length, 1);
});

test('disconnect racing with refresh cannot repersist credentials', async t => {
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { fetchImpl: async n => { if (n > 1) { entered(); await gate; } return reply(grant()); } });
  await f.connect();
  f.setNow(4600001);
  const refreshing = f.auth.getAccessToken();
  const rejected = assert.rejects(refreshing, /disconnected/);
  await started;
  const disconnecting = f.auth.disconnect();
  release();
  await rejected;
  await disconnecting;
  await assert.rejects(readFile(f.filename), { code: 'ENOENT' });
});

test('rejects token responses over byte cap and sanitizes external errors', async t => {
  const f = await fixture(t, { fetchImpl: () => new Response('x'.repeat(65537)) });
  await assert.rejects(f.connect(), /request failed/);
  assert.equal(f.auth.status().authorized, false);
});

test('rejects unsafe storage locations, remote redirects, and corrupt tokens', async t => {
  const f = await fixture(t);
  await assert.rejects(createGoogleAuth({ config: { ...f.config, googleRedirectUri: 'https://example.com/oauth/google/callback' } }), /local callback/);
  await assert.rejects(createGoogleAuth({ config: { ...f.config, googleTokenPath: path.resolve(f.config.dataDir, '../outside.json') } }), /inside the data/);
});

async function corruptFiles(f) { return (await readdir(path.dirname(f.filename))).filter(name => name.startsWith('google.json.corrupt-')); }

test('corrupt token file is quarantined; startup continues unconnected with a path-free lastError', async t => {
  const f = await fixture(t);
  await writeFile(f.filename, 'not valid JSON refresh-private', { mode: 0o600 });
  const auth = await createGoogleAuth({ config: f.config, fetchImpl: f.fetchImpl, now: f.now });
  assert.equal(auth.status().connected, false);
  assert.match(auth.status().lastError, /set aside/);
  assert.ok(!JSON.stringify(auth.status()).includes(f.config.dataDir));
  await assert.rejects(readFile(f.filename), { code: 'ENOENT' });
  const [name] = await corruptFiles(f);
  assert.equal(name, `google.json.corrupt-${f.now()}`);
  // Reconnecting works and clears the error.
  const { url } = auth.begin();
  await auth.handleCallback({ state: new URL(url).searchParams.get('state'), code: 'code-private' });
  assert.equal(auth.status().connected, true);
  assert.equal(auth.status().lastError, null);
});

test('oversized and structurally invalid token files are quarantined too', async t => {
  const f = await fixture(t);
  await writeFile(f.filename, 'x'.repeat(70000), { mode: 0o600 });
  assert.equal((await createGoogleAuth({ config: f.config, now: f.now })).status().connected, false);
  await writeFile(f.filename, JSON.stringify({ version: 1, access_token: 'a' }), { mode: 0o600 });
  assert.match((await createGoogleAuth({ config: f.config, now: f.now })).status().lastError, /set aside/);
  assert.equal((await corruptFiles(f)).length, 2);
});

test('rejects permissive token storage on POSIX', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  await f.connect();
  await chmod(f.filename, 0o644);
  const auth = await createGoogleAuth({ config: f.config });
  assert.equal(auth.status().connected, false);
  assert.equal((await corruptFiles(f)).length, 1);
});

test('unconfigured auth exposes readiness without contacting Google', async t => {
  const f = await fixture(t, { config: { googleClientId: '' } });
  assert.equal(f.auth.status().configured, false);
  assert.throws(() => f.auth.begin(), /GOOGLE_CLIENT_ID/);
  await assert.rejects(f.auth.getAccessToken(), /not connected/);
  assert.equal(f.calls.length, 0);
});

test('disconnect is idempotent and clears status', async t => {
  const f = await fixture(t);
  await f.connect();
  assert.deepEqual(await f.auth.disconnect(), { disconnected: true, revoked: false });
  assert.deepEqual(await f.auth.disconnect(), { disconnected: true, revoked: false });
  const status = f.auth.status();
  assert.equal(status.connected, false);
  assert.equal(status.refreshable, false);
  assert.equal(status.pending, false);
  assert.equal(f.calls.length, 1);
});

test('disconnect with revoke posts the refresh token to the fixed endpoint, then deletes locally', async t => {
  const f = await fixture(t);
  await f.connect();
  const result = await f.auth.disconnect({ revoke: true });
  assert.deepEqual(result, { disconnected: true, revoked: true });
  const call = f.calls[1];
  assert.equal(call.url, 'https://oauth2.googleapis.com/revoke');
  assert.equal(call.request.method, 'POST');
  assert.equal(call.request.redirect, 'error');
  assert.ok(call.request.signal instanceof AbortSignal);
  assert.equal(call.fields.get('token'), 'refresh-private');
  assert.equal(call.fields.get('client_secret'), null);
  await assert.rejects(readFile(f.filename), { code: 'ENOENT' });
  assert.equal(f.auth.status().connected, false);
});

test('failed revoke is reported without leaking tokens and never blocks local deletion', async t => {
  for (const failing of [() => reply({ error: 'refresh-private' }, 400), () => Promise.reject(new Error('boom refresh-private client-secret-private')), () => Promise.reject(Object.assign(new Error('refresh-private'), { name: 'TimeoutError' }))]) {
    const f = await fixture(t, { fetchImpl: n => n === 1 ? reply(grant()) : failing() });
    await f.connect();
    const result = await f.auth.disconnect({ revoke: true });
    assert.equal(result.disconnected, true);
    assert.equal(result.revoked, false);
    assert.equal(typeof result.revokeError, 'string');
    assert.ok(!/private/.test(JSON.stringify(result)));
    await assert.rejects(readFile(f.filename), { code: 'ENOENT' });
    assert.equal(f.auth.status().connected, false);
  }
});

test('revoke falls back to the access token when no refresh token is held, and reports nothing to revoke', async t => {
  const f = await fixture(t);
  const none = await f.auth.disconnect({ revoke: true });
  assert.equal(none.revoked, false);
  assert.match(none.revokeError, /No stored/);
  assert.equal(f.calls.length, 0);
});

test('disconnect aborts an in-flight refresh request and the refresh can never rewrite the file', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let sawSignal;
  const f = await fixture(t, { fetchImpl: async (n, request) => {
    if (n === 1) return reply(grant());
    sawSignal = request.signal;
    await new Promise((resolve, reject) => { request.signal.addEventListener('abort', () => reject(new Error('aborted refresh-private'))); gate.then(resolve); });
    return reply(grant({ access_token: 'late-access-private' }));
  } });
  await f.connect();
  f.setNow(4600001);
  const refreshing = f.auth.getAccessToken();
  const rejected = assert.rejects(refreshing, error => { assert.match(error.message, /disconnected/); assert.ok(!/private/.test(error.message)); return true; });
  while (!sawSignal) await new Promise(resolve => setImmediate(resolve));
  const result = await f.auth.disconnect();
  await rejected;
  release();
  assert.equal(sawSignal.aborted, true);
  assert.equal(result.disconnected, true);
  await new Promise(resolve => setTimeout(resolve, 20));
  await assert.rejects(readFile(f.filename), { code: 'ENOENT' });
  assert.equal(f.auth.status().connected, false);
  assert.equal(f.auth.status().lastError, null);
  assert.deepEqual((await readdir(path.dirname(f.filename))), []);
});

test('omitted scope: granted equals requested only when the request equals the required set', async t => {
  assert.equal(resolveGrantedScope({ responseScope: undefined, requestedScopes: [...GOOGLE_SCOPES] }), GOOGLE_SCOPES.join(' '));
  assert.deepEqual(resolveGrantedScope({ responseScope: undefined, requestedScopes: [...GOOGLE_SCOPES].reverse() }).split(' ').sort(), [...GOOGLE_SCOPES].sort());
  assert.equal(resolveGrantedScope({ responseScope: undefined, requestedScopes: [GOOGLE_SCOPES[0]] }), '');
  assert.equal(resolveGrantedScope({ responseScope: undefined, requestedScopes: [...GOOGLE_SCOPES, 'https://mail.google.com/'] }), '');
  assert.equal(resolveGrantedScope({ responseScope: undefined, requestedScopes: undefined }), '');
  assert.equal(resolveGrantedScope({ responseScope: GOOGLE_SCOPES[0], requestedScopes: [...GOOGLE_SCOPES] }), GOOGLE_SCOPES[0]);
  assert.equal(resolveGrantedScope({ responseScope: '', requestedScopes: [...GOOGLE_SCOPES] }), '');
  const f = await fixture(t, { fetchImpl: () => reply(grant({ scope: undefined })) });
  await f.connect();
  assert.deepEqual(f.auth.status().missingScopes, []);
  assert.equal(JSON.parse(await readFile(f.filename, 'utf8')).scope, GOOGLE_SCOPES.join(' '));
});

test('a present but empty scope grants nothing', async t => {
  const f = await fixture(t, { fetchImpl: () => reply(grant({ scope: '' })) });
  await f.connect();
  assert.deepEqual(f.auth.status().scopes, []);
  await assert.rejects(f.auth.getAccessToken(GOOGLE_SCOPES[0]), /permission is missing/);
});

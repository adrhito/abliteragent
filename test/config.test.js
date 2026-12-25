import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { setup } from '../scripts/setup.js';
import { runDoctor } from '../scripts/doctor.js';

const base = { ADMIN_TOKEN: 'a'.repeat(64) };

test('defaults keep inference local and billable SMS disabled', () => {
  const config = loadConfig(base);
  assert.equal(config.modelBaseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(config.modelName, 'huihui_ai/qwen3-abliterated:4b');
  assert.equal(config.smsEnabled, false);
  assert.equal(config.shellEnabled, true);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3210);
  assert.equal(config.webhookPort, 3211);
  assert.ok(path.isAbsolute(config.workspaceDir));
});

test('requires loopback administration and distinct valid webhook port', () => {
  for (const host of ['0.0.0.0', '192.168.1.1', 'example.com', '127.0.0.256', 'user@localhost']) assert.throws(() => loadConfig({ ...base, HOST: host }), /HOST/);
  for (const host of ['127.0.0.1', 'localhost', '::1']) assert.equal(loadConfig({ ...base, HOST: host }).host, host);
  assert.throws(() => loadConfig({ ...base, WEBHOOK_PORT: '3210' }), /differ/);
  assert.throws(() => loadConfig({ ...base, WEBHOOK_PORT: '65536' }), /WEBHOOK_PORT/);
  assert.equal(loadConfig({ ...base, WEBHOOK_PORT: '3212' }).webhookPort, 3212);
});

test('requires strong admin token and rejects invalid bounds or boolean values without printing values', () => {
  for (const extra of [{ ADMIN_TOKEN: 'short-secret' }, { PORT: '0' }, { MAX_TOOL_STEPS: '200' }, { SMS_ENABLED: 'yes' }, { MODEL_TOOL_MODE: 'bad' }, { SHELL_TIMEOUT_MS: '1e6' }]) {
    assert.throws(() => loadConfig({ ...base, ...extra }), error => {
      assert.equal(error.name, 'ConfigError');
      assert.ok(error.issues.length);
      assert.ok(!error.message.includes('short-secret'));
      return true;
    });
  }
});

test('remote inference requires deliberate opt-in and emits cost/privacy notice', () => {
  assert.throws(() => loadConfig({ ...base, MODEL_BASE_URL: 'https://example.com/v1' }), /ALLOW_REMOTE_MODEL/);
  const config = loadConfig({ ...base, MODEL_BASE_URL: 'https://example.com/v1/', ALLOW_REMOTE_MODEL: 'true' });
  assert.equal(config.modelBaseUrl, 'https://example.com/v1');
  assert.match(config.warnings[0], /charges/);
  for (const value of ['http://user:secret@localhost/v1', 'file:///tmp/model', 'http://localhost/v1?key=secret']) assert.throws(() => loadConfig({ ...base, MODEL_BASE_URL: value }), /MODEL_BASE_URL/);
});

test('Google OAuth client uses private local storage and an exact loopback callback', () => {
  const config = loadConfig({ ...base, GOOGLE_CLIENT_ID: '123-test.apps.googleusercontent.com', PORT: '4321' });
  assert.equal(config.googleRedirectUri, 'http://127.0.0.1:4321/oauth/google/callback');
  assert.equal(config.googleTokenPath, path.join(config.dataDir, 'auth', 'google.json'));
  assert.throws(() => loadConfig({ ...base, GOOGLE_REDIRECT_URI: 'https://external.example/callback' }), /GOOGLE_REDIRECT_URI/);
  assert.throws(() => loadConfig({ ...base, GOOGLE_CLIENT_ID: 'not-a-google-client' }), /GOOGLE_CLIENT_ID/);
  assert.throws(() => loadConfig({ ...base, GOOGLE_CLIENT_SECRET: 'private\nvalue' }), error => /GOOGLE_CLIENT_SECRET/.test(error.message) && !error.message.includes('private'));
});

test('SMS enablement fails closed until all credentials and owner are configured', () => {
  assert.throws(() => loadConfig({ ...base, SMS_ENABLED: 'true' }), error => {
    for (const name of ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER', 'OWNER_PHONES', 'PUBLIC_BASE_URL']) assert.match(error.message, new RegExp(name));
    return true;
  });
  const enabled = { ...base, SMS_ENABLED: 'true', TWILIO_ACCOUNT_SID: 'AC' + '1'.repeat(32), TWILIO_AUTH_TOKEN: 'secret-auth-token'.repeat(2), TWILIO_PHONE_NUMBER: '+15555550123', OWNER_PHONES: '+15555550124, +15555550124', PUBLIC_BASE_URL: 'https://example.com/' };
  const config = loadConfig(enabled);
  assert.deepEqual(config.ownerPhones, ['+15555550124']);
  assert.equal(config.publicBaseUrl, 'https://example.com');
  assert.ok(config.warnings.some(warning => /billable/.test(warning)));
  assert.throws(() => loadConfig({ ...enabled, PUBLIC_BASE_URL: 'http://example.com' }), /HTTPS/);
  assert.throws(() => loadConfig({ ...enabled, PUBLIC_BASE_URL: 'https://example.com/path' }), /without a path/);
});

test('setup creates a random token, preserves existing configuration, and never logs secrets', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'abliteragent-setup-'));
  try {
    await writeFile(path.join(cwd, '.env.example'), 'ADMIN_TOKEN=\nSMS_ENABLED=false\n');
    const logs = [];
    assert.equal((await setup({ cwd, write: message => logs.push(message) })).created, true);
    const contents = await readFile(path.join(cwd, '.env'), 'utf8');
    const token = contents.match(/^ADMIN_TOKEN=(.+)$/m)[1];
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.ok(!logs.join('\n').includes(token));
    assert.equal((await setup({ cwd, write: () => {} })).created, false);
    assert.equal(await readFile(path.join(cwd, '.env'), 'utf8'), contents);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('doctor only checks local model metadata and never prints credentials', async () => {
  const logs = [], urls = [];
  const ok = await runDoctor({ env: base, write: message => logs.push(message), fetchImpl: async url => { urls.push(url); return { ok: true, json: async () => ({ data: [{ id: 'huihui_ai/qwen3-abliterated:4b' }] }) }; } });
  assert.equal(ok, true);
  assert.deepEqual(urls, ['http://127.0.0.1:11434/v1/models']);
  assert.ok(!logs.join('\n').includes(base.ADMIN_TOKEN));
  const remote = await runDoctor({ env: { ...base, MODEL_BASE_URL: 'https://example.com/v1', ALLOW_REMOTE_MODEL: 'true' }, write: () => {}, fetchImpl: () => { throw new Error('Must not contact a remote endpoint'); } });
  assert.equal(remote, true);
});

test('doctor reports configuration and unavailable local model without throwing', async () => {
  assert.equal(await runDoctor({ env: {}, write: () => {}, fetchImpl: () => { throw new Error('Should not fetch'); } }), false);
  assert.equal(await runDoctor({ env: base, write: () => {}, fetchImpl: async () => { throw new Error('Offline'); } }), false);
});

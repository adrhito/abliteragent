import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorker, validateConfig, loadConfig } from '../worker/server.js';
import { createModels, createVault } from '../src/models.js';

const TOKEN = 'review-fix-token-0123456789-abcdefghijklmnop';

test('worker refuses every spelling of a wildcard bind', () => {
  for (const bind of ['0', '0.0', '0.0.0', '00.0.0.0', '0x0', '::ffff:0.0.0.0', '0::0', '0000::', '::0.0.0.0', '[::]']) {
    assert.throws(() => validateConfig({ ...loadConfig({ WORKER_TOKEN: TOKEN }), bind }), /all interfaces/, bind);
  }
  for (const bind of ['127.0.0.1', '100.64.1.2', 'fd7a:115c:a1e0::1']) assert.doesNotThrow(() => validateConfig({ ...loadConfig({ WORKER_TOKEN: TOKEN }), bind }), bind);
});

test('worker: prototype route names 404 and typed text is never logged', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-'));
  const worker = await createWorker({ env: { WORKER_TOKEN: TOKEN, WORKER_BIND: '127.0.0.1', WORKER_PORT: '0', WORKER_ROOT: path.join(dir, 'r'), WORKER_LOG_DIR: path.join(dir, 'l') } });
  const { port } = await worker.start();
  t.after(async () => { await worker.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (route, body) => fetch(`http://127.0.0.1:${port}${route}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await call('/v1/fs/constructor', {})).status, 404);
  await call('/v1/browser/type', { selector: '#p', text: 'hunter2-SuperSecretPw' });
  await new Promise(r => setTimeout(r, 200));
  const logs = fs.readdirSync(path.join(dir, 'l')).map(f => fs.readFileSync(path.join(dir, 'l', f), 'utf8')).join('');
  assert.ok(!logs.includes('hunter2'));
});

test('model env refs must name a dedicated key variable; vault rejects prototype names', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-m-'));
  try {
    fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ version: 1, profiles: [{ name: 'x', kind: 'openai-compatible', baseUrl: 'https://api.provider.example/v1', model: 'm', apiKeyRef: 'env:VAULT_PASSPHRASE', role: 'specialist' }] }));
    const models = createModels({ config: { allowRemoteModel: true }, dataDir: dir, vault: createVault({ dataDir: dir, passphraseProvider: () => 'x'.repeat(20) }), fetchImpl: async () => { throw new Error('no network'); } });
    const status = await models.status();
    assert.ok(JSON.stringify(status.problems).includes('dedicated') || status.profiles.length === 0);
    await assert.rejects(createVault({ dataDir: dir, passphraseProvider: () => 'x'.repeat(20) }).set('__proto__', 'secret'), /name/i);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('smsgate webhook route exists on the webhook listener only and refuses when disabled', async t => {
  const { createApplication } = await import('../src/server.js');
  const { loadConfig: loadAppConfig } = await import('../src/config.js');
  const { createStore } = await import('../src/store.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-g-'));
  const config = { ...loadAppConfig({ ADMIN_TOKEN: 'a'.repeat(64), DATA_DIR: dir, SHELL_ENABLED: 'false' }), port: 0, webhookPort: 0 };
  const store = await createStore({ dataDir: dir });
  const app = await createApplication({ config, store, agent: { run: async () => 'x' }, tools: { definitions: () => [], status: async () => [] }, fetchImpl: async () => Response.json({ data: [] }) });
  const { admin, webhook } = await app.start();
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const onWebhook = await fetch(`http://127.0.0.1:${webhook.port}/webhooks/smsgate`, { method: 'POST', body: '{}' });
  assert.equal(onWebhook.status, 503);
  const onAdmin = await fetch(`http://127.0.0.1:${admin.port}/webhooks/smsgate`, { method: 'POST', body: '{}' });
  assert.equal(onAdmin.status, 404);
});

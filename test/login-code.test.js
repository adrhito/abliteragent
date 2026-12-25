import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApplication } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createLoginCodes } from '../src/login-codes.js';

test('a code works once, expires, and only a few are kept', () => {
  let t = 0; const codes = createLoginCodes({ ttlMs: 100, max: 2, now: () => t });
  const a = codes.issue();
  assert.equal(codes.redeem(a), true); assert.equal(codes.redeem(a), false);
  const late = codes.issue(); t = 100; assert.equal(codes.redeem(late), false);
  const [x, y, z] = [codes.issue(), codes.issue(), codes.issue()];
  assert.equal(codes.redeem(x), false); assert.equal(codes.redeem(y), true); assert.equal(codes.redeem(z), true);
  assert.equal(codes.redeem(undefined), false);
});

test('only the token holder can make a code, and another web page cannot use one', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'abliter-code-'));
  const config = { ...loadConfig({ ADMIN_TOKEN: 'a'.repeat(64), DATA_DIR: dataDir }), port: 0, webhookPort: 0 };
  const app = await createApplication({ config, tools: { definitions: () => [], status: () => [] }, agent: { run: async () => 'ok' } });
  const base = `http://127.0.0.1:${(await app.start()).admin.port}`;
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const make = headers => fetch(base + '/api/login-code', { method: 'POST', headers });
  const redeem = (code, headers = {}) => fetch(base + '/api/login-code/redeem', { method: 'POST', headers, body: JSON.stringify({ code }) });
  assert.equal((await make({})).status, 401);
  const { code } = await (await make({ authorization: `Bearer ${config.adminToken}` })).json();
  assert.equal((await redeem(code, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await redeem('0'.repeat(64))).status, 401);
  const ok = await redeem(code, { origin: base });
  assert.equal(ok.status, 200); assert.equal((await ok.json()).token, config.adminToken);
  assert.equal((await redeem(code)).status, 401);
});

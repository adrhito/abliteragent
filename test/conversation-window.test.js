import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { viewKey } from '../src/view-key.js';

test('the view key reads the conversation and nothing else', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'window-'));
  const token = 'a'.repeat(48);
  const before = { ...process.env };
  Object.assign(process.env, { ADMIN_TOKEN: token, DATA_DIR: join(dir, 'data'), WORKSPACE_DIR: join(dir, 'ws') });
  let app;
  try {
    const config = { ...loadConfig(), port: 0, webhookPort: 0 };
    app = await createApplication({ config });
    const { admin } = await app.start();
    await app.store.appendMessage('console', { role: 'user', content: 'hello' });
    await app.store.appendMessage('console', { role: 'assistant', content: 'hi there' });
    const base = `http://127.0.0.1:${admin.port}`;
    const get = (route, key) => fetch(`${base}${route}`, { headers: { authorization: `Bearer ${key}` } });
    const res = await get('/api/conversation', viewKey(token));
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).messages.map(m => m.content), ['hello', 'hi there']);
    assert.equal((await get('/api/status', viewKey(token))).status, 401);
    assert.equal((await get('/api/conversation', 'b'.repeat(64))).status, 401);
    assert.match(await (await fetch(`${base}/window`)).text(), /window\.js/);
  } finally {
    await app?.close(); process.env = before;
    await rm(dir, { recursive: true, force: true });
  }
});

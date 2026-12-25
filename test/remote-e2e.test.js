import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { createWorker } from '../worker/server.js';
import { createTools } from '../src/connectors/index.js';
import { loadConfig } from '../src/config.js';
import { createStore } from '../src/store.js';
import { createOrders } from '../src/orders.js';

const TOKEN = 'e2e-worker-token-0123456789-abcdefghijklmnop';

test('assistant tools drive a real worker process end to end (shell, files, spending guard)', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'abliter-e2e-'));
  const worker = await createWorker({ env: { WORKER_TOKEN: TOKEN, WORKER_BIND: '127.0.0.1', WORKER_PORT: '0', WORKER_ROOT: path.join(dir, 'root'), WORKER_LOG_DIR: path.join(dir, 'wlogs'), WORKER_DISABLE: 'browser,desktop' } });
  const addr = await worker.start();
  const store = await createStore({ dataDir: path.join(dir, 'data') });
  t.after(async () => { await worker.stop(); await store.close(); await rm(dir, { recursive: true, force: true }); });
  const config = { ...loadConfig({ ADMIN_TOKEN: 'a'.repeat(64), DATA_DIR: path.join(dir, 'data'), SHELL_ENABLED: 'false', REMOTE_WORKER_URL: `http://127.0.0.1:${addr.port}`, REMOTE_WORKER_TOKEN: TOKEN, ORDERS_PER_ORDER_LIMIT_USD: '20', ORDERS_DAILY_LIMIT_USD: '30' }) };
  const orders = await createOrders({ dataDir: config.dataDir, config });
  const tools = createTools({ config, store, orders });
  await tools.warm();
  await tools.execute('remote_fs_write', { path: 'hello.txt', content: 'hi from e2e' });
  assert.equal((await tools.execute('remote_fs_read', { path: 'hello.txt' })).content, 'hi from e2e');
  const shell = await tools.execute('remote_shell', { command: 'echo remote-ok' });
  assert.equal(shell.exitCode, 0);
  assert.match(shell.stdout, /remote-ok/);
  assert.equal(shell.untrusted, true);
  const names = tools.definitions().map(d => d.function.name);
  assert.ok(names.includes('remote_shell') && !names.includes('remote_browser_open') && !names.includes('gui_do'));
  const approval = await tools.execute('order_authorize', { merchant: 'example.com', amountUsd: 12.5, description: 'test' });
  assert.ok(JSON.stringify(approval).includes('example.com'));
  await assert.rejects(tools.execute('order_authorize', { merchant: 'example.com', amountUsd: 25, description: 'too big' }), /limit/i);
  const status = await tools.status();
  assert.equal(status.find(c => c.name === 'remote').verified, true);
  assert.ok(!JSON.stringify(status).includes(TOKEN));
});

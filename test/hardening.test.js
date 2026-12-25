import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAgent } from '../src/agent/index.js';
import { createApplication } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createStore } from '../src/store.js';

function agentFixture({ responses, config = {}, execute, finishReason, badBody } = {}) {
  const histories = new Map(), audits = [], queue = [...responses];
  const store = {
    getMessages: async id => [...(histories.get(id) ?? [])],
    appendMessage: async (id, m) => { const l = histories.get(id) ?? []; l.push(m); histories.set(id, l); },
    audit: async e => audits.push(e),
  };
  const tools = {
    definitions: () => [{ type: 'function', function: { name: 'echo', description: 'x', parameters: { type: 'object', properties: {} } } }],
    execute: execute ?? (async () => ({ ok: true })),
  };
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => { if (badBody) throw new SyntaxError('bad'); return { choices: [{ finish_reason: finishReason ?? 'stop', message: queue.shift() }] }; } });
  return { agent: createAgent({ config: { modelBaseUrl: 'http://x/v1', modelName: 'm', ...config }, store, tools, fetchImpl }), audits, histories };
}
const call = { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'echo', arguments: '{}' } }] };

test('a hung tool times out instead of blocking the conversation forever', async () => {
  const f = agentFixture({ responses: [call, { content: 'Reported the timeout.' }], config: { toolTimeoutMs: 50 }, execute: () => new Promise(() => {}) });
  assert.equal(await f.agent.run({ conversationId: 'c', text: 'go' }), 'Reported the timeout.');
  const tool = f.histories.get('c').find(m => m.role === 'tool');
  assert.match(tool.content, /timed out/);
});

test('JSON mode accepts a protocol object wrapped in prose', async () => {
  const f = agentFixture({ config: { modelToolMode: 'json' }, responses: [{ content: 'Sure! {"tool":"echo","arguments":{}} done' }, { content: '{"reply":"All good"}' }] });
  assert.equal(await f.agent.run({ conversationId: 'c', text: 'go' }), 'All good');
});

test('a reply that keeps hitting the token limit is continued, then marked as cut off', async () => {
  const f = agentFixture({ responses: [{ content: 'A ' }, { content: ' B ' }, { content: 'C ' }, { content: 'D' }], finishReason: 'length' });
  const reply = await f.agent.run({ conversationId: 'c', text: 'go' });
  assert.match(reply, /^A\s+B\s+C\s+D/);
  assert.match(reply, /cut off/);
});

test('a reply cut by the token limit is continued automatically and stitched together', async () => {
  let n = 0; const seen = [];
  const store = { getMessages: async () => [], appendMessage: async () => {}, audit: async () => {} };
  const tools = { definitions: () => [], execute: async () => ({}) };
  const fetchImpl = async (_u, o) => { seen.push(JSON.parse(o.body).messages.at(-1)); n += 1; return { ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: n === 1 ? 'length' : 'stop', message: { content: n === 1 ? 'Part one, ' : 'part two.' } }] }) }; };
  const agent = createAgent({ config: { modelBaseUrl: 'http://x/v1', modelName: 'm' }, store, tools, fetchImpl });
  assert.equal(await agent.run({ conversationId: 'c', text: 'go' }), 'Part one, part two.');
  assert.match(seen[1].content, /Continue exactly where you stopped/);
});

test('malformed model body is a clean audited error', async () => {
  const f = agentFixture({ responses: [{ content: 'x' }], badBody: true });
  await assert.rejects(f.agent.run({ conversationId: 'c', text: 'go' }), /not valid JSON/);
  assert.ok(f.audits.some(e => e.type === 'model_error'));
});

test('history recovery is audited once per conversation, not every turn', async () => {
  const f = agentFixture({ responses: [{ content: 'a' }, { content: 'b' }] });
  f.histories.set('c', [{ role: 'user', content: 'old' }, { role: 'assistant', content: null, tool_calls: [{ id: 'z', type: 'function', function: { name: 'echo', arguments: '{}' } }] }]);
  await f.agent.run({ conversationId: 'c', text: 'one' });
  await f.agent.run({ conversationId: 'c', text: 'two' });
  assert.equal(f.audits.filter(e => e.type === 'history_recovered').length, 1);
});

test('repeated wrong admin tokens lock further attempts, even a correct one, then 429', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'abliter-lim-'));
  const config = { ...loadConfig({ ADMIN_TOKEN: 'a'.repeat(64), DATA_DIR: dataDir, SHELL_ENABLED: 'false' }), port: 0, webhookPort: 0 };
  const store = await createStore({ dataDir });
  const app = await createApplication({ config, store, agent: { run: async () => 'x' }, tools: { definitions: () => [], status: () => [] }, fetchImpl: async () => Response.json({ data: [] }) });
  const { admin } = await app.start();
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${admin.port}/api/status`;
  for (let i = 0; i < 10; i++) assert.equal((await fetch(base, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(base, { headers: { authorization: `Bearer ${config.adminToken}` } })).status, 429);
});

test('HOST is honoured when binding the listeners', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'abliter-host-'));
  const config = { ...loadConfig({ ADMIN_TOKEN: 'a'.repeat(64), DATA_DIR: dataDir, SHELL_ENABLED: 'false', HOST: '127.0.0.2' }), port: 0, webhookPort: 0 };
  const store = await createStore({ dataDir });
  const app = await createApplication({ config, store, agent: { run: async () => 'x' }, tools: { definitions: () => [], status: () => [] }, fetchImpl: async () => Response.json({ data: [] }) });
  const { admin } = await app.start();
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  assert.equal(admin.address, '127.0.0.2');
});

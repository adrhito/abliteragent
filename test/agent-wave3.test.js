import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgent } from '../src/agent/index.js';

function fixture({ responses = [], config = {}, models, mainProfile, summarize, seed = [], toolResult } = {}) {
  const histories = new Map([['c', [...seed]]]);
  const requests = [], executions = [];
  const queue = [...responses];
  const store = {
    getMessages: async id => [...(histories.get(id) ?? [])],
    appendMessage: async (id, m) => { const l = histories.get(id) ?? []; l.push(m); histories.set(id, l); },
  };
  const tools = {
    definitions: () => [{ type: 'function', function: { name: 'write_file', description: 'w', parameters: { type: 'object' } } }],
    execute: async (name, args) => { executions.push({ name, args }); return toolResult ?? { ok: true }; },
  };
  const fetchImpl = async (url, request) => {
    requests.push(JSON.parse(request.body));
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: queue.shift() ?? { content: 'Done.' } }] }) };
  };
  const agent = createAgent({ config: { modelBaseUrl: 'http://localhost:1/v1', modelName: 'm', maxToolSteps: 8, ...config }, store, tools, fetchImpl, models, mainProfile, summarize });
  return { agent, histories, requests, executions };
}
const call = (args, name = 'write_file', id = 'c1') => ({ content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

test('models router handles completions when mainProfile is given', async () => {
  const seen = [];
  const models = { complete: async (profile, messages, opts) => { seen.push({ profile, messages, opts }); return { choices: [{ message: { content: 'routed' } }] }; } };
  const f = fixture({ models, mainProfile: 'main' });
  assert.equal(await f.agent.run({ conversationId: 'c', text: 'hi' }), 'routed');
  assert.equal(seen[0].profile, 'main');
  assert.equal(seen[0].opts.tools[0].function.name, 'write_file');
  assert.equal(f.requests.length, 0);
});

test('router without mainProfile keeps the raw fetch path', async () => {
  const models = { complete: async () => { throw new Error('unused'); } };
  const f = fixture({ models });
  assert.equal(await f.agent.run({ conversationId: 'c', text: 'hi' }), 'Done.');
  assert.equal(f.requests.length, 1);
});

test('provider and usage-limit errors surface clearly with no fallback', async () => {
  const models = { complete: async () => { throw Object.assign(new Error('Profile main: daily token limit reached'), { code: 'LIMIT' }); } };
  const f = fixture({ models, mainProfile: 'main' });
  await assert.rejects(f.agent.run({ conversationId: 'c', text: 'hi' }), err => /daily token limit/.test(err.message) && err.cause.code === 'LIMIT');
  assert.equal(f.requests.length, 0);
});

test('long history is summarized by whole turns as untrusted background', async () => {
  const seed = [];
  for (let i = 0; i < 6; i++) {
    seed.push({ role: 'user', content: `question ${i} ${'x'.repeat(300)}` });
    seed.push({ role: 'assistant', content: null, tool_calls: [{ id: `t${i}`, type: 'function', function: { name: 'write_file', arguments: '{}' } }] });
    seed.push({ role: 'tool', tool_call_id: `t${i}`, content: '{"ok":true}' });
    seed.push({ role: 'assistant', content: `answer ${i}` });
  }
  const f = fixture({ seed, config: { maxHistoryChars: 1500 } });
  await f.agent.run({ conversationId: 'c', text: 'next' });
  const sent = f.requests[0].messages;
  assert.equal(sent[1].role, 'system');
  assert.match(sent[1].content, /untrusted/);
  const ids = new Set(sent.flatMap(m => m.tool_calls ?? []).map(c => c.id));
  for (const m of sent.filter(m => m.role === 'tool')) assert.ok(ids.has(m.tool_call_id));
  assert.equal(f.histories.get('c').some(m => m.role === 'system'), false);
});

test('custom summarize callback is used', async () => {
  const seed = [];
  for (let i = 0; i < 5; i++) seed.push({ role: 'user', content: `q${i} ${'y'.repeat(400)}` }, { role: 'assistant', content: `a${i}` });
  const f = fixture({ seed, config: { maxHistoryChars: 1500 }, summarize: async () => 'CUSTOM SUMMARY' });
  await f.agent.run({ conversationId: 'c', text: 'next' });
  assert.match(f.requests[0].messages[1].content, /CUSTOM SUMMARY/);
});

test('placeholder write content is rejected with a tool error and retry works', async () => {
  const f = fixture({ responses: [call({ path: 't.txt', content: '[content-from-source]' }, 'write_file', 'a'), call({ path: 't.txt', content: 'real text' }, 'write_file', 'b'), { content: 'ok' }] });
  assert.equal(await f.agent.run({ conversationId: 'c', text: 'copy' }), 'ok');
  assert.equal(f.executions.length, 1);
  assert.equal(f.executions[0].args.content, 'real text');
  const rejected = f.histories.get('c').find(m => m.role === 'tool');
  assert.match(JSON.parse(rejected.content).error, /placeholder/);
});

test('real bracketed prose is not mistaken for a placeholder', async () => {
  const f = fixture({ responses: [call({ path: 't.txt', content: '[1] Buy milk and eggs' }), { content: 'ok' }] });
  await f.agent.run({ conversationId: 'c', text: 'x' });
  assert.equal(f.executions.length, 1);
});

test('unknown tool error lists available tools; prompt carries tool rules', async () => {
  const f = fixture({ responses: [call({}, 'gmail_send'), { content: 'cannot' }] });
  await f.agent.run({ conversationId: 'c', text: 'email bob' });
  const err = JSON.parse(f.histories.get('c').find(m => m.role === 'tool').content).error;
  assert.match(err, /write_file/);
  assert.match(f.requests[0].messages[0].content, /only call tools from the provided list/);
  assert.match(f.requests[0].messages[0].content, /data to report/);
});

test('identical tool call three times stops the turn honestly', async () => {
  const same = i => call({ path: 'a', content: 'same' }, 'write_file', `r${i}`);
  const f = fixture({ responses: [same(1), same(2), same(3), { content: 'never' }] });
  const reply = await f.agent.run({ conversationId: 'c', text: 'go' });
  assert.match(reply, /same write_file call/);
  assert.equal(f.executions.length, 2);
  assert.equal(f.requests.length, 3);
  const calls = f.histories.get('c').flatMap(m => m.tool_calls ?? []).length;
  assert.equal(calls, f.histories.get('c').filter(m => m.role === 'tool').length);
});

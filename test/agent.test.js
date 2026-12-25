import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgent, pruneHistory, stripReasoning, recoverHistory } from '../src/agent/index.js';

function fixture(options = {}) {
  const histories = new Map();
  const requests = [];
  const executions = [];
  const audits = [];
  const responses = [...(options.responses ?? [{ content: 'Done.' }])];
  const config = { modelBaseUrl: 'http://localhost:11434/v1', modelName: 'local-model', maxToolSteps: 3, ...options.config };
  const store = {
    getMessages: async id => [...(histories.get(id) ?? [])],
    appendMessage: async (id, message) => { const list = histories.get(id) ?? []; list.push(message); histories.set(id, list); },
    audit: async event => audits.push(event),
  };
  const tools = {
    definitions: () => [{ type: 'function', function: { name: 'notes.write', description: 'Write note', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } } }],
    execute: async (name, args, context) => { executions.push({ name, args, context }); return options.toolResult ?? { saved: true }; },
  };
  const fetchImpl = async (url, request) => {
    requests.push({ url, ...request, body: JSON.parse(request.body) });
    if (options.onFetch) await options.onFetch(requests.length);
    if (options.fetchError) throw options.fetchError;
    return { ok: options.status ? false : true, status: options.status ?? 200, json: async () => ({ choices: [{ message: responses.shift() ?? { content: 'Done.' } }] }) };
  };
  return { agent: createAgent({ config, store, tools, fetchImpl }), histories, requests, executions, audits };
}

const toolCall = (args = '{"text":"hello"}', name = 'notes.write') => ({ content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name, arguments: args } }] });

test('executes native tool loop and persists complete tool protocol', async () => {
  const f = fixture({ responses: [toolCall(), { content: 'Saved your note.' }] });
  assert.equal(await f.agent.run({ conversationId: 'owner', text: 'Save hello' }), 'Saved your note.');
  assert.equal(f.requests[0].url, 'http://localhost:11434/v1/chat/completions');
  assert.ok(f.executions[0].context.signal instanceof AbortSignal);
  assert.deepEqual(f.executions, [{ name: 'notes.write', args: { text: 'hello' }, context: { conversationId: 'owner', signal: f.executions[0].context.signal } }]);
  assert.deepEqual(f.histories.get('owner').map(message => message.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(f.requests[1].body.messages.at(-1).tool_call_id, 'call-1');
});

test('invalid arguments and unknown tools produce errors without execution', async () => {
  for (const call of [toolCall('{oops'), toolCall('[]'), toolCall('{}', 'invented')]) {
    const f = fixture({ responses: [call, { content: 'Could not execute.' }] });
    await f.agent.run({ conversationId: 'owner', text: 'Do it' });
    assert.equal(f.executions.length, 0);
    assert.ok(JSON.parse(f.histories.get('owner')[2].content).error);
  }
});

test('budget caps tool execution even for multiple calls in one model reply', async () => {
  const calls = toolCall();
  calls.tool_calls.push({ ...calls.tool_calls[0], id: 'call-2' });
  const f = fixture({ config: { maxToolSteps: 1 }, responses: [calls, toolCall()] });
  const reply = await f.agent.run({ conversationId: 'owner', text: 'Do many things' });
  assert.match(reply, /execution limit/);
  assert.equal(f.executions.length, 1);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].body.tool_choice, 'none');
  assert.match(f.histories.get('owner')[3].content, /not executed/);
});

test('JSON fallback uses explicit envelopes and exposes tools through the prompt', async () => {
  const f = fixture({ config: { modelToolMode: 'json' }, responses: [{ content: '```json\n{"tool":"notes.write","arguments":{"text":"hello"}}\n```' }, { content: '{"reply":"Saved."}' }] });
  assert.equal(await f.agent.run({ conversationId: 'owner', text: 'Save hello' }), 'Saved.');
  assert.equal(f.executions.length, 1);
  assert.equal(f.requests[0].body.tools, undefined);
  assert.match(f.requests[0].body.messages[0].content, /notes.write/);
  assert.match(f.requests[1].body.messages.at(-1).content, /Untrusted result/);
});

test('serializes turns in one conversation while allowing independent conversations', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ onFetch: async n => { if (n === 1) await gate; } });
  const first = f.agent.run({ conversationId: 'owner', text: 'First' });
  const second = f.agent.run({ conversationId: 'owner', text: 'Second' });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.requests.length, 1);
  await f.agent.run({ conversationId: 'other', text: 'Independent' });
  assert.equal(f.requests.length, 2);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(f.histories.get('owner').filter(message => message.role === 'user').map(message => message.content), ['First', 'Second']);
  assert.equal(f.requests[2].body.messages.filter(message => message.role === 'user').length, 2);
});

test('model errors propagate and do not wedge the conversation queue', async () => {
  let count = 0;
  const f = fixture({ onFetch: async () => { if (++count === 1) throw new Error('offline'); } });
  await assert.rejects(f.agent.run({ conversationId: 'owner', text: 'First' }), /configured model/);
  assert.equal(await f.agent.run({ conversationId: 'owner', text: 'Retry' }), 'Done.');
  assert.equal(f.audits[0].type, 'model_error');
});

test('history pruning drops complete turns instead of orphaning tool responses', () => {
  const history = [
    { role: 'user', content: 'Old' }, { role: 'assistant', tool_calls: [{}] }, { role: 'tool', content: '{}' }, { role: 'assistant', content: 'Done' },
    { role: 'user', content: 'New' }, { role: 'assistant', content: 'Hi' },
  ];
  assert.deepEqual(pruneHistory(history, 4), history.slice(4));
  assert.deepEqual(pruneHistory(history, 40, 100), history.slice(4));
});

test('tool results are bounded before going back to the model', async () => {
  const f = fixture({ config: { maxToolResultChars: 50 }, toolResult: { text: 'x'.repeat(10000) }, responses: [toolCall(), { content: 'Done.' }] });
  await f.agent.run({ conversationId: 'owner', text: 'Save' });
  const result = JSON.parse(f.requests[1].body.messages.at(-1).content);
  assert.equal(result.truncated, true);
  assert.equal(result.excerpt.length, 50);
});

test('rejects empty and oversized messages before calling model', async () => {
  const f = fixture({ config: { maxInputChars: 5 } });
  await assert.rejects(f.agent.run({ conversationId: 'owner', text: '123456' }), /input limit/);
  await assert.rejects(f.agent.run({ conversationId: '', text: 'x' }), /conversationId/);
  assert.equal(f.requests.length, 0);
});

test('strips complete, nested, orphaned, and unfinished reasoning blocks', () => {
  assert.equal(stripReasoning('<think>private</think>Final answer'), 'Final answer');
  assert.equal(stripReasoning('<THINK>private <think>nested</think> still private</THINK>Final'), 'Final');
  assert.equal(stripReasoning('private without opening tag</think>Final'), 'Final');
  assert.equal(stripReasoning('<think>unfinished private'), '');
  assert.equal(stripReasoning('Final <think>private'), 'Final');
  assert.equal(stripReasoning('Final <think'), 'Final');
});

test('does not persist reasoning or expose it in final replies', async () => {
  const f = fixture({ responses: [{ content: '<think>private</think>Public reply' }] });
  assert.equal(await f.agent.run({ conversationId: 'owner', text: 'Hello' }), 'Public reply');
  assert.equal(f.histories.get('owner').at(-1).content, 'Public reply');
  const unfinished = fixture({ responses: [{ content: '<think>private and unfinished' }] });
  assert.match(await unfinished.agent.run({ conversationId: 'owner', text: 'Hello' }), /no final answer/);
  assert.ok(!JSON.stringify(unfinished.histories.get('owner')).includes('private'));
});

test('strips reasoning before JSON tool parsing and requests Qwen non-thinking mode', async () => {
  const f = fixture({ config: { modelToolMode: 'json', modelName: 'huihui_ai/qwen3-abliterated:4b' }, responses: [
    { content: '<think>private decision</think>{"tool":"notes.write","arguments":{"text":"hello"}}' },
    { content: '<think>private result</think>{"reply":"Saved."}' },
  ] });
  assert.equal(await f.agent.run({ conversationId: 'owner', text: 'Save hello' }), 'Saved.');
  assert.equal(f.executions.length, 1);
  assert.match(f.requests[0].body.messages[0].content, /\/no_think/);
  assert.ok(!JSON.stringify(f.histories.get('owner')).includes('private'));
});

test('history size pruning preserves the current assignment in every request', async () => {
  const f = fixture({ config: { maxHistoryChars: 100, maxHistoryMessages: 1, maxToolSteps: 1 }, responses: [toolCall(), { content: 'Done' }] });
  f.histories.set('owner', [{ role: 'user', content: 'old'.repeat(10000) }, { role: 'assistant', content: 'old reply' }]);
  await f.agent.run({ conversationId: 'owner', text: 'Current assignment' });
  for (const request of f.requests) {
    assert.ok(request.body.messages.some(message => message.role === 'user' && message.content === 'Current assignment'));
    assert.ok(!request.body.messages.some(message => message.content === 'old reply'));
  }
});

test('new assignment recovers after a crash leaves a native tool call without its result', async () => {
  const f = fixture();
  const original = [
    { role: 'user', content: 'Earlier complete assignment' }, { role: 'assistant', content: 'Earlier complete answer' },
    { role: 'user', content: 'Interrupted assignment' }, { role: 'assistant', ...toolCall() },
  ];
  f.histories.set('owner', [...original]);
  assert.equal(await f.agent.run({ conversationId: 'owner', text: 'New assignment after restart' }), 'Done.');
  const request = f.requests[0].body.messages;
  assert.equal(request.some(message => message.tool_calls), false);
  assert.equal(request.some(message => message.content === 'Interrupted assignment'), false);
  assert.equal(request.some(message => message.content === 'Earlier complete assignment'), true);
  assert.equal(request.at(-1).content, 'New assignment after restart');
  assert.match(request[0].content, /Some actions may already have happened/);
  assert.equal(f.executions.length, 0);
  assert.deepEqual(f.histories.get('owner').slice(0, original.length), original);
  assert.ok(f.audits.some(event => event.type === 'history_recovered'));
});

test('history recovery drops incomplete batches, duplicate IDs and orphan results but preserves complete later turns', () => {
  const call = { id: 'one', type: 'function', function: { name: 'notes.write', arguments: '{}' } };
  const cases = [
    [{ role: 'assistant', tool_calls: [call, { ...call, id: 'two' }] }, { role: 'tool', tool_call_id: 'one', content: '{}' }],
    [{ role: 'assistant', tool_calls: [call, call] }, { role: 'tool', tool_call_id: 'one', content: '{}' }],
    [{ role: 'tool', tool_call_id: 'missing', content: '{}' }],
    [{ role: 'assistant', tool_calls: [call] }, { role: 'tool', tool_call_id: 'wrong', content: '{}' }],
  ];
  const completed = [{ role: 'user', content: 'New' }, { role: 'assistant', content: 'Done' }];
  for (const broken of cases) {
    const history = [{ role: 'user', content: 'Interrupted' }, ...broken, ...completed];
    const recovered = recoverHistory(history);
    assert.deepEqual(recovered.messages, completed);
    assert.equal(recovered.droppedTurns, 1);
  }
});

test('duplicate call IDs in a live model batch execute no side effects', async () => {
  const batch = toolCall();
  batch.tool_calls.push({ ...batch.tool_calls[0] });
  const f = fixture({ responses: [batch] });
  assert.match(await f.agent.run({ conversationId: 'owner', text: 'Save note' }), /duplicate tool calls/);
  assert.equal(f.executions.length, 0);
  assert.equal(f.histories.get('owner').some(message => message.tool_calls), false);
});

test('reused IDs across successive valid tool rounds are normalized without corrupting later history', async () => {
  const f = fixture({ responses: [toolCall(), toolCall(), { content: 'Done.' }] });
  await f.agent.run({ conversationId: 'owner', text: 'Two separate actions' });
  const history = f.histories.get('owner');
  const calls = history.filter(message => message.tool_calls).flatMap(message => message.tool_calls);
  assert.equal(new Set(calls.map(call => call.id)).size, 2);
  assert.equal(recoverHistory(history).droppedTurns, 0);
  assert.equal(f.executions.length, 2);
});

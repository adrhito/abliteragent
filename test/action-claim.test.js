import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgent } from '../src/agent/index.js';

function agentWith(replies) {
  const saved = [], requests = [], ran = [];
  const fetchImpl = async (url, init) => { requests.push(JSON.parse(init.body)); const message = replies.shift(); return new Response(JSON.stringify({ choices: [{ message }] })); };
  const store = { getMessages: async () => [], appendMessage: async (id, m) => saved.push(m), audit: async () => {}, getMemory: async () => '' };
  const tools = { definitions: async () => [{ type: 'function', function: { name: 'mail_send', parameters: { type: 'object' } } }], execute: async name => { ran.push(name); return { sent: true }; } };
  const agent = createAgent({ config: { modelBaseUrl: 'http://127.0.0.1:1/v1', modelName: 'any:1b' }, store, tools, fetchImpl });
  return { agent, saved, requests, ran };
}

test('a "sent" claim with no tool call is challenged, and the tool then really runs', async () => {
  const f = agentWith([
    { content: 'Sent. Dana knows.' },
    { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'mail_send', arguments: '{}' } }] },
    { content: 'Sent. Dana knows.' },
  ]);
  assert.equal(await f.agent.run({ conversationId: 'console', text: 'tell Dana' }), 'Sent. Dana knows.');
  assert.deepEqual(f.ran, ['mail_send']);
  assert.match(f.requests[1].messages.at(-1).content, /No tool ran/);
  assert.equal(f.saved.filter(m => m.role === 'assistant' && m.content === 'Sent. Dana knows.').length, 1);
});

test('it is asked only once, and ordinary answers are never challenged', async () => {
  const stubborn = agentWith([{ content: 'Booked it.' }, { content: 'I have not booked it.' }]);
  assert.equal(await stubborn.agent.run({ conversationId: 'console', text: 'book' }), 'I have not booked it.');
  const plain = agentWith([{ content: '16 ounces in a pound.' }]);
  await plain.agent.run({ conversationId: 'console', text: 'ounces?' });
  assert.equal(plain.requests.length, 1);
});

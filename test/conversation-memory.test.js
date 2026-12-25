import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgent } from '../src/agent/index.js';

test('the model cannot email an address nobody gave it, and sees saved facts', async () => {
  const requests = [], ran = [];
  const replies = [
    { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'mail_send', arguments: '{"to":"sam@company.com"}' } }] },
    { content: 'I need the address.' },
  ];
  const fetchImpl = async (url, init) => { requests.push(JSON.parse(init.body)); return new Response(JSON.stringify({ choices: [{ message: replies.shift() }] })); };
  const store = { getMessages: async () => [], appendMessage: async () => {}, audit: async () => {}, getMemory: async () => '', listMemory: async () => [{ key: 'note_1', value: 'my landlord is Sam' }] };
  const tools = { definitions: async () => [{ type: 'function', function: { name: 'mail_send', parameters: { type: 'object' } } }], execute: async name => { ran.push(name); return { sent: true }; } };
  const agent = createAgent({ config: { modelBaseUrl: 'http://127.0.0.1:1/v1', modelName: 'any:1b' }, store, tools, fetchImpl });
  assert.equal(await agent.run({ conversationId: 'console', text: 'email Sam' }), 'I need the address.');
  assert.deepEqual(ran, []);
  assert.match(requests[0].messages[0].content, /my landlord is Sam/);
  assert.match(requests[1].messages.at(-1).content, /may be made up/);
});

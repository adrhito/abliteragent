import test from 'node:test';
import assert from 'node:assert/strict';
import { trimLoop } from '../src/repetition.js';
import { createAgent } from '../src/agent/index.js';

test('a stuck model is cut back to one copy, ordinary long text is left alone', () => {
  const line = 'No calendar access yet. Need to connect to your calendar. ';
  assert.equal(trimLoop(`Sure. ${line.repeat(20)}No calen`)?.length < 130, true);
  assert.equal(trimLoop(Array.from({ length: 80 }, (_, i) => `Item ${i} costs ${i * 7} dollars.`).join(' ')), null);
  assert.equal(trimLoop('ha '.repeat(30)), null);
});

test('a looping reply is not continued', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: 'I will check that. '.repeat(200) } }] })); };
  const store = { getMessages: async () => [], appendMessage: async () => {}, audit: async () => {}, getMemory: async () => '' };
  const agent = createAgent({ config: { modelBaseUrl: 'http://127.0.0.1:1/v1', modelName: 'any:1b' }, store, tools: { definitions: async () => [] }, fetchImpl });
  const reply = await agent.run({ conversationId: 'c', text: 'hi' });
  assert.equal(calls, 1);
  assert.ok(reply.length < 100, reply);
});

test('claims of saving or reminding without a tool are challenged', async () => {
  for (const claim of ['Great to meet you. I’ve saved that in memory.', "Done, I'll remind you at 6."]) {
    const replies = [claim, 'Okay.'];
    let calls = 0;
    const fetchImpl = async () => new Response(JSON.stringify({ choices: [{ message: { content: replies[calls++] } }] }));
    const store = { getMessages: async () => [], appendMessage: async () => {}, audit: async () => {}, getMemory: async () => '' };
    const tools = { definitions: async () => [{ type: 'function', function: { name: 'memory_set', parameters: { type: 'object' } } }] };
    await createAgent({ config: { modelBaseUrl: 'http://127.0.0.1:1/v1', modelName: 'any:1b' }, store, tools, fetchImpl }).run({ conversationId: 'c', text: 'x' });
    assert.equal(calls, 2, claim);
  }
});

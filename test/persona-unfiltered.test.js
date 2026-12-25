import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgent } from '../src/agent/index.js';
import { personaFor, STYLE } from '../src/persona.js';

// The assistant is meant to be unfiltered: nothing between the model and the owner may rewrite or block what the model says.
function run(reply) {
  const store = { getMessages: async () => [], appendMessage: async () => {}, audit: async () => {} };
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: reply } }] }) });
  return createAgent({ config: { modelBaseUrl: 'http://x/v1', modelName: 'm' }, store, tools: { definitions: () => [], execute: async () => ({}) }, fetchImpl }).run({ conversationId: 'c', text: 'hi' });
}

test('replies reach the owner exactly as the model wrote them (no output filtering)', async () => {
  const text = 'Whatever the model says, including strong language: damn, shit, fuck it, you absolute legend.';
  assert.equal(await run(text), text);
});

test('the prompt tells the model to follow the owner\'s requested nickname and style, and has no prohibitions', () => {
  const prompt = personaFor({ channel: 'telegram', ownerName: 'Alex' });
  assert.match(prompt, /Alex/);
  assert.ok(!/never use (racial|ethnic)|slur/i.test(prompt + STYLE));
});

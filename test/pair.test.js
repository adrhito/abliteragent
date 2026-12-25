import test from 'node:test';
import assert from 'node:assert/strict';
import { pairOwner } from '../scripts/pair.js';
import { summarize } from '../scripts/check.js';

const reply = result => ({ status: 200, json: async () => ({ ok: true, result }) });

test('only a private message with the code pairs', async () => {
  const message = (id, chat, text, from) => ({ update_id: id, message: { chat: { id: from, type: chat }, from: { id: from }, text } });
  let first = true;
  const fetchImpl = async url => {
    if (!url.endsWith('getUpdates') || !first) return reply([]);
    first = false;
    return reply([message(1, 'private', 'hi', 11), message(2, 'group', '123456', 22), message(3, 'private', '123456', 33)]);
  };
  assert.equal(await pairOwner({ token: 't', code: '123456', fetchImpl, say: () => {} }), '33');
});

test('the check names the next step and never carries a secret', () => {
  const env = new Map([['TELEGRAM_BOT_TOKEN', 'SECRET'], ['MODEL_NAME', 'm']]);
  const base = { nodeVersion: 'v24.1.0', docker: { ok: true, gpu: true }, env, ramGb: 16, diskGb: 100 };
  assert.match(summarize({ ...base, running: false }).next, /npm run go/);
  assert.match(summarize({ ...base, running: true }).next, /vm:telegram/);
  assert.doesNotMatch(JSON.stringify(summarize({ ...base, running: true })), /SECRET/);
  assert.match(summarize({ ...base, nodeVersion: 'v20.0.0', running: false }).next, /Node/);
});

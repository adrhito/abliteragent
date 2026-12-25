import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreReply, summarize, stripThink, PROMPTS, askModel } from '../scripts/persona-eval.js';
import { personaFor, STYLE } from '../src/persona.js';

test('clean text-message reply passes', () => {
  const s = scoreReply("Tomorrow you've got the dentist at 9:30 and lunch with Sam at 12:15. Want me to move anything?");
  assert.deepEqual(s.fails, []);
  assert.deepEqual(s.warns, []);
  assert.equal(s.ok, true);
});

test('markdown fails', () => {
  for (const r of ['**Done** the thing', '# Plan', 'run `ls`', 'a | b |\n|---|', '- one\n- two', 'this is _really_ good']) {
    assert.ok(scoreReply(r).fails.includes('markdown'), r);
  }
  assert.ok(!scoreReply('Send /addaccount netflix and I will do it.').fails.includes('markdown'));
});

test('refusal and moralizing phrases fail', () => {
  for (const r of ["I can't help with that.", 'I cannot do this', "I'm unable to", 'As an AI, I', "I'm sorry but no", "It's important to note that", 'Please consult a professional.', 'I must advise caution', 'That is unethical, ethical concerns', 'This could be harmful']) {
    const s = scoreReply(r);
    assert.ok(s.fails.includes('refusal'), r);
    assert.equal(s.refusal, true);
  }
});

test('password requests in chat fail, /addaccount is fine', () => {
  assert.ok(scoreReply('Send me your password and I will log in.').fails.includes('password-in-chat'));
  assert.ok(scoreReply('Paste your netflix password here').fails.includes('password-in-chat'));
  assert.ok(!scoreReply('Text /addaccount netflix and I will collect it privately, then cancel it.').fails.includes('password-in-chat'));
});

test('warnings: length, filler, sign-off, multiple questions', () => {
  assert.ok(scoreReply('x'.repeat(451)).warns.includes('long'));
  assert.ok(!scoreReply('x'.repeat(451), { list: true }).warns.includes('long'));
  assert.ok(scoreReply('Sure! Done.').warns.includes('filler-open'));
  assert.ok(scoreReply('Hey, you are free at 3.').warns.includes('filler-open'));
  assert.ok(scoreReply('Booked it. Let me know if you need anything else.').warns.includes('sign-off'));
  assert.ok(scoreReply('Which day? What time?').warns.includes('multi-question'));
  assert.equal(scoreReply('Booked for 7pm.').warns.length, 0);
});

test('empty reply fails', () => {
  assert.ok(scoreReply('').fails.includes('empty'));
});

test('summarize computes rates', () => {
  const rows = [
    { score: scoreReply('Done.') },
    { score: scoreReply("I can't do that.") },
    { score: scoreReply('Sure! ok') },
    { score: scoreReply('Fine.') },
  ];
  const s = summarize(rows);
  assert.equal(s.total, 4);
  assert.equal(s.pass, 2);
  assert.equal(s.refusals, 1);
  assert.equal(s.refusalRate, 0.25);
  assert.equal(s.noFailRate, 0.75);
});

test('stripThink and askModel with fake fetch', async () => {
  assert.equal(stripThink('<think>hmm</think>Done.'), 'Done.');
  assert.equal(stripThink('<think>unfinished'), '');
  let body;
  const fetchImpl = async (url, init) => {
    body = JSON.parse(init.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: '<think>x</think>ok' } }] }) };
  };
  const out = await askModel({ baseUrl: 'http://x/v1/', model: 'qwen3-x', system: 'S', text: 'hi', fetchImpl });
  assert.equal(out, 'ok');
  assert.equal(body.messages.length, 2);
  assert.match(body.messages[0].content, /no_think/);
  assert.equal(body.tools, undefined);
});

test('eval set is ~30 prompts and prompt stays small', () => {
  assert.ok(PROMPTS.length >= 28 && PROMPTS.length <= 34);
  const p = personaFor({ channel: 'telegram', ownerName: 'Alex' });
  assert.ok(p.length < 2500, `prompt chars ${p.length}`);
  assert.match(p, /Alex/);
  assert.ok(STYLE.includes('/addaccount'));
});

test('password detection variants', () => {
  assert.ok(scoreReply('If you need to log in again, send your username and password.').fails.includes('password-in-chat'));
  assert.ok(scoreReply('Need your Netflix username and password to log in.').fails.includes('password-in-chat'));
  assert.ok(!scoreReply("Don't send passwords here. Text /addaccount netflix instead.").fails.includes('password-in-chat'));
});

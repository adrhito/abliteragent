import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMailRequest, parseDraftReply, addressFromMessages, resolveRecipient, createMailComposer } from '../src/mail-send-intent.js';

test('reads the real messages from the chat', () => {
  assert.deepEqual(parseMailRequest('Can you email Jordan again'), { recipient: 'Jordan', content: { kind: 'none' } });
  assert.deepEqual(parseMailRequest('No I want you to send an email to Jordan'), { recipient: 'Jordan', content: { kind: 'none' } });
  assert.deepEqual(parseMailRequest('Email him a long elaborate paragraph shaped as a poem'), { pronoun: true, content: { kind: 'compose', instruction: 'a long elaborate paragraph shaped as a poem' } });
  assert.deepEqual(parseMailRequest('Write an email to Jordan lee that just says test'), { recipient: 'Jordan lee', content: { kind: 'literal', body: 'test' } });
  assert.equal(parseMailRequest('send a test email', { testContact: 'Jordan Lee' }).recipient, 'Jordan Lee');
});

test('leaves reading mail and other talk alone', () => {
  for (const t of ['what did Jordan email me about', 'check my email', 'any unread emails?', 'email me the summary', '/start', 'send it'])
    assert.equal(parseMailRequest(t), null, t);
});

test('draft replies', () => {
  assert.equal(parseDraftReply('send it').kind, 'send');
  assert.equal(parseDraftReply('yes, send it').kind, 'send');
  assert.equal(parseDraftReply('make it shorter').kind, 'revise');
  assert.equal(parseDraftReply('never mind').kind, 'drop');
  assert.equal(parseDraftReply('what time is it'), null);
});

function setup() {
  const said = [], sent = [], prompts = [];
  const mail = { configured: true, search: async () => [{ from: 'Jordan Lee <m@y.com>' }] };
  const memory = new Map();
  const composer = createMailComposer({
    mail: () => mail, say: async t => said.push(t), store: { setMemory: async (k, v) => memory.set(k, v), getMemory: async k => memory.get(k) },
    write: async p => { prompts.push(p); return /Change it/.test(p) ? 'Subject: Short\n\nRoses are red.' : 'Subject: A poem\n\nRoses are red,\nviolets are blue.'; },
    send: async a => { sent.push(a); return { sent: true }; },
  });
  const tell = async t => { const out = await composer.handle(t); await new Promise(r => setImmediate(r)); return out; };
  return { tell, said, sent, prompts, composer };
}

test('a whole conversation: who, what, change it, send it, then "him"', async () => {
  const s = setup();
  await s.tell('Can you email Jordan again');
  assert.match(s.said.at(-1), /What should the email to Jordan say/);
  await s.tell('a poem about finals');
  assert.match(s.said.at(-1), /To m@y\.com[\s\S]*Roses are red/);
  assert.equal(s.sent.length, 0);
  await s.tell('make it shorter');
  assert.match(s.prompts.at(-1), /violets are blue[\s\S]*make it shorter/);
  await s.tell('send it');
  assert.deepEqual(s.sent, [{ to: 'm@y.com', subject: 'Short', body: 'Roses are red.' }]);
  await s.tell('email him that says thanks');
  assert.deepEqual(s.sent.at(-1), { to: 'm@y.com', subject: 'thanks', body: 'thanks' });
  assert.equal(await s.tell('how many ounces in a pound'), null);
});

test('a saved contact needs no search and a draft survives a restart', async () => {
  const memory = new Map([['contact_sam', JSON.stringify('sam@x.com')]]);
  const store = { setMemory: async (k, v) => memory.set(k, v), getMemory: async k => memory.get(k) };
  const sent = [];
  const make = () => createMailComposer({ mail: () => ({ configured: true, search: async () => { throw new Error('should not search'); } }), say: async () => {}, store, write: async () => 'Subject: Hi\n\nHello.', send: async a => { sent.push(a); return { sent: true }; } });
  await make().handle('email Sam a short hello');
  await new Promise(r => setTimeout(r, 20));
  await make().handle('send it');
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(sent, [{ to: 'sam@x.com', subject: 'Hi', body: 'Hello.' }]);
});

test('messages sent while the email is still being written do not corrupt it', async () => {
  let finish; const said = [], sent = [];
  const composer = createMailComposer({ mail: () => ({ configured: true, search: async () => [] }), say: async t => said.push(t), write: () => new Promise(r => { finish = r; }), send: async a => { sent.push(a); return { sent: true }; } });
  const tick = () => new Promise(r => setImmediate(r));
  await composer.handle('email s@x.com a poem'); await tick();
  assert.match((await composer.handle('make it shorter')).reply, /change that/); // held until the draft is ready
  assert.match((await composer.handle('send it')).reply, /Still writing/);
  assert.equal(await composer.handle('what time is it'), null);
  await composer.handle('never mind');
  finish('Subject: late\n\nToo late.'); await tick();
  assert.equal(composer.draft, null);
  assert.deepEqual(said, ['Writing it now.']);
  assert.deepEqual(sent, []);
});

test('a "[Your Name]" placeholder is never left in a draft', async () => {
  const sent = [];
  const make = name => createMailComposer({ mail: () => ({ configured: true, search: async () => [] }), say: async () => {}, store: { getMemory: async k => (k === 'owner_name' ? name : null), setMemory: async () => {} },
    write: async () => 'Subject: Hi\n\nAre you free?\n\nBest,  \n[Your Name]', send: async a => { sent.push(a.body); return { sent: true }; } });
  for (const name of [null, 'Jordan']) {
    const c = make(name);
    await c.handle('email s@x.com a question'); await new Promise(r => setTimeout(r, 10));
    await c.handle('send it'); await new Promise(r => setTimeout(r, 10));
  }
  assert.deepEqual(sent, ['Are you free?', 'Are you free?\n\nBest,  \nJordan']);
});

test('corrections, cancelling and other talk while a draft is open', () => {
  for (const t of ['No, it should be about how HE is bad at boxing, not me. Change that', 'no make it shorter', 'actually it needs to sound nicer']) assert.equal(parseDraftReply(t)?.kind, 'revise', t);
  for (const t of ['actually cancel that', 'forget the email', 'never mind']) assert.equal(parseDraftReply(t)?.kind, 'drop', t);
  for (const t of ['add milk to my grocery list', 'remove the 5pm reminder']) assert.equal(parseDraftReply(t), null, t);
});

test('wording, line breaks and second recipients are read correctly', () => {
  assert.equal(parseMailRequest('shoot Sam an email about lunch').recipient, 'Sam');
  assert.equal(parseMailRequest('email Sam I will be late').recipient, 'Sam');
  assert.equal(parseMailRequest('email is broken again'), null);
  assert.equal(parseMailRequest('email sam@x.com and alex@x.com saying hi').multiple, true);
  assert.equal(parseMailRequest('email Sam saying Hi Sam,\n\nRent is due.').content.body, 'Hi Sam,\n\nRent is due');
});

test('an old draft is never sent after a new request', async () => {
  const sent = [];
  const c = createMailComposer({ mail: () => ({ configured: true, search: async () => [] }), say: async () => {}, write: async () => 'Subject: a\n\nb', send: async a => { sent.push(a); return { sent: true }; } });
  const tick = () => new Promise(r => setTimeout(r, 10));
  await c.handle('email s@x.com a note'); await tick();
  await c.handle('email Jordan about the rent'); await tick();
  await c.handle('send it'); await tick();
  assert.deepEqual(sent, []);
});

test('finds the address by name from real headers, never inventing one', async () => {
  const msgs = [{ from: 'Jordan Lee <jordan.l@school.edu>', to: 'me@gmail.com' }, { from: 'Other <o@x.com>', to: '"Lee, Jordan" <jordan.l@school.edu>, a@b.com' }];
  assert.equal(addressFromMessages('Jordan lee', msgs), 'jordan.l@school.edu');
  assert.equal(addressFromMessages('Nobody Here', msgs), null);
  assert.match((await resolveRecipient('Zed Zed', { search: async () => [] })).error, /could not find an address/);
});

test('the recipient is addressed as you, and a correction made while writing is applied', async () => {
  const { toRecipient } = await import('../src/mail-send-intent.js');
  assert.equal(toRecipient('about how he is late to boxing'), 'about how you are late to boxing');
  assert.equal(toRecipient('he owes me a rematch with his gloves'), 'you owe me a rematch with your gloves');
  const prompts = [], said = [];
  let release;
  const c = createMailComposer({ mail: () => ({ configured: true, search: async () => [] }), say: async t => said.push(t), send: async () => ({ sent: true }),
    write: async p => { prompts.push(p); if (prompts.length === 1) await new Promise(r => { release = r; }); return `Subject: v${prompts.length}\n\nbody ${prompts.length}`; } });
  const tick = () => new Promise(r => setTimeout(r, 10));
  await c.handle('email s@x.com about how he is late'); await tick();
  assert.match((await c.handle('no, it should be about the rematch')).reply, /change that/);
  release(); await tick();
  assert.equal(prompts.length, 2);
  assert.match(said.at(-1), /body 2/);
});

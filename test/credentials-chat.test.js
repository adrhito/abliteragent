import test from 'node:test';
import assert from 'node:assert/strict';
import { createCredentialsChat } from '../src/credentials-chat.js';

function fixture(extra = {}) {
  const saved = new Map();
  const secrets = { configured: true, list: () => [...saved.entries()].map(([name, r]) => ({ name, username: r.username })), set: async (n, r) => { saved.set(n, r); }, remove: async n => saved.delete(n) };
  const events = [];
  const chat = createCredentialsChat({ secrets, testMailLogin: async () => ({ ok: true }), onMailConnected: x => events.push(['mail', x.user]), onCalendarConnected: () => events.push(['cal']), now: () => 1000, ...extra });
  return { chat, saved, events };
}
const say = (chat, text) => chat.intercept({ text, chatId: 'a' });

test('addaccount walks through site, username, password, 2FA and deletes the secret messages', async () => {
  const { chat, saved } = fixture();
  assert.match((await say(chat, '/addaccount Netflix')).reply, /site address/);
  await say(chat, 'netflix.com');
  await say(chat, 'me@x.com');
  const pass = await say(chat, 'hunter2hunter2');
  assert.equal(pass.deleteInbound, true);
  assert.ok(!pass.reply.includes('hunter2'));
  const done = await say(chat, 'skip');
  assert.match(done.reply, /netflix.*saved/i);
  assert.deepEqual({ ...saved.get('netflix') }, { username: 'me@x.com', password: 'hunter2hunter2', url: 'https://netflix.com' });
});

test('totp key message is deleted and never echoed', async () => {
  const { chat, saved } = fixture();
  await say(chat, '/addaccount bank'); await say(chat, 'skip'); await say(chat, 'u'); await say(chat, 'p4ssw0rd!');
  const r = await say(chat, 'JBSW Y3DP EHPK 3PXP');
  assert.equal(r.deleteInbound, true);
  assert.ok(!r.reply.includes('JBSW'));
  assert.equal(saved.get('bank').totpSecret, 'JBSWY3DPEHPK3PXP');
});

test('connect gmail validates login, saves it and tells the app', async () => {
  const { chat, saved, events } = fixture();
  await say(chat, '/connect gmail'); await say(chat, 'me@gmail.com');
  const r = await say(chat, 'abcd efgh ijkl mnop');
  assert.equal(r.deleteInbound, true); assert.match(r.reply, /connected me@gmail.com/i);
  assert.equal(saved.get('mail').password, 'abcdefghijklmnop');
  assert.deepEqual(events, [['mail', 'me@gmail.com']]);
});

test('a failed Gmail login is not saved and the message is still deleted', async () => {
  const { chat, saved } = fixture({ testMailLogin: async () => ({ ok: false, error: 'AUTHENTICATIONFAILED' }) });
  await say(chat, '/connect gmail'); await say(chat, 'me@gmail.com');
  const r = await say(chat, 'abcdefghijklmnop');
  assert.equal(r.deleteInbound, true); assert.equal(saved.size, 0); assert.match(r.reply, /Gmail said no/);
});

test('calendar link must be https and is deleted', async () => {
  const { chat, saved, events } = fixture();
  await say(chat, '/connect calendar');
  assert.match((await say(chat, 'http://nope')).reply, /https/);
  const r = await say(chat, 'https://calendar.google.com/calendar/ical/x/private-y/basic.ics');
  assert.equal(r.deleteInbound, true); assert.ok(saved.has('calendar')); assert.deepEqual(events, [['cal']]);
});

test('cancel, expiry and ordinary messages', async () => {
  let t = 1000; const { chat, saved } = fixture({ now: () => t });
  assert.equal(await say(chat, 'hello there'), null);
  await say(chat, '/addaccount x'); assert.match((await say(chat, '/cancel')).reply, /Cancelled/);
  await say(chat, '/addaccount y'); t += 11 * 60 * 1000;
  assert.equal(await say(chat, 'whatever'), null);
  assert.equal(saved.size, 0);
});

test('accounts list shows names, never passwords; remove works', async () => {
  const { chat } = fixture();
  await say(chat, '/addaccount a'); await say(chat, 'skip'); await say(chat, 'u1'); await say(chat, 'sekret-pass'); await say(chat, 'skip');
  const list = await say(chat, '/accounts');
  assert.match(list.reply, /a \(u1\)/); assert.ok(!list.reply.includes('sekret'));
  assert.match((await say(chat, '/removeaccount a')).reply, /Removed/);
});

test('without a vault key it explains instead of collecting secrets', async () => {
  const chat = createCredentialsChat({ secrets: { configured: false } });
  assert.match((await chat.intercept({ text: '/addaccount z' })).reply, /encryption key/);
});

test('a secret starting with / is taken as the answer; only exact /cancel cancels', async () => {
  const { chat, saved } = fixture();
  await say(chat, '/addaccount s'); await say(chat, 'skip'); await say(chat, 'u');
  const r = await say(chat, '/Hunter2!');
  assert.equal(r.handled, true); assert.equal(r.deleteInbound, true); assert.equal(chat.active('a'), true);
  const r2 = await say(chat, '/cancel now');
  assert.equal(r2.handled, true); assert.equal(chat.active('a'), false); // totp step: "/cancel now" is data, the flow finished
  assert.equal(saved.get('s').password, '/Hunter2!');
  await say(chat, '/addaccount t'); await say(chat, 'skip'); await say(chat, 'u'); await say(chat, '/start');
  assert.match((await say(chat, '/cancel')).reply, /Cancelled/); assert.equal(chat.active('a'), false);
  await say(chat, '/connect calendar');
  assert.equal((await say(chat, '/help')).handled, true); assert.equal(chat.active('a'), true);
});

test('fails closed: an error while a flow is live is swallowed with a delete and a retry hint', async () => {
  const { chat } = fixture({ onMailConnected: () => { throw new Error('rebuild failed'); } });
  await say(chat, '/connect gmail'); await say(chat, 'me@gmail.com');
  const r = await say(chat, 'abcd efgh ijkl mnop');
  assert.equal(r.handled, true); assert.equal(r.deleteInbound, true); assert.match(r.reply, /Something went wrong, send \/cancel/);
  assert.ok(!r.reply.includes('abcd'));
});

test('forwarded and non-text messages during a secret step are swallowed, not taken', async () => {
  const { chat } = fixture();
  await chat.intercept({ text: '/connect calendar', chatId: 'a' });
  const f = await chat.intercept({ text: 'https://x.test/secret', chatId: 'a', forwarded: true });
  assert.equal(f.handled, true); assert.equal(f.deleteInbound, true); assert.equal(chat.active('a'), true);
  const v = await chat.intercept({ chatId: 'a', nonText: true });
  assert.equal(v.handled, true); assert.equal(v.deleteInbound, true);
});

test('addaccount for gmail/google is redirected to the app-password flow', async () => {
  const { chat, saved } = fixture();
  for (const n of ['gmail', 'Google', 'mail', 'calendar']) assert.match((await say(chat, `/addaccount ${n}`)).reply, /\/connect gmail/);
  assert.equal(saved.size, 0);
  assert.match((await say(chat, '/addaccount google-login')).reply, /site address/);
});

test('plain-language requests to connect mail or calendar start the private flow', async () => {
  for (const [msg, expect] of [['connect my gmail', /Gmail address/], ['can you hook up my email', /Gmail address/], ['set up my calendar', /Secret address/], ['add my google calendar please', /Secret address/]]) {
    const { chat } = fixture();
    const r = await say(chat, msg);
    assert.ok(r && expect.test(r.reply), `${msg} -> ${r?.reply}`);
  }
  const { chat } = fixture();
  assert.equal(await say(chat, 'what is my gmail password hint'), null);
  assert.equal(await say(chat, 'please disconnect my gmail'), null);
  assert.equal(await say(chat, 'how do I connect a printer'), null);
});

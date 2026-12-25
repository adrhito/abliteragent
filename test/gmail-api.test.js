import test from 'node:test';
import assert from 'node:assert/strict';
import { createGmailApi } from '../src/connectors/gmail-api.js';
import { createCredentialsChat } from '../src/credentials-chat.js';

const json = body => ({ ok: true, status: 200, json: async () => body });

test('gmail api adapter lists, flags unread and reads via OAuth tokens', async () => {
  const calls = [];
  const googleAuth = { isConnected: () => true, getAccessToken: async () => 'tok' };
  const fetchImpl = async url => {
    calls.push(String(url));
    if (url.includes('/messages?') && url.includes('UNREAD')) return json({ messages: [{ id: 'aaaaaa1' }] });
    if (url.includes('/messages?')) return json({ messages: [{ id: 'aaaaaa1' }, { id: 'bbbbbb2' }] });
    if (url.includes('format=full')) return json({ id: 'aaaaaa1', labelIds: ['UNREAD'], snippet: 'hi', payload: { headers: [{ name: 'Subject', value: 'Hello' }], mimeType: 'text/plain', body: { data: Buffer.from('body text').toString('base64url') } } });
    const id = url.includes('aaaaaa1') ? 'aaaaaa1' : 'bbbbbb2';
    return json({ id, internalDate: '1700000000000', snippet: 's', payload: { headers: [{ name: 'From', value: 'a@b.co' }, { name: 'Subject', value: `S-${id}` }] } });
  };
  const mail = createGmailApi({ googleAuth, fetchImpl });
  assert.equal(mail.configured, true);
  const list = await mail.listRecent({ limit: 5 });
  assert.deepEqual(list.map(m => [m.subject, m.unread]), [['S-aaaaaa1', true], ['S-bbbbbb2', false]]);
  const full = await mail.read({ id: 'aaaaaa1' });
  assert.equal(full.text, 'body text');
  assert.equal(mail.connector().definitions().some(d => d.function.name === 'mail_search'), true);
});

test('/connect gmail google asks for the OAuth client, then hands out a Google link', async () => {
  let configured = false, saved;
  const googleAuth = {
    status: () => ({ configured, authorized: false }),
    configure: async c => { configured = true; saved = c; },
    begin: () => ({ url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' }),
    isConnected: () => false,
  };
  const secrets = { configured: true, set: async () => {}, list: () => [] };
  const chat = createCredentialsChat({ secrets, googleAuth, send: () => {} });
  let r = await chat.intercept({ text: '/connect gmail google', chatId: '1' });
  assert.match(r.reply, /OAuth client/);
  r = await chat.intercept({ text: 'abc123.apps.googleusercontent.com', chatId: '1' });
  assert.equal(r.deleteInbound, true);
  r = await chat.intercept({ text: 'GOCSPX-abcdefghijkl', chatId: '1' });
  assert.equal(saved.clientId, 'abc123.apps.googleusercontent.com');
  assert.equal(r.link.label, 'Sign in with Google');
  assert.match(r.link.url, /accounts\.google\.com/);
});

test('one-message login saves the account, deletes the message and signs in', async () => {
  const saved = {}; const logins = [];
  const secrets = { configured: true, set: async (n, v) => { saved[n] = v; }, list: () => [] };
  const chat = createCredentialsChat({ secrets, onLogin: n => logins.push(n), send: () => {} });
  const r = await chat.intercept({ text: 'log into netflix, username bob@x.com password hunter22', chatId: '1' });
  assert.equal(r.deleteInbound, true);
  assert.deepEqual([saved.netflix.username, saved.netflix.password, saved.netflix.url], ['bob@x.com', 'hunter22', 'https://netflix.com']);
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(logins, ['netflix']);
});

test('startAccount skips the name/site questions and accepts "user X password Y" in one go', async () => {
  const saved = {};
  const secrets = { configured: true, set: async (n, v) => { saved[n] = v; }, list: () => [] };
  const chat = createCredentialsChat({ secrets, send: () => {} });
  assert.match(chat.startAccount('1', 'spotify.com').reply, /username or email/);
  let r = await chat.intercept({ text: 'user me@x.com password abc12345', chatId: '1' });
  assert.match(r.reply, /authenticator/);
  r = await chat.intercept({ text: 'skip', chatId: '1' });
  assert.equal(saved.spotify.username, 'me@x.com');
  assert.equal(saved.spotify.password, 'abc12345');
});

test('a /login path in the site is not mistaken for the username label', async () => {
  const saved = {};
  const secrets = { configured: true, set: async (n, v) => { saved[n] = v; }, list: () => [] };
  const chat = createCredentialsChat({ secrets, onLogin: () => {}, send: () => {} });
  await chat.intercept({ text: 'log into the-internet.herokuapp.com/login username tomsmith password SuperSecretPassword!', chatId: '1' });
  assert.equal(saved['the-internet'].username, 'tomsmith');
  assert.equal(saved['the-internet'].url, 'https://the-internet.herokuapp.com/login');
});

import { createIMessage } from '../src/imessage.js';
test('imessage polls BlueBubbles, ignores non-owners, answers the owner', async () => {
  const sent = [];
  const msgs = [
    { guid: 'g1', text: 'hello', isFromMe: false, dateCreated: 2, handle: { address: '+1 (555) 123-4567' }, chats: [{ guid: 'iMessage;-;+15551234567' }] },
    { guid: 'g2', text: 'spam', isFromMe: false, dateCreated: 3, handle: { address: '+19998887777' }, chats: [{ guid: 'iMessage;-;+19998887777' }] },
    { guid: 'g3', text: 'mine', isFromMe: true, dateCreated: 4, handle: { address: '+15551234567' } },
  ];
  const fetchImpl = async (url, opt) => {
    if (String(url).includes('/message/query')) return { ok: true, json: async () => ({ data: msgs }) };
    sent.push(JSON.parse(opt.body)); return { ok: true, json: async () => ({}) };
  };
  const agent = { run: async ({ text }) => `echo ${text}` };
  const im = createIMessage({ config: { imessageEnabled: true, imessageUrl: 'http://192.168.1.20:1234', imessagePassword: 'pw', imessageOwners: ['+15551234567'] }, agent, fetchImpl, now: () => 1 });
  await im.poll();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatGuid, 'iMessage;-;+15551234567');
  assert.equal(sent[0].message, 'echo hello');
});

test('/addaccount flow signs in right after saving and hands over the pending task', async () => {
  const calls = [];
  const secrets = { configured: true, set: async () => {}, list: () => [] };
  const chat = createCredentialsChat({ secrets, onLogin: (n, t) => calls.push([n, t]), send: () => {} });
  chat.startAccount('1', 'netflix.com', 'cancel it');
  await chat.intercept({ text: 'me@x.com', chatId: '1' });
  await chat.intercept({ text: 'pw123456', chatId: '1' });
  await chat.intercept({ text: 'skip', chatId: '1' });
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(calls, [['netflix', 'cancel it']]);
});

test('gmail adapter flags needsReauth when Google rejects the stored sign-in', async () => {
  const googleAuth = { isConnected: () => true, getAccessToken: async () => { throw new Error('invalid_grant'); } };
  const mail = createGmailApi({ googleAuth, fetchImpl: async () => { throw new Error('unreachable'); } });
  await assert.rejects(mail.listRecent({ limit: 3 }));
  assert.equal(mail.status().needsReauth, true);
});

import { parseLoginIntent } from '../src/login-intent.js';
test('login intent: sites, follow-up tasks, and what must not match', () => {
  assert.deepEqual(parseLoginIntent('log into my netflix and cancel it'), { site: 'netflix', task: 'cancel it' });
  assert.deepEqual(parseLoginIntent('login to the-internet and tell me what the page says'), { site: 'the-internet', task: 'tell me what the page says' });
  assert.deepEqual(parseLoginIntent('Please log into github'), { site: 'github', task: '' });
  assert.deepEqual(parseLoginIntent('sign in to my bank, then check my balance'), { site: 'bank', task: 'check my balance' });
  for (const t of ['log into gmail', 'I cant log in', 'log in', '/login x', 'how do I log into my router when it is broken and the dog ate my password']) assert.equal(parseLoginIntent(t), null);
});

test('review fixes: https:// in a one-message login, "from my X", archived-mail search, insecure iMessage URL', async () => {
  const saved = {};
  const chat = createCredentialsChat({ secrets: { configured: true, set: async (n, v) => { saved[n] = v; }, list: () => [] }, onLogin: () => {}, send: () => {} });
  await chat.intercept({ text: 'log into https://netflix.com user me@x.com password pw12345', chatId: '1' });
  assert.equal(saved.netflix?.url, 'https://netflix.com');
  assert.equal(saved.https, undefined);
  // a search with no folder must not be restricted to the inbox
  const urls = [];
  const mail = createGmailApi({ googleAuth: { isConnected: () => true, getAccessToken: async () => 't' }, fetchImpl: async u => { urls.push(String(u)); return { ok: true, json: async () => ({ messages: [] }) }; } });
  await mail.search({ query: 'from:venmo' });
  assert.ok(urls.length && urls.every(u => !u.includes('labelIds=INBOX')));
  const insecure = createIMessage({ config: { imessageEnabled: true, imessageUrl: 'http://example.com:1234', imessagePassword: 'pw', imessageOwners: ['+15551234567'] }, agent: {} });
  assert.equal(insecure.enabled, false);
});

test('a brief network failure during token refresh does not ask the owner to sign in again', async () => {
  const net = Object.assign(new Error('network down'), { transient: true });
  const mail = createGmailApi({ googleAuth: { isConnected: () => true, getAccessToken: async () => { throw net; } }, fetchImpl: async () => { throw new Error('unreachable'); } });
  await assert.rejects(mail.listRecent({ limit: 3 }));
  assert.equal(mail.status().needsReauth, false);
});

test('gmail api: send builds a valid raw message from the account address; html-only mail is turned into text', async () => {
  const calls = [];
  const googleAuth = { isConnected: () => true, getAccessToken: async scopes => { calls.push(scopes[0]); return 't'; } };
  const fetchImpl = async (url, opt) => {
    const u = String(url);
    if (u.endsWith('/profile')) return json({ emailAddress: 'me@gmail.com' });
    if (u.endsWith('/messages/send')) { calls.push(JSON.parse(opt.body).raw); return json({ id: 'sent1' }); }
    return json({ id: 'hhhhhh1', labelIds: [], payload: { headers: [{ name: 'Subject', value: 'Hi' }], mimeType: 'text/html', body: { data: Buffer.from('<p>Hello <b>there</b></p>').toString('base64url') } } });
  };
  const mail = createGmailApi({ googleAuth, fetchImpl });
  const sent = await mail.send({ to: 'friend@example.com', subject: 'Lunch', body: 'Noon?' });
  assert.equal(sent.sent, true);
  assert.ok(calls.includes('https://www.googleapis.com/auth/gmail.send'));
  const raw = Buffer.from(calls.find(c => !c.startsWith('http')), 'base64url').toString('utf8');
  assert.match(raw, /^From: me@gmail\.com/m);
  assert.match(raw, /^To: friend@example\.com/m);
  await assert.rejects(mail.send({ to: 'not-an-address', subject: 'x', body: 'y' }));
  const full = await mail.read({ id: 'hhhhhh1' });
  assert.match(full.text, /Hello\s+there/);
});

test('a 401 from Gmail forces one token refresh; if Google then rejects the refresh the sign-in is flagged as lapsed', async () => {
  const forced = [];
  const googleAuth = { isConnected: () => true, getAccessToken: async (_s, opt) => { if (opt?.force) { forced.push(1); throw new Error('invalid_grant'); } return 'stale'; } };
  const mail = createGmailApi({ googleAuth, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
  await assert.rejects(mail.listRecent({ limit: 2 }));
  assert.equal(forced.length, 1);
  assert.equal(mail.status().needsReauth, true);
});

import { createGoogleCalendar } from '../src/connectors/google-calendar.js';
test('google calendar adapter returns events in the shape the heads-up watcher expects', async () => {
  const googleAuth = { isConnected: () => true, status: () => ({ scopes: ['https://www.googleapis.com/auth/calendar.events'] }), getAccessToken: async () => 't' };
  const fetchImpl = async () => json({ items: [
    { id: 'e1', summary: 'Dentist', location: 'Main St', start: { dateTime: '2026-12-21T15:00:00Z' }, end: { dateTime: '2026-12-21T16:00:00Z' } },
    { id: 'e2', summary: 'Holiday', start: { date: '2026-12-25' }, end: { date: '2026-12-26' } },
    { id: 'e3', status: 'cancelled', summary: 'Gone', start: { dateTime: '2026-12-22T10:00:00Z' }, end: { dateTime: '2026-12-22T11:00:00Z' } },
  ] });
  const cal = createGoogleCalendar({ googleAuth, fetchImpl, now: () => Date.parse('2026-12-20T12:00:00Z') });
  assert.equal(cal.configured, true);
  const ev = await cal.upcoming({ limit: 10 });
  assert.deepEqual(ev.map(e => [e.id, e.title, e.allDay]), [['e1', 'Dentist', false], ['e2', 'Holiday', true]]);
  assert.equal(ev[0].start, Date.parse('2026-12-21T15:00:00Z'));
  const out = await cal.connector().execute('agenda_upcoming', { days: 7 });
  assert.equal(out.events.length, 2);
});

test('"trust <host> for <login>" adds the domain to the saved login and signs in again', async () => {
  const store = { wiki: { username: 'u@x.com', password: 'pw12345678', url: 'https://en.wikipedia.org/login' } };
  const logins = [];
  const secrets = { configured: true, has: n => n in store, use: n => store[n], set: async (n, v) => { store[n] = v; }, list: () => [] };
  const chat = createCredentialsChat({ secrets, onLogin: n => logins.push(n), send: () => {} });
  const r = await chat.intercept({ text: 'trust auth.wikimedia.org for wiki', chatId: '1' });
  assert.match(r.reply, /auth\.wikimedia\.org/);
  assert.deepEqual(store.wiki.hosts, ['auth.wikimedia.org']);
  assert.equal(store.wiki.password, 'pw12345678');
  await new Promise(r2 => setTimeout(r2, 5));
  assert.deepEqual(logins, ['wiki']);
  assert.match((await chat.intercept({ text: 'trust x.example.com for nothing', chatId: '1' })).reply, /no login called/);
});

import { createLiveView } from '../src/liveview.js';
test('live view page(): returns the current page text capped, and idle when no page is open', async () => {
  const ok = createLiveView({ remote: { raw: async route => { assert.equal(route, '/v1/browser/text'); return { url: 'https://example.com/a', text: 'x'.repeat(5000), truncated: false }; } }, store: {}, config: {} });
  const page = await ok.page();
  assert.equal(page.idle, false);
  assert.equal(page.url, 'https://example.com/a');
  assert.equal(page.text.length, 4000);
  assert.equal(page.truncated, true);
  const down = createLiveView({ remote: { raw: async () => { throw new Error('no session'); } }, store: {}, config: {} });
  assert.equal((await down.page()).idle, true);
});

test('/connect gmail asks for an app password until a Google client is set up', async () => {
  let configured = false;
  const googleAuth = { status: () => ({ configured, authorized: false }), begin: () => ({ url: 'https://accounts.google.com/x' }) };
  const chat = createCredentialsChat({ secrets: { configured: true }, googleAuth });
  const first = await chat.intercept({ text: '/connect gmail', chatId: '1' });
  assert.match(first.reply, /myaccount\.google\.com\/apppasswords/);
  assert.doesNotMatch(first.reply, /OAuth client/);
  configured = true;
  assert.equal((await chat.intercept({ text: '/connect gmail', chatId: '2' })).link.label, 'Sign in with Google');
});

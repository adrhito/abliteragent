import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createSecrets, createSecretsConnector } from '../src/secrets.js';
import { createCredentialsChat } from '../src/credentials-chat.js';

const mk = () => { const s = createSecrets({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'l2fa-')), env: { SECRETS_KEY: 'k'.repeat(40) } }); s.set('shop', { username: 'bob', password: 'Pw-Pw-Pw-12', url: 'https://shop.example.com/' }); return s; };
const remoteFor = needsFirst => { const calls = []; return { calls, definitions: () => [{ function: { name: 'remote_browser_open' } }], async raw(route, body) { calls.push(body); return body.totp || body.resume ? { loggedIn: true, title: 'Home', url: 'https://shop.example.com/', needs: 'none' } : { loggedIn: false, title: 'Verify', url: 'https://shop.example.com/v', needs: needsFirst }; } }; };

test('2FA: the owner is asked for the code, it is typed on the same page and never returned', async () => {
  const sent = []; const chat = createCredentialsChat({ secrets: mk(), send: t => { sent.push(t); return true; } });
  const remote = remoteFor('2fa');
  const c = createSecretsConnector({ secrets: mk(), remote, askOwner: q => chat.ask('7', q, 2000) });
  const pending = c.execute('remote_browser_login', { secret: 'shop' });
  await new Promise(r => setTimeout(r, 20));
  assert.match(sent[0], /verification code/);
  assert.equal(chat.active('7'), true);
  const verdict = await chat.intercept({ text: '123 456', chatId: '7' });
  assert.equal(verdict.deleteInbound, true);
  const out = await pending;
  assert.equal(out.loggedIn, true);
  assert.equal(remote.calls[1].totp, '123456'); assert.equal(remote.calls[1].url, undefined);
  assert.ok(!JSON.stringify(out).includes('123456'));
  assert.equal(chat.active('7'), false);
});

test('2FA: approve-on-phone reply resumes, silence times out with a note', async () => {
  const chat = createCredentialsChat({ secrets: mk(), send: () => true });
  const r1 = remoteFor('2fa');
  const c = createSecretsConnector({ secrets: mk(), remote: r1, askOwner: q => chat.ask('7', q, 2000) });
  const p = c.execute('remote_browser_login', { secret: 'shop' });
  await new Promise(r => setTimeout(r, 20));
  await chat.intercept({ text: 'done', chatId: '7' });
  assert.equal((await p).loggedIn, true); assert.equal(r1.calls[1].resume, true);
  const c2 = createSecretsConnector({ secrets: mk(), remote: remoteFor('2fa'), askOwner: q => chat.ask('7', q, 30) });
  const out = await c2.execute('remote_browser_login', { secret: 'shop' });
  assert.equal(out.loggedIn, false); assert.match(out.note, /did not send a code/);
});

test('2FA: /cancel aborts and ask without a sender resolves null', async () => {
  const chat = createCredentialsChat({ secrets: mk(), send: () => true });
  const p = chat.ask('7', 'q?', 2000); await chat.intercept({ text: '/cancel', chatId: '7' });
  assert.equal(await p, null);
  assert.equal(await createCredentialsChat({ secrets: mk() }).ask('7', 'q?'), null);
});

test('connect gmail with a normal password: saved for the browser, signed in in the background, message deleted', async () => {
  const s = mk(); const sent = [];
  const chat = createCredentialsChat({ secrets: s, send: t => { sent.push(t); return true; }, webLogin: async () => ({ inbox: 'Inbox (3)' }) });
  await chat.intercept({ text: '/connect gmail', chatId: '7' });
  await chat.intercept({ text: 'me@gmail.com', chatId: '7' });
  const r = await chat.intercept({ text: 'My Real Pass 9!', chatId: '7' });
  assert.equal(r.deleteInbound, true); assert.match(r.reply, /Signing in/);
  assert.equal(s.use('gmail').username, 'me@gmail.com');
  await new Promise(x => setTimeout(x, 20));
  assert.match(sent[0], /Signed in to your Gmail/);
});

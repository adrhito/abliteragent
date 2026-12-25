// Drives the real features wiring (interceptor chain, credentials chat, login report) with a fake Telegram, agent and tools.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { createStore } from '../src/store.js';
import { createFeatures } from '../src/features.js';

test('"log into netflix and cancel it": asks once, signs in, reports, then runs the task', async () => {
  process.env.SECRETS_KEY = 'k'.repeat(40);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flogin-'));
  const config = { ...loadConfig({ ADMIN_TOKEN: 'a'.repeat(40) }), dataDir, workspaceDir: dataDir, telegramOwnerIds: [7] };
  const store = await createStore({ dataDir });
  const features = await createFeatures({ config, store, fetchImpl: async () => { throw new Error('offline'); } });
  let interceptor; const sent = [], ran = [], calls = [];
  const telegram = { setInterceptor: fn => { interceptor = fn; }, setApprovalHandler() {}, setMediaHandler() {}, setButtonHandler() {}, registerCommand() {}, sendToOwner: async t => { sent.push(t); return true; }, sendPhotoToOwner: async () => true };
  const tools = { execute: async (n, a) => { calls.push([n, a]); return { loggedIn: true, title: 'Home', needs: 'none' }; }, addConnector() {}, remote: null };
  const agent = { run: async ({ text }) => { ran.push(text); return 'cancelled it'; } };
  features.attach({ tools, agent, telegram, sms: null });
  const say = text => interceptor({ text, chatId: '7' });
  const settle = () => new Promise(r => setTimeout(r, 30));

  let r = await say('log into netflix and cancel it');
  assert.match(r.reply, /do not have a login for netflix/);
  r = await say('user me@x.com password hunter22');
  assert.match(r.reply, /authenticator/);
  r = await say('skip');
  assert.match(r.reply, /Signing in now/);
  await settle();
  assert.deepEqual(calls, [['remote_browser_login', { secret: 'netflix' }]]);
  assert.ok(sent.some(t => /Logged in to netflix/.test(t)));
  assert.match(ran[0], /cancel it/);
  assert.ok(sent.includes('cancelled it'));

  // saved now: a plain "log into netflix" goes straight to the login
  r = await say('log into netflix');
  assert.match(r.reply, /Logging in to netflix/);
  await settle();
  assert.equal(calls.length, 2);
  // mail and unrelated chatter are left for the model
  assert.equal(await say('log into gmail'), null);
  assert.equal(await say('how was your day'), null);
  await store.close();
});

test('when Google rejects the stored sign-in, the owner gets one fresh sign-in link', async () => {
  process.env.SECRETS_KEY = 'k'.repeat(40);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freauth-'));
  const config = { ...loadConfig({ ADMIN_TOKEN: 'a'.repeat(40) }), dataDir, workspaceDir: dataDir, telegramOwnerIds: [7] };
  const store = await createStore({ dataDir });
  let begins = 0;
  const googleAuth = {
    isConnected: () => true, status: () => ({ configured: true, authorized: true, clientIdSet: true }), onConnected() {}, configure: async () => {},
    getAccessToken: async () => { throw new Error('invalid_grant'); },
    begin: () => { begins++; return { url: 'https://accounts.google.com/o/oauth2/v2/auth?fresh=1' }; },
  };
  const features = await createFeatures({ config, store, fetchImpl: async () => { throw new Error('offline'); }, googleAuth });
  let interceptor; const sent = [];
  const telegram = { setInterceptor: fn => { interceptor = fn; }, setApprovalHandler() {}, setMediaHandler() {}, setButtonHandler() {}, registerCommand() {}, sendToOwner: async t => { sent.push(t); return true; }, sendPhotoToOwner: async () => true };
  features.attach({ tools: { execute: async () => ({}), addConnector() {}, remote: null }, agent: { run: async () => '' }, telegram, sms: null });

  await interceptor({ text: 'check my email', chatId: '7' }); // the mail read fails: Google says the sign-in is no good
  await new Promise(r => setTimeout(r, 30));
  await features.tick(); await features.tick(); // two ticks, still only one nudge
  const links = sent.filter(t => /signed me out of your Gmail/.test(t));
  assert.equal(links.length, 1);
  assert.equal(begins, 1);
  await store.close();
});

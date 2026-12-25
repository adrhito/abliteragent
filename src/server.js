import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { createAgent } from './agent/index.js';
import { createTools } from './connectors/index.js';
import { createSms } from './sms/index.js';
import { createStore } from './store.js';
import { loadConfig } from './config.js';
import { createGoogleAuth } from './auth/google.js';
import { createScheduler } from './scheduler.js';
import { createTelegram } from './telegram/index.js';
import { createOrders } from './orders.js';
import { createSmsGate } from './smsgate/index.js';
import { createTelnyx } from './telnyx/index.js';
import { viewKey } from './view-key.js';
import { createLoginCodes } from './login-codes.js';
import { createSmsTunnel } from './smstunnel.js';
import { createModels, createVault } from './models.js';
import { createFeatures } from './features.js';
import { createIMessage } from './imessage.js';

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/window', ['window.html', 'text/html; charset=utf-8']],
  ['/window.css', ['window.css', 'text/css; charset=utf-8']],
  ['/window.js', ['window.js', 'text/javascript; charset=utf-8']],
]);
function send(res, status, body, type = 'application/json; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, {
    ...extraHeaders, 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  });
  res.end(Buffer.isBuffer(body) ? body : typeof body === 'object' ? JSON.stringify(body) : body);
}
// Failed admin-token attempts are counted per remote address, so one noisy peer (for example a
// sandboxed worker on the compose network) cannot lock the owner out. A much higher global cap
// still bounds a distributed guesser.
export function createAuthLimiter({ max = 10, windowMs = 60000, globalMax = 200, maxKeys = 1000, now = Date.now } = {}) {
  const peers = new Map(); let globalFailures = [], globalLockedUntil = 0;
  const entry = key => { let e = peers.get(key); if (!e) { e = { failures: [], lockedUntil: 0 }; peers.set(key, e); } return e; };
  function prune(t) { if (peers.size < maxKeys) return; for (const [k, e] of peers) if (e.lockedUntil <= t && e.failures.every(x => t - x >= windowMs)) peers.delete(k); if (peers.size >= maxKeys) peers.delete(peers.keys().next().value); }
  return {
    locked(key = '') { const t = now(); return t < globalLockedUntil || t < (peers.get(key)?.lockedUntil ?? 0); },
    fail(key = '') {
      const t = now(); prune(t);
      const e = entry(key); e.failures = e.failures.filter(x => t - x < windowMs); e.failures.push(t);
      if (e.failures.length >= max) { e.lockedUntil = t + windowMs; e.failures = []; }
      globalFailures = globalFailures.filter(x => t - x < windowMs); globalFailures.push(t);
      if (globalFailures.length >= globalMax) { globalLockedUntil = t + windowMs; globalFailures = []; }
    },
    ok(key = '') { const e = peers.get(key); if (e) { e.failures = []; if (e.lockedUntil <= now()) peers.delete(key); } },
  };
}
function authorized(req, token) {
  const supplied = req.headers.authorization;
  if (typeof supplied !== 'string' || !token || token.length < 32) return false;
  const expected = Buffer.from(`Bearer ${token}`), candidate = Buffer.from(supplied);
  return expected.length === candidate.length && timingSafeEqual(expected, candidate);
}
async function readBodyRaw(req, limit) {
  const chunks = []; let length = 0;
  for await (const chunk of req) { length += chunk.length; if (length > limit) throw Object.assign(new Error('Request too large'), { status: 413 }); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
async function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let length = 0; const chunks = []; let failed = false;
    req.on('data', chunk => {
      length += chunk.length;
      if (length > limit) {
        if (!failed) { failed = true; reject(Object.assign(new Error('Request too large'), { status: 413 })); }
        chunks.length = 0;
      } else if (!failed) chunks.push(chunk);
    });
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', () => reject(Object.assign(new Error('Request interrupted'), { status: 400 })));
  });
}
const listen = (server, port, host) => new Promise((resolve, reject) => {
  server.once('error', reject); server.listen(port, host, () => { server.removeListener('error', reject); resolve(server.address()); });
});
const closeServer = server => new Promise(resolve => { if (server.listening) server.close(resolve); else resolve(); });

export async function createApplication({ config, store, agent, tools, sms, googleAuth, scheduler, telegram, orders, models, smsGate, telnyx, features, fetchImpl = fetch } = {}) {
  config ??= loadConfig();
  if (!config.adminToken || config.adminToken.length < 32) throw new Error('Run npm run setup: ADMIN_TOKEN must contain at least 32 characters.');
  const ownsStore = !store;
  store ??= await createStore({ dataDir: config.dataDir });
  const smsTunnel = createSmsTunnel({ config, store });
  let imessage;
  try {
    googleAuth ??= await createGoogleAuth({ config });
    if (!scheduler && config.remindersEnabled !== false && !tools) scheduler = await createScheduler({ dataDir: config.dataDir, timezone: config.timezone || 'UTC' });
    if (!tools) {
      orders ??= await createOrders({ dataDir: config.dataDir, config });
      const vault = createVault({ dataDir: config.dataDir, passphraseProvider: () => process.env.VAULT_PASSPHRASE });
      models ??= createModels({ config, dataDir: config.dataDir, vault, fetchImpl });
    }
    const ownsTools = !tools;
    if (ownsTools) features ??= await createFeatures({ config, store, fetchImpl, googleAuth });
    tools ??= createTools({ config, store, googleAuth, scheduler, orders, models, extraConnectors: features?.extraConnectors ?? [], approvals: features?.approvals });
    agent ??= createAgent({ config, store, tools, models, mainProfile: config.mainModelProfile || undefined });
    const texting = { run: async args => (await features?.direct?.(args.text, args.conversationId)) ?? agent.run(args) };
    sms ??= createSms({ config, store, agent: texting });
    telegram ??= createTelegram({ config, store, agent });
    smsGate ??= createSmsGate({ config, store, agent: texting });
    telnyx ??= createTelnyx({ config, store, agent: texting });
    imessage = createIMessage({ config, agent: texting });
    if (ownsTools) features.attach({ tools, agent, telegram, sms });
  } catch (error) { if (ownsStore) await store.close(); throw error; }
  let activeChats = 0, stopping = false, worker, featureTimer, workerErrors = 0;
  // Reminder delivery. The scheduler marks a reminder 'delivering' before calling this, so a crash never re-sends.
  async function deliverReminder(reminder) {
    const handle = /^imessage:(.+)$/.exec(String(reminder.conversationId ?? ''))?.[1];
    if (handle) {
      if (!config.imessageEnabled || !imessage?.send) throw new Error('iMessage is not enabled; reminder not sent.');
      await imessage.send(handle, `Reminder: ${reminder.text}`);
      return;
    }
    if (reminder.channel === 'sms') {
      // Without Twilio, the reminder goes out through whichever other text provider is set up.
      const other = config.smsEnabled ? null : config.telnyxEnabled ? ['telnyx', telnyx] : config.smsGateEnabled ? ['smsgate', smsGate] : null;
      if (other && config.ownerPhones?.length) {
        await store.createPreparedSms({ id: `reminder-${reminder.id}`, from: config.ownerPhones[0], to: other[0], status: 'prepared', response: `Reminder: ${reminder.text}`, createdAt: new Date().toISOString(), kind: 'reminder' });
        other[1].processPending().catch(() => {});
        return;
      }
      if (!config.smsEnabled || !config.ownerPhones?.length || !config.twilioPhoneNumber) throw new Error('SMS is not enabled; reminder not sent.');
      await store.createPreparedSms({ id: `reminder-${reminder.id}`, from: config.ownerPhones[0], to: config.twilioPhoneNumber, status: 'prepared', response: `Reminder: ${reminder.text}`, createdAt: new Date().toISOString(), kind: 'reminder' });
      sms.processPending().catch(() => {});
      return;
    }
    if (reminder.channel === 'telegram' || (reminder.channel === 'console' && String(reminder.conversationId ?? '').startsWith('telegram:'))) {
      // A false result means nothing was sent, so trying again cannot send it twice.
      for (let attempt = 1; !(await telegram.sendToOwner(`Reminder: ${reminder.text}`)); attempt++) {
        if (attempt >= 3 || stopping) throw new Error('Telegram is not connected; reminder not sent.');
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
      return;
    }
    await store.appendMessage(reminder.conversationId ?? 'console', { role: 'assistant', content: `Reminder: ${reminder.text}` });
  }
  const authLimiter = createAuthLimiter();
  const loginCodes = createLoginCodes();
  async function modelStatus() {
    try {
      const result = await fetchImpl(`${config.modelBaseUrl.replace(/\/$/, '')}/models`, {
        signal: AbortSignal.timeout(2500), redirect: 'error',
        headers: config.modelApiKey ? { Authorization: `Bearer ${config.modelApiKey}` } : {},
      });
      if (!result.ok) return { reachable: false, available: false };
      const payload = await result.json();
      return { reachable: true, available: Array.isArray(payload.data) && payload.data.some(item => item.id === config.modelName) };
    } catch { return { reachable: false, available: false }; }
  }
  const adminServer = http.createServer({ connectionsCheckingInterval: 1000 }, async (req, res) => {
    try {
      // Host restriction prevents DNS rebinding into the local operations interface.
      if (!/^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(req.headers.host ?? '')) return send(res, 403, { error: 'Local access only' });
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/oauth/google/callback') {
        const values = Object.create(null);
        for (const [key, value] of url.searchParams) {
          if (Object.hasOwn(values, key) || value.length > 4096) return send(res, 400, 'Invalid authorization callback.', 'text/plain; charset=utf-8');
          values[key] = value;
        }
        try {
          await googleAuth.handleCallback({ code: values.code, state: values.state, error: values.error });
        } catch {
          return send(res, 400, 'Google authorization was not completed. Return to the local dashboard and start the connection again.', 'text/plain; charset=utf-8');
        }
        // The credential save already succeeded. Audit failure must not misreport consent failure.
        await store.audit({ type: 'google_authorization_saved' }).catch(() => {});
        return send(res, 200, '<!doctype html><html lang="en"><meta charset="utf-8"><title>Google connected</title><h1>Google connection saved</h1><p>You can close this tab and return to the <a href="/">local dashboard</a>.</p></html>', 'text/html; charset=utf-8');
      }
      if (url.pathname.startsWith('/api/')) {
        const peer = req.socket?.remoteAddress ?? '';
        if (authLimiter.locked(peer)) return send(res, 429, { error: 'Too many failed attempts. Wait a minute.' });
        // Trading a one-time code for the token is the only call made without it. Same-origin only.
        if (req.method === 'POST' && url.pathname === '/api/login-code/redeem') {
          if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return send(res, 403, { error: 'Origin rejected' });
          let code; try { code = JSON.parse(await readBody(req, 1024))?.code; } catch { return send(res, 400, { error: 'Invalid request' }); }
          if (!loginCodes.redeem(code)) { authLimiter.fail(peer); return send(res, 401, { error: 'Sign-in link expired or already used' }); }
          return send(res, 200, { token: config.adminToken });
        }
        // The conversation window holds a read-only key that opens this one route and nothing else.
        const conversationRead = req.method === 'GET' && url.pathname === '/api/conversation';
        if (!authorized(req, config.adminToken) && !(conversationRead && authorized(req, viewKey(config.adminToken)))) {
          // Another web page cannot use up the sign-in attempts and lock the owner out, so its requests are not counted.
          let foreign = false; if (req.headers.origin) { try { foreign = new URL(req.headers.origin).host !== req.headers.host; } catch { foreign = true; } }
          if (!foreign) authLimiter.fail(peer);
          return send(res, 401, { error: 'Admin token required' });
        }
        authLimiter.ok(peer);
        if (req.headers.origin) {
          let validOrigin = false;
          try { const origin = new URL(req.headers.origin); validOrigin = origin.protocol === 'http:' && origin.host === req.headers.host; } catch { /* deny */ }
          if (!validOrigin) return send(res, 403, { error: 'Origin rejected' });
        }
        if (conversationRead) {
          const id = config.telegramOwnerIds?.length ? `telegram:${config.telegramOwnerIds[0]}` : 'console';
          const messages = (await store.getMessages(id)).filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
            .slice(-60).map(({ role, content }) => ({ role, content: content.slice(0, 4000) }));
          return send(res, 200, { messages });
        }
        if (req.method === 'POST' && url.pathname === '/api/login-code') return send(res, 200, { code: loginCodes.issue() });
        if (req.method === 'GET' && url.pathname === '/api/status') {
          const date = new Date().toISOString().slice(0, 10);
          const model = await modelStatus();
          const warnings = [];
          const googleStatus = await googleAuth.status();
          if (!model.reachable) warnings.push('Local model server is offline. Run scripts/start-local.ps1.');
          else if (!model.available) warnings.push('Configured model is not installed. Pull it with Ollama.');
          if (!config.smsEnabled) warnings.push('Real SMS is disabled. Provider credentials, a number, registration and a public HTTPS webhook are required.');
          if (config.shellEnabled) warnings.push('Shell tools execute as your Windows user with host access.');
          if (config.allowRemoteModel) warnings.push('Remote model endpoint explicitly allowed; provider costs and data handling apply.');
          return send(res, 200, {
            name: 'Abliteragent', model: { name: config.modelName, baseUrl: config.modelBaseUrl, toolMode: config.modelToolMode, ...model },
            sms: sms.status(), connectors: await tools.status(), usage: { ...await store.getUsage(date), limit: config.smsDailySegmentLimit },
            jobsTotal: await store.countSmsJobs?.(), workerErrors,
            reminders: scheduler ? scheduler.list({ status: 'all' }).slice(-20).map(({ id, dueAt, text, status, channel, error }) => ({ id, dueAt, text, status, channel, error })) : undefined,
            jobs: (await store.recentJobs(20)).map(({ id, status, createdAt, sentAt, error, segments }) => ({ id, status, createdAt, sentAt, error, segments })),
            telegram: telegram.status(), smsGate: smsGate.status(), telnyx: telnyx.status(), smsTunnel: smsTunnel.status(), imessage: imessage?.status(),
            orders: orders?.status?.(), models: models ? await models.status().catch(() => undefined) : undefined,
            features: features?.status?.(), approvalMode: features?.approvals?.mode?.(), proactiveMode: config.proactiveMode,
            autonomy: { shellEnabled: config.shellEnabled }, googleAuth: { ...googleStatus, lastError: googleStatus.error ?? null }, warnings,
          });
        }
        if (req.method === 'POST' && url.pathname === '/api/auth/google/begin') {
          if (stopping) return send(res, 503, { error: 'Agent is stopping.' });
          if (!(await googleAuth.status()).configured) return send(res, 503, { error: 'Set GOOGLE_CLIENT_ID for a Google Desktop OAuth client in the local configuration, then restart.' });
          try {
            const result = await googleAuth.begin();
            await store.audit({ type: 'google_authorization_started' });
            return send(res, 200, result);
          } catch { return send(res, 503, { error: 'Google connection could not start. Check the local OAuth configuration.' }); }
        }
        if (req.method === 'POST' && url.pathname === '/api/auth/google/disconnect') {
          if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return send(res, 415, { error: 'JSON required' });
          let body;
          try { body = JSON.parse(await readBody(req, 2000)); } catch { return send(res, 400, { error: 'Invalid JSON' }); }
          if (!body || typeof body !== 'object' || Array.isArray(body) || (body.revoke !== undefined && typeof body.revoke !== 'boolean')) return send(res, 400, { error: 'Provide {revoke:boolean}' });
          try {
            const result = await googleAuth.disconnect({ revoke: body.revoke === true });
            await store.audit({ type: 'google_disconnected', revoked: result.revoked === true }).catch(() => {});
            return send(res, 200, result);
          } catch { return send(res, 500, { error: 'Disconnect failed. Check the local configuration.' }); }
        }
        if (req.method === 'POST' && url.pathname === '/api/chat') {
          if (stopping || activeChats >= 2) return send(res, 429, { error: 'Agent is busy. Try again shortly.' });
          if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return send(res, 415, { error: 'JSON required' });
          let body;
          try { body = JSON.parse(await readBody(req, 20000)); } catch (error) { if (error.status === 413) res.once('finish', () => req.destroy()); return send(res, error.status ?? 400, { error: 'Invalid JSON or request size' }); }
          if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 8000 || (body.conversationId !== undefined && body.conversationId !== 'console')) return send(res, 400, { error: 'Provide text and conversationId console' });
          if (stopping || activeChats >= 2) return send(res, 429, { error: 'Agent is busy. Try again shortly.' });
          activeChats += 1;
          try { return send(res, 200, { reply: await agent.run({ conversationId: 'console', text: body.text }) }); }
          finally { activeChats -= 1; }
        }
        if (features && await features.handleApi(req, url, res, { send, readBody })) return;
        return send(res, 404, { error: 'Unknown API route' });
      }
      if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/favicon.ico') return send(res, 204, '', 'image/x-icon');
      if (req.method === 'GET' && staticFiles.has(url.pathname)) {
        const [name, contentType] = staticFiles.get(url.pathname);
        try { return send(res, 200, await readFile(new URL(`./public/${name}`, import.meta.url), 'utf8'), contentType); }
        catch { return send(res, 503, 'Dashboard is being built. API is available.', 'text/plain'); }
      }
      return send(res, 404, { error: 'Not found' });
    } catch {
      if (!res.headersSent) send(res, 500, { error: 'Request failed. Check local configuration and service status.' });
    }
  });
  const webhookServer = http.createServer({ connectionsCheckingInterval: 1000 }, async (req, res) => {
    try {
      // This listener deliberately has no admin, static, console, or health routes.
      if (req.method === 'POST' && req.url === '/webhooks/smsgate') {
        const raw = await readBodyRaw(req, 64000);
        const result = await smsGate.handleWebhook({ headers: req.headers, rawBody: raw });
        send(res, result.status, result.body ?? '', result.contentType ?? 'text/plain; charset=utf-8');
        if (result.status >= 200 && result.status < 300) setImmediate(() => smsGate.processPending().catch(() => {}));
        return;
      }
      if (req.method === 'POST' && req.url === '/webhooks/telnyx') {
        const raw = await readBodyRaw(req, 64000);
        const result = await telnyx.handleWebhook({ headers: req.headers, rawBody: raw });
        send(res, result.status, result.body ?? '', result.contentType ?? 'text/plain; charset=utf-8');
        if (result.status >= 200 && result.status < 300) setImmediate(() => telnyx.processPending().catch(() => {}));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/webhooks/twilio') return send(res, 404, { error: 'Not found' });
      if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] ?? '')) return send(res, 415, { error: 'Form required' });
      const form = new URLSearchParams(await readBody(req, 24000)); const params = {};
      for (const [key, value] of form) {
        if (Object.hasOwn(params, key) || ['__proto__', 'constructor', 'prototype'].includes(key)) return send(res, 400, { error: 'Duplicate or invalid form field' });
        params[key] = value;
      }
      const result = await sms.handleWebhook({ url: `${(config.publicBaseUrl ?? '').replace(/\/$/, '')}/webhooks/twilio`, signature: req.headers['x-twilio-signature'], params });
      send(res, result.status, result.body, result.contentType);
      if (result.status === 200) setImmediate(() => sms.processPending().catch(() => store.audit({ type: 'worker_error' }).catch(() => {})));
    } catch (error) { if (error.status === 413) res.once('finish', () => req.destroy()); if (!res.headersSent) send(res, error.status ?? 500, { error: 'Webhook could not be accepted' }); }
  });
  for (const server of [adminServer, webhookServer]) { server.requestTimeout = 10000; server.headersTimeout = 10000; server.keepAliveTimeout = 5000; }
  return {
    adminServer, webhookServer, store,
    async start() {
      try { const admin = await listen(adminServer, config.port, config.host ?? '127.0.0.1');
        const webhook = await listen(webhookServer, config.webhookPort ?? config.port + 1, config.host ?? '127.0.0.1');
        let chatReady = false;
        worker = setInterval(() => {
          if (stopping) return;
          sms.processPending().catch(() => { workerErrors += 1; });
          smsGate.processPending().catch(() => { workerErrors += 1; });
          telnyx.processPending().catch(() => { workerErrors += 1; });
          if (chatReady) scheduler?.tick({ deliver: deliverReminder }).catch(() => { workerErrors += 1; });
        }, 2000); worker.unref();
        features?.start?.();
        smsTunnel.start();
        imessage?.start();
        featureTimer = setInterval(() => { if (!stopping) features?.tick?.().catch(() => { workerErrors += 1; }); }, 60000); featureTimer.unref();
        await telegram.start().catch(() => {});
        chatReady = true; // reminders that came due while the app was off wait for this, so they are not lost
        // A damaged reminders file starts empty; say so rather than letting reminders quietly never arrive.
        if (scheduler?.loadError) telegram.sendToOwner?.('My saved reminders were damaged and I had to start with an empty list. Please set any important ones again.')?.catch?.(() => {});
        tools.warm?.().catch(() => {});
        return { admin, webhook };
      } catch (error) { await Promise.all([closeServer(adminServer), closeServer(webhookServer)]); await store.close(); throw error; }
    },
    async close() {
      stopping = true; smsTunnel.stop(); imessage?.stop(); clearInterval(worker); clearInterval(featureTimer); features?.stop?.();
      try {
        await telegram.stop();
        await Promise.all([smsGate.close?.(), telnyx.close?.(), sms.close?.(), closeServer(adminServer), closeServer(webhookServer)]);
      } finally { await store.close(); }
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const app = await createApplication(); const addresses = await app.start();
    console.log(`Abliteragent dashboard: http://127.0.0.1:${addresses.admin.port}`);
    console.log(`SMS webhook listener: http://127.0.0.1:${addresses.webhook.port}/webhooks/twilio (tunnel this port only)`);
    console.log('Admin token is stored in .env. No paid services are activated automatically.');
    let exiting = false;
    const stop = async () => { if (exiting) return; exiting = true; await app.close(); process.exitCode = 0; };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

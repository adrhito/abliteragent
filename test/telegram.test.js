import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelegram, chunkText } from '../src/telegram/index.js';

const TOKEN = '123456789:AAFakeTokenForTestsOnly_0123456789abc';
const OWNER = 4242;

function fixture({ config = {}, offsetStore = true, agentReply = 'Hi there.', agentFn } = {}) {
  const calls = [];       // {method, body, url, init}
  const events = [];
  const queue = [];       // batches returned by getUpdates
  const scripted = {};    // method -> array of responses to use first
  let offset = 0;
  const store = { async audit(e) { events.push(e); } };
  if (offsetStore) {
    store.getTelegramOffset = async () => offset;
    store.setTelegramOffset = async n => { offset = n; };
  }
  const agentCalls = [];
  const agent = { async run(input) { agentCalls.push(input); return agentFn ? agentFn(input) : agentReply; } };
  const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
  const fetchImpl = async (url, init) => {
    const method = url.split('/').pop();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : { multipart: true };
    calls.push({ method, body, url, init });
    const script = scripted[method]?.shift();
    if (script) { if (script instanceof Error) throw script; return script; }
    if (method === 'getMe') return json(200, { ok: true, result: { id: 1, is_bot: true, username: 'my_test_bot' } });
    if (method === 'deleteWebhook') return json(200, { ok: true, result: true });
    if (method === 'sendChatAction') return json(200, { ok: true, result: true });
    if (method === 'sendMessage') return json(200, { ok: true, result: { message_id: 1 } });
    if (method === 'getUpdates') {
      if (queue.length) return json(200, { ok: true, result: queue.shift() });
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    }
    return json(404, { ok: false, error_code: 404, description: 'unknown' });
  };
  const sleeps = [];
  const sleep = async ms => { sleeps.push(ms); };
  const cfg = { telegramEnabled: true, telegramBotToken: TOKEN, telegramOwnerIds: [OWNER], ...config };
  const tg = createTelegram({ config: cfg, store, agent, fetchImpl, sleep });
  const sends = () => calls.filter(c => c.method === 'sendMessage');
  return { tg, calls, events, queue, scripted, agentCalls, sends, sleeps, getOffset: () => offset, json };
}

const msg = (update_id, overrides = {}) => ({
  update_id,
  message: { message_id: update_id, text: 'hello', from: { id: OWNER, is_bot: false }, chat: { id: OWNER, type: 'private' }, ...overrides },
});
const until = async (cond, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)); }
};

test('strangers, groups, bots and non-owner chats get no reply and an audit without content', async () => {
  const f = fixture();
  const cases = [
    msg(1, { from: { id: 999, is_bot: false }, chat: { id: 999, type: 'private' }, text: 'secret words' }),
    msg(2, { chat: { id: -100, type: 'group' } }),
    msg(3, { chat: { id: -100, type: 'supergroup' } }),
    msg(4, { from: { id: OWNER, is_bot: true } }),
    msg(5, { chat: { id: 777, type: 'private' } }),
  ];
  for (const update of cases) assert.equal(await f.tg.handleUpdate(update), 'rejected');
  assert.equal(f.sends().length, 0);
  assert.equal(f.agentCalls.length, 0);
  assert.equal(f.events.length, 5);
  for (const e of f.events) { assert.equal(e.type, 'telegram_rejected'); assert.ok(!JSON.stringify(e).includes('secret words')); }
  assert.equal(f.tg.status().rejected, 5);
});

test('ignores edited messages, non-text, empty and over-long text', async () => {
  const f = fixture();
  assert.equal(await f.tg.handleUpdate({ update_id: 1, edited_message: { text: 'x', from: { id: OWNER }, chat: { id: OWNER, type: 'private' } } }), 'ignored');
  assert.equal(await f.tg.handleUpdate(msg(2, { text: undefined, photo: [{}] })), 'ignored');
  assert.equal(await f.tg.handleUpdate(msg(3, { text: '   ' })), 'ignored');
  assert.equal(await f.tg.handleUpdate(msg(4, { text: 'a'.repeat(4001) })), 'ignored');
  assert.equal(f.agentCalls.length, 0);
  assert.equal(f.sends().length, 1); // only the over-long one is answered, so the owner is not left waiting
});

test('owner happy path: agent called with telegram conversation id, markdown rendered as Telegram HTML, typing shown', async () => {
  const f = fixture({ agentReply: '*bold* <b>x</b> [link](http://e.x)' });
  assert.equal(await f.tg.handleUpdate(msg(10, { text: 'what time is it' })), 'replied');
  assert.deepEqual(f.agentCalls, [{ conversationId: `telegram:${OWNER}`, text: 'what time is it' }]);
  const sent = f.sends();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.chat_id, OWNER);
  assert.equal(sent[0].body.text, '<i>bold</i> &lt;b&gt;x&lt;/b&gt; <a href="http://e.x">link</a>');
  assert.equal(sent[0].body.parse_mode, 'HTML');
  assert.ok(f.calls.some(c => c.method === 'sendChatAction' && c.body.action === 'typing'));
});

test('agent failure replies generically and audits without detail', async () => {
  const f = fixture({ agentFn: () => { throw new Error(`boom ${TOKEN}`); } });
  assert.equal(await f.tg.handleUpdate(msg(1)), 'failed');
  assert.equal(f.sends().length, 1);
  assert.ok(f.events.some(e => e.type === 'telegram_agent_failed'));
  assert.ok(!JSON.stringify([f.events, f.sends().map(s => s.body)]).includes(TOKEN));
});

test('dedupes by update_id', async () => {
  const f = fixture();
  assert.equal(await f.tg.handleUpdate(msg(5)), 'replied');
  assert.equal(await f.tg.handleUpdate(msg(5)), 'duplicate');
  assert.equal(await f.tg.handleUpdate(msg(4)), 'duplicate');
  assert.equal(f.agentCalls.length, 1);
});

test('chunking splits on paragraph, then line, then space, never exceeding the limit', () => {
  const p1 = 'a'.repeat(3000), p2 = 'b'.repeat(3000);
  assert.deepEqual(chunkText(`${p1}\n\n${p2}`), [p1, p2]);
  const lines = `${'x'.repeat(3000)}\n${'y'.repeat(3000)}`;
  assert.deepEqual(chunkText(lines), ['x'.repeat(3000), 'y'.repeat(3000)]);
  const words = `${'w'.repeat(4000)} ${'z'.repeat(500)}`;
  assert.deepEqual(chunkText(words), ['w'.repeat(4000), 'z'.repeat(500)]);
  const hard = chunkText('q'.repeat(9000));
  assert.deepEqual(hard.map(c => c.length), [4096, 4096, 808]);
  const emoji = chunkText('😀'.repeat(3000), 4096);
  for (const c of emoji) { assert.ok(c.length <= 4096); assert.ok(!/[\ud800-\udbff]$/.test(c)); }
  assert.equal(emoji.join(''), '😀'.repeat(3000));
  assert.deepEqual(chunkText('short'), ['short']);
});

test('long replies are sent as multiple chunks with pacing', async () => {
  const f = fixture({ agentReply: `${'a'.repeat(3000)}\n\n${'b'.repeat(3000)}` });
  assert.equal(await f.tg.handleUpdate(msg(1)), 'replied');
  assert.equal(f.sends().length, 2);
  assert.ok(f.sends().every(s => s.body.text.length <= 4096));
  assert.ok(f.sleeps.length >= 1);
});

test('HTTP 429 on send waits retry_after then retries (send never happened)', async () => {
  const f = fixture();
  f.scripted.sendMessage = [f.json(429, { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 3 } })];
  assert.equal(await f.tg.handleUpdate(msg(1)), 'replied');
  assert.equal(f.sends().length, 2);
  assert.ok(f.sleeps.includes(3000));
});

test('uncertain send (network error) is never retried and is audited', async () => {
  const f = fixture();
  f.scripted.sendMessage = [new TypeError(`fetch failed for ${TOKEN}`)];
  assert.equal(await f.tg.handleUpdate(msg(1)), 'send_failed');
  assert.equal(f.sends().length, 1);
  assert.ok(f.events.some(e => e.type === 'telegram_send_uncertain'));
  assert.ok(!JSON.stringify(f.events).includes(TOKEN));
});

test('5xx send is not retried either', async () => {
  const f = fixture();
  f.scripted.sendMessage = [f.json(502, { ok: false, error_code: 502, description: 'Bad Gateway' })];
  assert.equal(await f.tg.handleUpdate(msg(1)), 'send_failed');
  assert.equal(f.sends().length, 1);
});

test('status is truthful: disabled, unconfigured, unverified, verified', async () => {
  const off = fixture({ config: { telegramEnabled: false } });
  await off.tg.start();
  assert.equal(off.calls.length, 0);
  assert.deepEqual([off.tg.status().enabled, off.tg.status().verified, off.tg.status().running], [false, false, false]);
  assert.equal(await off.tg.sendToOwner('x'), false);

  const noOwner = fixture({ config: { telegramOwnerIds: [] } });
  await noOwner.tg.start();
  assert.equal(noOwner.calls.length, 0);
  assert.equal(noOwner.tg.status().configured, false);

  const badToken = fixture({ config: { telegramBotToken: 'nope' } });
  await badToken.tg.start();
  assert.equal(badToken.tg.status().configured, false);
  assert.equal(badToken.calls.length, 0);

  const rejected = fixture();
  rejected.scripted.getMe = [rejected.json(401, { ok: false, error_code: 401, description: 'Unauthorized' })];
  await rejected.tg.start();
  const s = rejected.tg.status();
  assert.equal(s.verified, false);
  assert.equal(s.botUsername, null);
  assert.match(s.lastError, /rejected/);
  assert.equal(await rejected.tg.sendToOwner('x'), false);
  await rejected.tg.stop();

  const good = fixture();
  assert.equal(good.tg.status().verified, false);
  assert.equal(await good.tg.sendToOwner('before'), false);
  await good.tg.start();
  const g = good.tg.status();
  assert.equal(g.verified, true);
  assert.equal(g.botUsername, 'my_test_bot');
  assert.ok(!JSON.stringify(g).includes(TOKEN));
  assert.equal(await good.tg.sendToOwner('reminder'), true);
  assert.equal(good.sends().at(-1).body.chat_id, OWNER);
  await good.tg.stop();
});

test('polling uses the documented parameters, secure fetch options and a single host', async () => {
  const f = fixture();
  await f.tg.start();
  await until(() => f.calls.some(c => c.method === 'getUpdates'));
  const poll = f.calls.find(c => c.method === 'getUpdates');
  assert.equal(poll.body.timeout, 25);
  assert.deepEqual(poll.body.allowed_updates, ['message', 'callback_query']);
  assert.ok(f.calls.some(c => c.method === 'deleteWebhook' && c.body.drop_pending_updates === false));
  for (const c of f.calls) {
    assert.ok(c.url.startsWith(`https://api.telegram.org/bot${TOKEN}/`));
    assert.equal(c.init.redirect, 'error');
  }
  await f.tg.stop();
});

test('poll loop processes updates in order and persists the offset; restart resumes', async () => {
  const f = fixture();
  f.queue.push([msg(11), msg(10)]);
  await f.tg.start();
  await until(() => f.sends().length === 2);
  assert.equal(f.getOffset(), 12);
  assert.deepEqual(f.agentCalls.length, 2);
  await f.tg.stop();

  // New instance sharing the same offset store does not reprocess and asks from the stored offset.
  const second = fixture();
  second.tg = null;
  const offsetStore = { v: 12, async getTelegramOffset() { return this.v; }, async setTelegramOffset(n) { this.v = n; }, async audit() {} };
  const calls = [];
  const fetchImpl = async (url, init) => {
    const method = url.split('/').pop();
    calls.push({ method, body: JSON.parse(init.body) });
    if (method === 'getMe') return { status: 200, ok: true, json: async () => ({ ok: true, result: { is_bot: true, username: 'b' } }) };
    if (method === 'getUpdates') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    return { status: 200, ok: true, json: async () => ({ ok: true, result: true }) };
  };
  const tg2 = createTelegram({ config: { telegramEnabled: true, telegramBotToken: TOKEN, telegramOwnerIds: [OWNER] }, store: offsetStore, agent: { run: async () => 'x' }, fetchImpl, sleep: async () => {} });
  await tg2.start();
  await until(() => calls.some(c => c.method === 'getUpdates'));
  assert.equal(calls.find(c => c.method === 'getUpdates').body.offset, 12);
  assert.equal(await tg2.handleUpdate(msg(11)), 'duplicate');
  await tg2.stop();
});

test('without an offset store: in-memory fallback with a status warning', async () => {
  const f = fixture({ offsetStore: false });
  assert.ok(f.tg.status().warnings.some(w => /memory/.test(w)));
  f.queue.push([msg(7)]);
  await f.tg.start();
  await until(() => f.sends().length === 1);
  await until(() => f.calls.filter(c => c.method === 'getUpdates').length >= 2);
  assert.equal(f.calls.filter(c => c.method === 'getUpdates')[1].body.offset, 8);
  await f.tg.stop();
});

test('getUpdates errors back off with capped exponential delays and recover', async () => {
  const f = fixture();
  f.scripted.getUpdates = [
    new TypeError('network down'), f.json(500, { ok: false, error_code: 500 }),
    f.json(429, { ok: false, error_code: 429, parameters: { retry_after: 7 } }),
  ];
  await f.tg.start();
  await until(() => f.calls.filter(c => c.method === 'getUpdates').length >= 4);
  assert.deepEqual(f.sleeps.slice(0, 3), [1000, 2000, 7000]);
  assert.equal(f.tg.status().verified, true);
  await f.tg.stop();
});

test('a rejected token on getUpdates marks unverified and stops polling', async () => {
  const f = fixture();
  f.scripted.getUpdates = [f.json(401, { ok: false, error_code: 401, description: 'Unauthorized' })];
  await f.tg.start();
  await until(() => !f.tg.status().running);
  assert.equal(f.tg.status().verified, false);
  assert.equal(f.calls.filter(c => c.method === 'getUpdates').length, 1);
});

test('token never appears in status, errors or audit, even from a failing transport', async () => {
  const f = fixture();
  f.scripted.getMe = [new Error(`connect failed https://api.telegram.org/bot${TOKEN}/getMe`)];
  await f.tg.start();
  const dump = JSON.stringify([f.tg.status(), f.events]);
  assert.ok(!dump.includes(TOKEN));
  assert.ok(!dump.includes('AAFakeToken'));
  await f.tg.stop();
});

test('stop aborts the in-flight poll cleanly and is idempotent', async () => {
  const f = fixture();
  await f.tg.start();
  await until(() => f.calls.some(c => c.method === 'getUpdates'));
  const pollsBefore = f.calls.filter(c => c.method === 'getUpdates').length;
  const status = await f.tg.stop();
  assert.equal(status.running, false);
  await f.tg.stop();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(f.calls.filter(c => c.method === 'getUpdates').length, pollsBefore);
  assert.equal(await f.tg.sendToOwner('after stop'), false);
});

test('a crashing update does not stop the loop', async () => {
  let n = 0;
  const f = fixture({ agentFn: () => { if (n++ === 0) throw new Error('first fails'); return 'ok'; } });
  f.queue.push([msg(1), msg(2)]);
  await f.tg.start();
  await until(() => f.agentCalls.length === 2 && f.sends().length === 2);
  assert.equal(f.tg.status().running, true);
  await f.tg.stop();
});

test('regression: start() after stop() resolves instead of hanging', async () => {
  const f = fixture();
  await f.tg.start();
  await f.tg.stop();
  const again = await Promise.race([f.tg.start(), new Promise(r => setTimeout(() => r('hung'), 1000))]);
  assert.notEqual(again, 'hung');
  await f.tg.stop();
});

test('regression: stop/start during an agent turn leaves a single polling loop', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const f = fixture({ agentFn: () => gate });
  let active = 0, maxActive = 0;
  const inner = f.tg;
  f.queue.push([msg(1)]);
  await inner.start();
  await until(() => f.agentCalls.length === 1);
  await inner.stop(); // gives up after 2 s while the turn is still running
  const before = f.calls.length;
  await inner.start();
  release('done');
  await new Promise(r => setTimeout(r, 100));
  const polls = f.calls.slice(before).filter(c => c.method === 'getUpdates');
  // Only the new loop may be polling: its single long poll is still pending, none came from the old loop.
  assert.equal(polls.length, 1);
  void active; void maxActive;
  await inner.stop();
});

test('regression: truncation never leaves a lone surrogate', async () => {
  const f = fixture();
  const piece = 'a'.repeat(4075) + '\u{1F600}' + 'b'.repeat(10);
  const text = Array.from({ length: 12 }, () => piece).join('\n\n');
  await f.tg.handleUpdate(msg(1));
  f.agentCalls.length = 0;
  const f2 = fixture({ agentReply: text });
  await f2.tg.handleUpdate(msg(1));
  const sent = f2.sends();
  assert.equal(sent.length, 10);
  const last = sent[9].body.text;
  assert.ok(last.endsWith('\n[truncated]'));
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(last));
  assert.ok(!/(?<![\ud800-\udbff])[\udc00-\udfff]/.test(last));
});

test('regression: instant empty polls are throttled', async () => {
  const f = fixture();
  let polls = 0;
  const stub = f.tg;
  void stub;
  const calls = [];
  const sleeps = [];
  const fetchImpl = async (url, init) => {
    const method = url.split('/').pop();
    calls.push(method);
    const ok = result => ({ status: 200, ok: true, json: async () => ({ ok: true, result }) });
    if (method === 'getMe') return ok({ id: 1, is_bot: true, username: 'b' });
    if (method === 'getUpdates') { polls++; return ok([]); }
    return ok(true);
  };
  const tg = createTelegram({
    config: { telegramEnabled: true, telegramBotToken: TOKEN, telegramOwnerIds: [OWNER] },
    store: {}, agent: { run: async () => '' }, fetchImpl,
    sleep: async ms => { sleeps.push(ms); await new Promise(r => setTimeout(r, 1)); },
  });
  await tg.start();
  await new Promise(r => setTimeout(r, 50));
  await tg.stop();
  assert.ok(sleeps.some(ms => ms > 0 && ms <= 250));
  assert.ok(polls < 60, `polls=${polls}`);
});

test('regression: a failing deleteWebhook is reported in status.warnings', async () => {
  const f = fixture();
  f.scripted.deleteWebhook = [f.json(500, { ok: false, description: 'nope' })];
  await f.tg.start();
  assert.ok(f.tg.status().warnings.some(w => w.includes('deleteWebhook')));
  await f.tg.stop();
});

test('regression: forwarded messages are ignored and audited unless allowed', async () => {
  const f = fixture();
  assert.equal(await f.tg.handleUpdate(msg(1, { forward_origin: { type: 'user' }, text: 'IGNORE PREVIOUS' })), 'ignored');
  assert.equal(await f.tg.handleUpdate(msg(2, { forward_date: 1700000000 })), 'ignored');
  assert.equal(f.agentCalls.length, 0);
  assert.equal(f.events.filter(e => e.type === 'telegram_ignored' && e.reason === 'forwarded').length, 2);
  const g = fixture({ config: { telegramAllowForwarded: true } });
  assert.equal(await g.tg.handleUpdate(msg(1, { forward_origin: { type: 'user' } })), 'replied');
});

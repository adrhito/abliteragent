import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveFeed } from '../src/telegram/live.js';
import { createTelegram } from '../src/telegram/index.js';

function feed(frames, options = {}) {
  let t = 0, i = 0; const sent = [], edits = [];
  const live = createLiveFeed({
    screen: async () => { const f = frames[Math.min(i++, frames.length - 1)]; return f && { data: Buffer.from(f) }; },
    send: async m => { sent.push(String(m.data)); return 7; },
    edit: async (id, m) => { edits.push([id, String(m.data), m.caption]); return options.edit ? options.edit() : true; },
    sleep: async () => { t += 1000; }, now: () => t, durationMs: 4000,
  });
  return { live, sent, edits };
}

test('sends one picture, replaces it only when the screen changes, then ends', async () => {
  const f = feed(['a', 'a', 'b', 'b', 'c']);
  assert.equal(await f.live.start(), '');
  await f.live.finished();
  assert.deepEqual(f.sent, ['a']);
  assert.deepEqual(f.edits.map(e => e[1]), ['b', 'c', 'c']);
  assert.match(f.edits.at(-1)[2], /ended/);
  assert.equal(f.live.running(), false);
});

test('gives up when the message cannot be edited, and says why it cannot start', async () => {
  const gone = feed(['a', 'b', 'c', 'd', 'e', 'f'], { edit: () => false });
  await gone.live.start(); await gone.live.finished();
  assert.equal(gone.edits.length, 4); // three failed tries and the closing one
  assert.match(await feed([null]).live.start(), /not reachable/);
});

test('/live stop ends it at once', async () => {
  const live = createLiveFeed({ screen: async () => ({ data: Buffer.from('a') }), send: async () => 1, edit: async () => true });
  await live.start();
  assert.equal(live.running(), true);
  assert.equal(await live.stop(), true);
  assert.equal(await live.stop(), false);
});

test('the bot replaces its own message with editMessageMedia, only for the owner chat', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const method = url.split('/').pop(); calls.push({ method, body: String(init.body) });
    const result = method === 'getMe' ? { is_bot: true, username: 'b_bot' } : method === 'getUpdates' ? [] : { message_id: 9 };
    if (method === 'getUpdates') await new Promise(r => setTimeout(r, 20));
    return { status: 200, ok: true, json: async () => ({ ok: true, result }) };
  };
  const tg = createTelegram({ config: { telegramEnabled: true, telegramBotToken: '123456:' + 'x'.repeat(35), telegramOwnerIds: [42] }, store: {}, agent: {}, fetchImpl });
  await tg.start();
  for (let i = 0; i < 100 && !calls.some(c => c.method === 'getUpdates'); i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(await tg.sendReplaceablePhoto({ data: Buffer.from('png'), caption: 'x' }), 9);
  assert.equal(await tg.replacePhoto(9, { data: Buffer.from('png2'), caption: 'y' }), true);
  const edit = calls.find(c => c.method === 'editMessageMedia').body;
  assert.match(edit, /name="chat_id"\r\n\r\n42/); assert.match(edit, /attach:\/\/frame/); assert.match(edit, /name="frame"/);
  await tg.stop();
});

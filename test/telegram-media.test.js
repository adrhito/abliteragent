import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelegram, buildMultipart, sanitizeFilename } from '../src/telegram/index.js';
import { createTelegramTools } from '../src/telegram/tools.js';

const TOKEN = '123456789:AAFakeTokenForTestsOnly_0123456789abc';
const OWNER = 4242;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);

async function fixture({ agentReply = 'ok', config = {} } = {}) {
  const calls = [], events = [], scripted = {}, files = {};
  const agentCalls = [];
  const store = { async audit(e) { events.push(e); } };
  const agent = { async run(input) { agentCalls.push(input); return agentReply; } };
  const json = (status, body) => ({ status, ok: status < 300, json: async () => body });
  const fetchImpl = async (url, init) => {
    const method = url.split('/').pop();
    const isFile = url.includes('/file/bot');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ method, body, url, init, isFile, raw: init.body });
    const script = scripted[method]?.shift();
    if (script) { if (script instanceof Error) throw script; return script; }
    if (isFile) {
      const f = files[url.split(`/file/bot${TOKEN}/`)[1]];
      if (!f) return json(404, {});
      return { status: 200, ok: true, headers: { get: () => String(f.length) }, arrayBuffer: async () => f.buffer.slice(f.byteOffset, f.byteOffset + f.length) };
    }
    if (method === 'getMe') return json(200, { ok: true, result: { is_bot: true, username: 'my_test_bot' } });
    if (method === 'getUpdates') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('x'), { name: 'AbortError' }))));
    if (method === 'getFile') return json(200, { ok: true, result: { file_path: `docs/${body.file_id}.bin`, file_size: files[`docs/${body.file_id}.bin`]?.length ?? 1 } });
    return json(200, { ok: true, result: { message_id: 77 } });
  };
  const tg = createTelegram({ config: { telegramEnabled: true, telegramBotToken: TOKEN, telegramOwnerIds: [OWNER], ...config }, store, agent, fetchImpl, sleep: async () => {} });
  await tg.start();
  const of = name => calls.filter(c => c.method === name);
  return { tg, calls, events, scripted, files, agentCalls, of };
}
const msg = (id, extra = {}) => ({ update_id: id, message: { message_id: id, from: { id: OWNER, is_bot: false, username: 'me' }, chat: { id: OWNER, type: 'private' }, ...extra } });
const cb = (id, data, { from = OWNER, messageId = 77, chat = from } = {}) => ({ update_id: id, callback_query: { id: `q${id}`, from: { id: from, is_bot: false }, data, message: { message_id: messageId, chat: { id: chat, type: 'private' } } } });
const noToken = f => assert.ok(!JSON.stringify([f.events, f.tg.status()]).includes(TOKEN));

test('multipart: fields, sanitised filename, boundary absent from payload', () => {
  const { body, contentType } = buildMultipart({ fields: { chat_id: '1', caption: 'hi' }, file: { field: 'photo', filename: '../../evil"name\r\n.png', data: PNG } });
  const boundary = contentType.split('boundary=')[1];
  const text = body.toString('latin1');
  assert.ok(text.includes(`--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n1\r\n`));
  assert.ok(text.includes('name="photo"; filename="evil_name__.png"'));
  assert.ok(text.includes('Content-Type: image/png'));
  assert.ok(text.endsWith(`\r\n--${boundary}--\r\n`));
  assert.ok(body.includes(PNG));
  assert.equal(sanitizeFilename('C:\\x\\..\\a b.txt'), 'a b.txt');
  assert.equal(sanitizeFilename('', 'fallback'), 'fallback');
});

test('outbound photo and document go out as multipart with caption rules and caps', async () => {
  const f = await fixture();
  assert.equal(await f.tg.sendPhotoToOwner({ data: PNG, filename: 'shot.png', caption: '**hi**' }), true);
  const photo = f.of('sendPhoto')[0];
  assert.match(photo.init.headers['content-type'], /^multipart\/form-data; boundary=/);
  const body = photo.raw.toString('latin1');
  assert.ok(body.includes('name="chat_id"\r\n\r\n4242'));
  assert.ok(body.includes('name="caption"\r\n\r\n<b>hi</b>'));
  assert.ok(body.includes('name="parse_mode"\r\n\r\nHTML'));
  assert.ok(photo.url.endsWith('/sendPhoto'));

  // caption over 1024: no caption on the media, a follow-up text instead
  const long = 'c'.repeat(1500);
  assert.equal(await f.tg.sendDocumentToOwner({ data: Buffer.from('abc'), filename: 'a.txt', caption: long }), true);
  const doc = f.of('sendDocument')[0];
  assert.ok(!doc.raw.toString('latin1').includes('name="caption"'));
  assert.equal(f.of('sendMessage').at(-1).body.text, long);

  // caps and empties
  assert.equal(await f.tg.sendPhotoToOwner({ data: Buffer.alloc(10 * 1024 * 1024 + 1) }), false);
  assert.equal(await f.tg.sendDocumentToOwner({ data: Buffer.alloc(50 * 1024 * 1024 + 1) }), false);
  assert.equal(await f.tg.sendDocumentToOwner({ data: Buffer.alloc(0) }), false);
  assert.equal(f.of('sendPhoto').length, 1);
  assert.equal(f.of('sendDocument').length, 1);
  await f.tg.stop();
});

test('upload failures: uncertain is not retried; photo dimension error falls back to a document', async () => {
  const f = await fixture();
  f.scripted.sendDocument = [new TypeError(`down ${TOKEN}`)];
  assert.equal(await f.tg.sendDocumentToOwner({ data: Buffer.from('x'), filename: 'a.txt' }), false);
  assert.equal(f.of('sendDocument').length, 1);
  f.scripted.sendPhoto = [{ status: 400, ok: false, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' }) }];
  assert.equal(await f.tg.sendPhotoToOwner({ data: PNG, filename: 's.png' }), true);
  assert.equal(f.of('sendDocument').length, 2);
  noToken(f);
  await f.tg.stop();
});

test('HTML parse rejection retries once as plain text with no symbols', async () => {
  const f = await fixture({ agentReply: '**bold** [x](https://a.b)' });
  f.scripted.sendMessage = [{ status: 400, ok: false, json: async () => ({ ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unsupported start tag" }) }];
  assert.equal(await f.tg.handleUpdate(msg(1, { text: 'hi' })), 'replied');
  const sends = f.of('sendMessage');
  assert.equal(sends.length, 2);
  assert.equal(sends[0].body.parse_mode, 'HTML');
  assert.equal(sends[1].body.parse_mode, undefined);
  assert.equal(sends[1].body.text, 'bold x (https://a.b)');
  await f.tg.stop();
});

test('sendToOwner with buttons attaches an inline keyboard to the last chunk only', async () => {
  const f = await fixture();
  assert.equal(await f.tg.sendToOwner('Pick one', { buttons: [{ id: 'a', label: 'Alpha' }, { id: 'b'.repeat(80), label: 'too long' }, { id: 'c', label: 'Gamma' }] }), true);
  const m = f.of('sendMessage')[0].body;
  assert.deepEqual(m.reply_markup.inline_keyboard, [[{ text: 'Alpha', callback_data: 'bt:a' }, { text: 'Gamma', callback_data: 'bt:c' }]]);
  await f.tg.stop();
});

test('approvals: buttons, owner-only callbacks, decision handler, edit, stale and duplicate presses', async () => {
  const f = await fixture();
  const decisions = [];
  f.tg.setApprovalHandler(async (id, decision, from) => { decisions.push([id, decision, from]); });
  assert.equal(await f.tg.askOwnerApproval({ id: 'x'.repeat(70), text: 'no' }), false); // callback_data would exceed 64 bytes
  assert.equal(await f.tg.askOwnerApproval({ id: 'abc123', text: 'Send mail to Bob? <b>' }), true);
  const ask = f.of('sendMessage').at(-1).body;
  assert.equal(ask.parse_mode, undefined); // approval text is plain
  assert.equal(ask.text, 'Send mail to Bob? <b>');
  const buttons = ask.reply_markup.inline_keyboard[0];
  assert.deepEqual(buttons.map(b => b.callback_data), ['ap:abc123:y', 'ap:abc123:n']);
  assert.ok(buttons.every(b => Buffer.byteLength(b.callback_data) <= 64));

  // a stranger pressing the button is rejected and never reaches the handler
  assert.equal(await f.tg.handleUpdate(cb(1, 'ap:abc123:y', { from: 999 })), 'rejected');
  assert.equal(decisions.length, 0);
  // wrong message id is stale
  assert.equal(await f.tg.handleUpdate(cb(2, 'ap:abc123:y', { messageId: 5 })), 'stale');
  assert.equal(decisions.length, 0);

  assert.equal(await f.tg.handleUpdate(cb(3, 'ap:abc123:n')), 'denied');
  assert.deepEqual(decisions.map(d => d.slice(0, 2)), [['abc123', 'denied']]);
  assert.equal(decisions[0][2].id, OWNER);
  assert.equal(f.of('answerCallbackQuery').at(-1).body.callback_query_id, 'q3');
  const edit = f.of('editMessageText')[0].body;
  assert.equal(edit.message_id, 77);
  assert.match(edit.text, /Denied/);
  assert.deepEqual(edit.reply_markup, { inline_keyboard: [] });

  // duplicate press and unknown ids are stale
  assert.equal(await f.tg.handleUpdate(cb(4, 'ap:abc123:y')), 'stale');
  assert.equal(await f.tg.handleUpdate(cb(5, 'ap:nope:y')), 'stale');
  assert.equal(decisions.length, 1);
  await f.tg.stop();
});

test('inbound photo: largest size downloaded, handler text becomes the agent message, token never leaks', async () => {
  const f = await fixture({ agentReply: 'seen' });
  f.files['docs/big.bin'] = Buffer.from('BIGPHOTO');
  f.files['docs/small.bin'] = Buffer.from('s');
  const received = [];
  f.tg.setMediaHandler(async m => { received.push(m); return `[photo] ${m.data.toString()}`; });
  const photo = [{ file_id: 'small', file_size: 100, width: 10, height: 10 }, { file_id: 'big', file_size: 9000, width: 800, height: 600 }];
  assert.equal(await f.tg.handleUpdate(msg(1, { photo, caption: 'look' })), 'replied');
  assert.equal(received[0].kind, 'photo');
  assert.equal(received[0].caption, 'look');
  assert.equal(received[0].data.toString(), 'BIGPHOTO');
  assert.deepEqual(f.agentCalls, [{ conversationId: `telegram:${OWNER}`, text: '[photo] BIGPHOTO' }]);
  assert.ok(f.calls.some(c => c.isFile && c.init.redirect === 'error'));
  noToken(f);
  await f.tg.stop();
});

test('inbound document/voice: handler null falls back to the caption; no caption gets a polite note', async () => {
  const f = await fixture();
  f.files['docs/d1.bin'] = Buffer.from('%PDF-1.4');
  f.files['docs/v1.bin'] = Buffer.from('OggS....');
  f.tg.setMediaHandler(async () => null);
  assert.equal(await f.tg.handleUpdate(msg(1, { document: { file_id: 'd1', file_name: 'a.pdf', mime_type: 'application/pdf' }, caption: 'summarise this' })), 'replied');
  assert.equal(f.agentCalls[0].text, 'summarise this');
  assert.equal(await f.tg.handleUpdate(msg(2, { voice: { file_id: 'v1' } })), 'ignored');
  assert.equal(f.agentCalls.length, 1);
  assert.match(f.of('sendMessage').at(-1).body.text, /nothing to act on/);
  await f.tg.stop();
});

test('inbound media: no handler is a polite refusal; strangers are rejected; 20 MB cap holds', async () => {
  const f = await fixture();
  assert.equal(await f.tg.handleUpdate(msg(1, { photo: [{ file_id: 'p', file_size: 5 }] })), 'ignored');
  assert.match(f.of('sendMessage').at(-1).body.text, /not supported yet/);
  assert.equal(f.of('getFile').length, 0);

  const handled = [];
  f.tg.setMediaHandler(async m => { handled.push(m); return 'x'; });
  assert.equal(await f.tg.handleUpdate({ update_id: 2, message: { message_id: 2, from: { id: 999, is_bot: false }, chat: { id: 999, type: 'private' }, document: { file_id: 'z' } } }), 'rejected');
  assert.equal(await f.tg.handleUpdate(msg(3, { document: { file_id: 'huge', file_size: 20 * 1024 * 1024 + 1 } })), 'ignored');
  assert.equal(f.of('getFile').length, 0);
  assert.match(f.of('sendMessage').at(-1).body.text, /too large/);
  f.files['docs/lie.bin'] = Buffer.alloc(20 * 1024 * 1024 + 1);
  assert.equal(await f.tg.handleUpdate(msg(4, { document: { file_id: 'lie', file_size: 10 } })), 'ignored');
  assert.equal(handled.length, 0);
  assert.equal(f.agentCalls.length, 0);
  noToken(f);
  await f.tg.stop();
});

test('commands: built-ins, registered handlers, owner-only, argument validation', async () => {
  const f = await fixture();
  const seen = [];
  f.tg.registerCommand('status', async (args, ctx) => { seen.push(['status', ctx.chatId]); return '**all good**'; });
  f.tg.registerCommand('mode', async value => { seen.push(['mode', value]); return `mode is ${value}`; });
  f.tg.registerCommand('forget', async key => { seen.push(['forget', key]); return `forgot ${key}`; });
  f.tg.registerCommand('screen', async (args, ctx) => { await ctx.sendPhoto({ data: PNG, filename: 's.png' }); return null; });
  f.tg.registerCommand('ping', async () => 'pong');
  const say = async (id, text) => { await f.tg.handleUpdate(msg(id, { text })); return f.of('sendMessage').at(-1)?.body.text; };
  assert.equal(await say(1, '/status'), '<b>all good</b>');
  assert.equal(await say(2, '/mode all'), 'mode is all');
  assert.equal(await say(3, '/mode banana'), 'Usage: /mode <minimal|none|sensitive|all>');
  assert.equal(await say(4, '/forget favourite colour'), 'forgot favourite colour');
  assert.equal(await say(5, '/forget'), 'forgot');
  assert.equal(await say(6, '/ping@my_test_bot'), 'pong');
  await f.tg.handleUpdate(msg(7, { text: '/screen' }));
  assert.equal(f.of('sendPhoto').length, 1);
  assert.match(await say(8, '/help'), /\/pause/);
  assert.match(await say(9, '/nope'), /Unknown command/);
  await f.tg.handleUpdate(msg(10, { text: '/ping@other_bot' }));
  assert.equal(f.agentCalls.length, 0);
  assert.deepEqual(seen.map(s => s[0]), ['status', 'mode', 'forget', 'forget']);

  const before = f.of('sendMessage').length;
  assert.equal(await f.tg.handleUpdate({ update_id: 11, message: { message_id: 1, text: '/pause', from: { id: 999, is_bot: false }, chat: { id: 999, type: 'private' } } }), 'rejected');
  assert.equal(f.of('sendMessage').length, before);
  assert.equal(f.tg.isPaused(), false);
  await f.tg.stop();
});

test('built-in /mode and /forget without a backend say so; /status works unregistered', async () => {
  const f = await fixture();
  const say = async (id, text) => { await f.tg.handleUpdate(msg(id, { text })); return f.of('sendMessage').at(-1).body.text; };
  assert.match(await say(1, '/mode none'), /not connected/);
  assert.match(await say(2, '/forget k'), /not connected/);
  assert.match(await say(3, '/status'), /my_test_bot/);
  await f.tg.stop();
});

test('pause stops agent replies (text and media) but commands still work; resume restores', async () => {
  const f = await fixture();
  f.files['docs/p.bin'] = Buffer.from('x');
  f.tg.setMediaHandler(async () => 'media text');
  await f.tg.handleUpdate(msg(1, { text: '/pause' }));
  assert.equal(f.tg.isPaused(), true);
  assert.equal(await f.tg.handleUpdate(msg(2, { text: 'hello' })), 'paused');
  assert.equal(await f.tg.handleUpdate(msg(3, { text: 'again' })), 'paused');
  assert.equal(await f.tg.handleUpdate(msg(4, { photo: [{ file_id: 'p' }] })), 'paused');
  assert.equal(f.agentCalls.length, 0);
  assert.equal(f.of('sendMessage').filter(c => /Paused:/.test(c.body.text)).length, 0); // /pause already confirmed; no flood
  await f.tg.handleUpdate(msg(5, { text: '/status' }));
  assert.equal(f.of('sendMessage').at(-1).body.text.includes('paused'), true);
  await f.tg.handleUpdate(msg(6, { text: '/resume' }));
  assert.equal(await f.tg.handleUpdate(msg(7, { text: 'hello' })), 'replied');
  assert.equal(f.agentCalls.length, 1);
  await f.tg.stop();
});

test('tools: send_screenshot and send_file report delivery honestly', async () => {
  const sent = [];
  const telegram = {
    sendPhotoToOwner: async a => { sent.push(['photo', a]); return true; },
    sendDocumentToOwner: async a => { sent.push(['doc', a]); return sent.length < 99; },
  };
  const rawCalls = [];
  const remote = {
    status: () => ({ configured: true, connected: true }),
    raw: async (route, body) => {
      rawCalls.push([route, body]);
      if (route === '/v1/desktop/screenshot') return { path: '/screens/a.png', width: 1, height: 1, bytes: 72 };
      if (body.path === '/big') throw new Error('File exceeds 6 MiB');
      return { base64: PNG.toString('base64'), bytes: PNG.length };
    },
  };
  const c = createTelegramTools({ telegram, remote }).connector();
  assert.deepEqual(c.definitions().map(d => d.function.name), ['send_screenshot', 'send_file']);
  assert.equal(c.status().kind, 'local');

  const shot = await c.execute('send_screenshot', { caption: 'now' });
  assert.equal(shot.delivered, true);
  assert.deepEqual(rawCalls.map(r => r[0]), ['/v1/desktop/screenshot', '/v1/fs/read_base64']);
  assert.ok(sent[0][1].data.equals(PNG));
  assert.equal(sent[0][1].caption, 'now');

  const file = await c.execute('send_file', { path: '/work/report.pdf', caption: 'here' });
  assert.equal(file.delivered, true);
  assert.equal(sent[1][1].filename, 'report.pdf');

  const big = await c.execute('send_file', { path: '/big' });
  assert.equal(big.delivered, false);
  assert.match(big.error, /6 MiB/);
  assert.equal((await c.execute('send_file', {})).delivered, false);
  assert.equal((await c.execute('send_file', { path: 'x', extra: 1 })).delivered, false);
  await assert.rejects(c.execute('nope', {}));

  const refused = createTelegramTools({ telegram: { sendPhotoToOwner: async () => false }, remote }).connector();
  const r = await refused.execute('send_screenshot', {});
  assert.equal(r.delivered, false);
  assert.match(r.error, /not delivered/);
  const noWorker = createTelegramTools({ telegram, remote: { status: () => ({ configured: false }), raw: async () => ({}) } }).connector();
  assert.match((await noWorker.execute('send_screenshot', {})).error, /not configured/);
});

test('interceptor sees owner text before the agent; handled replies, deletes the inbound message, never throws', async () => {
  const f = await fixture();
  const seen = [];
  f.tg.setInterceptor(async ({ text, chatId, messageId }) => {
    seen.push([text, chatId, messageId]);
    if (text.startsWith('pw ')) return { handled: true, reply: 'Saved **securely**.', deleteInbound: true };
    if (text === 'boom') throw new Error('x');
    return null;
  });
  assert.equal(await f.tg.handleUpdate(msg(1, { text: 'pw hunter2' })), 'intercepted');
  assert.equal(f.agentCalls.length, 0);
  assert.equal(f.of('sendMessage').at(-1).body.text, 'Saved <b>securely</b>.');
  assert.deepEqual(f.of('deleteMessage')[0].body, { chat_id: OWNER, message_id: 1 });
  f.scripted.deleteMessage = [new TypeError('net')];
  assert.equal(await f.tg.handleUpdate(msg(2, { text: 'pw again' })), 'intercepted');
  assert.equal(await f.tg.handleUpdate(msg(3, { text: 'boom' })), 'replied');
  assert.equal(await f.tg.handleUpdate(msg(4, { text: 'normal' })), 'replied');
  assert.equal(f.agentCalls.length, 2);
  assert.equal(await f.tg.handleUpdate({ update_id: 5, message: { message_id: 5, text: 'pw x', from: { id: 999, is_bot: false }, chat: { id: 999, type: 'private' } } }), 'rejected');
  assert.equal(seen.length, 4);
  await f.tg.stop();
});

test('interceptor failing while a flow is active fails closed; inactive falls through', async () => {
  const f = await fixture();
  let active = true;
  f.tg.setInterceptor(async () => { throw new Error('x'); }, () => active);
  assert.equal(await f.tg.handleUpdate(msg(1, { text: 'p@ss' })), 'intercepted');
  assert.equal(f.agentCalls.length, 0);
  assert.equal(f.of('deleteMessage').length, 1);
  assert.match(f.of('sendMessage').at(-1).body.text, /Something went wrong, send \/cancel and try again/);
  assert.ok(f.calls.findIndex(c => c.method === 'deleteMessage') < f.calls.findIndex(c => c.method === 'sendMessage'));
  active = false;
  assert.equal(await f.tg.handleUpdate(msg(2, { text: 'hello' })), 'replied');
  assert.equal(f.agentCalls.length, 1);
  await f.tg.stop();
});

test('failed deletion adds a visible warning; deletion happens before the reply', async () => {
  const f = await fixture();
  f.tg.setInterceptor(async () => ({ handled: true, reply: 'Saved.', deleteInbound: true }));
  f.scripted.deleteMessage = [{ status: 400, ok: false, json: async () => ({ ok: false, error_code: 400, description: 'cannot delete' }) }];
  await f.tg.handleUpdate(msg(1, { text: 'secret' }));
  assert.match(f.of('sendMessage').at(-1).body.text, /I could not delete your message, please delete it yourself/);
  await f.tg.handleUpdate(msg(2, { text: 'secret2' }));
  assert.ok(!/could not delete/.test(f.of('sendMessage').at(-1).body.text));
  assert.ok(f.calls.findIndex(c => c.method === 'deleteMessage') < f.calls.findIndex(c => c.method === 'sendMessage'));
  await f.tg.stop();
});

test('secret flow: edited, forwarded, group, non-owner and media messages never reach the agent', async () => {
  const f = await fixture({ config: { telegramAllowForwarded: true } });
  const seen = [];
  f.tg.setInterceptor(async x => { seen.push(x); return x.forwarded || x.nonText ? { handled: true, reply: 'text only', deleteInbound: true } : null; }, () => true);
  assert.equal(await f.tg.handleUpdate({ update_id: 1, edited_message: { message_id: 1, text: 'pw', from: { id: OWNER }, chat: { id: OWNER, type: 'private' } } }), 'ignored');
  assert.equal(await f.tg.handleUpdate(msg(2, { text: 'pw', forward_origin: { type: 'user' } })), 'intercepted');
  assert.equal(await f.tg.handleUpdate(msg(3, { voice: { file_id: 'v' } })), 'intercepted');
  assert.equal(await f.tg.handleUpdate({ update_id: 4, message: { message_id: 4, text: 'pw', from: { id: OWNER, is_bot: false }, chat: { id: -100, type: 'supergroup' } } }), 'rejected');
  assert.equal(await f.tg.handleUpdate({ update_id: 5, message: { message_id: 5, text: 'pw', from: { id: 999, is_bot: false }, chat: { id: 999, type: 'private' } } }), 'rejected');
  assert.equal(f.agentCalls.length, 0);
  assert.equal(seen.length, 2);
  assert.ok(!JSON.stringify(f.events).includes('"pw"'));
  await f.tg.stop();
});

test('approval button: expired/resolved requests never say Approved', async () => {
  const f = await fixture();
  f.tg.setApprovalHandler(async () => ({ ok: false, reason: 'already resolved' }));
  await f.tg.askOwnerApproval({ id: 'r1', text: 'Send mail?' });
  assert.equal(await f.tg.handleUpdate(cb(1, 'ap:r1:y')), 'stale');
  assert.equal(f.of('answerCallbackQuery').at(-1).body.text, 'That was already decided elsewhere');
  const edit = f.of('editMessageText').at(-1).body.text;
  assert.match(edit, /already decided/); assert.ok(!/Approved/.test(edit));
  f.tg.setApprovalHandler(async () => ({ ok: true }));
  await f.tg.askOwnerApproval({ id: 'r2', text: 'Send mail?' });
  assert.equal(await f.tg.handleUpdate(cb(2, 'ap:r2:y')), 'approved');
  assert.equal(f.of('answerCallbackQuery').at(-1).body.text, 'Approved');
  await f.tg.stop();
});

// Telegram Bot API channel using long polling (getUpdates): no public webhook or tunnel needed.
// Only private chats from configured owner user ids are served; everyone else is silently ignored.
import { randomBytes } from 'node:crypto';
import { markdownToTelegramHtml, splitForTelegram, htmlToPlain } from './format.js';

const API = 'https://api.telegram.org';
const TOKEN_SHAPE = /^\d+:[A-Za-z0-9_-]{20,}$/;
const TOKEN_ANYWHERE = /\d{5,}:[A-Za-z0-9_-]{20,}/g;
const MAX_INBOUND = 4000;
const TELEGRAM_LIMIT = 4096;
const MAX_CHUNKS = 10;
const POLL_TIMEOUT_S = 25;
const BACKOFF_START_MS = 1000;
const BACKOFF_CAP_MS = 60000;
const MAX_RETRY_AFTER_S = 120;
const CHUNK_GAP_MS = 1100; // FAQ: stay near one message per second in a single chat.
const TYPING_EVERY_MS = 4000; // a chat action lasts about 5 seconds.
const SEEN_LIMIT = 500;
const MIN_POLL_INTERVAL_MS = 250; // an empty poll that returns instantly must not spin.
const PHOTO_MAX = 10 * 1024 * 1024;
const DOCUMENT_MAX = 50 * 1024 * 1024;
const INBOUND_FILE_MAX = 20 * 1024 * 1024;
const CAPTION_LIMIT = 1024;
const CALLBACK_DATA_MAX = 64; // bytes
const UPLOAD_TIMEOUT_MS = 120000;
const DOWNLOAD_TIMEOUT_MS = 60000;
const MAX_PENDING = 200;
const MAX_MEDIA_TEXT = 8000;
const MODES = ['sensitive', 'none', 'all'];

const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf',
  txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv', zip: 'application/zip',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4',
};

// Strip path parts, control characters, quotes and anything odd so the name is safe inside a header.
export function sanitizeFilename(value, fallback = 'file') {
  let name = String(value ?? '').split(/[\\/]/).pop();
  name = name.normalize('NFKC').replace(/[\u0000-\u001f\u007f"\\;<>:*?|]/g, '_').replace(/[^\x20-\x7e]/g, '_').replace(/^[.\s_]+/, '').trim();
  if (name.length > 100) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : '';
    name = name.slice(0, 100 - ext.length) + ext;
  }
  return name || fallback;
}

// Hand-built multipart/form-data. `fields` are text parts; `file` is { field, filename, data, contentType? }.
export function buildMultipart({ fields = {}, file }) {
  const data = Buffer.from(file.data);
  let boundary;
  do { boundary = `----abliter${randomBytes(16).toString('hex')}`; } while (data.includes(boundary));
  const parts = [];
  for (const [key, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${String(value)}\r\n`, 'utf8'));
  }
  const filename = sanitizeFilename(file.filename);
  const ext = filename.includes('.') ? filename.split('.').pop().toLowerCase() : '';
  const contentType = file.contentType ?? MIME_BY_EXT[ext] ?? 'application/octet-stream';
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`, 'utf8'));
  parts.push(data, Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

export function sniffMime(buf) {
  const b = Buffer.from(buf.subarray(0, 16));
  const at = (i, text) => b.subarray(i, i + text.length).toString('latin1') === text;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && at(1, 'PNG')) return 'image/png';
  if (at(0, 'GIF8')) return 'image/gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  if (at(0, 'RIFF') && at(8, 'WAVE')) return 'audio/wav';
  if (at(0, '%PDF')) return 'application/pdf';
  if (at(0, 'OggS')) return 'audio/ogg';
  if (at(0, 'ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (at(4, 'ftyp')) return 'video/mp4';
  if (at(0, 'PK\x03\x04')) return 'application/zip';
  return null;
}

export function chunkText(value, limit = TELEGRAM_LIMIT) {
  let rest = String(value ?? '').trim();
  const chunks = [];
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const min = Math.floor(limit * 0.3);
    let cut = -1;
    for (const separator of ['\n\n', '\n', ' ']) {
      const at = window.lastIndexOf(separator);
      if (at >= min) { cut = at; break; }
    }
    if (cut < 0) {
      cut = limit;
      // Never split a surrogate pair.
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    }
    const piece = rest.slice(0, cut).replace(/\s+$/, '');
    if (piece) chunks.push(piece);
    rest = rest.slice(cut).replace(/^\s*\n/, '').replace(/^ +/, '');
  }
  if (rest) chunks.push(rest);
  return chunks;
}

const defaultSleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

export function createTelegram({ config, store, agent, fetchImpl = fetch, sleep = defaultSleep }) {
  const token = String(config.telegramBotToken ?? '').trim();
  const owners = [...new Set((config.telegramOwnerIds ?? []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
  const ownerSet = new Set(owners);
  const enabled = config.telegramEnabled === true;
  const allowForwarded = config.telegramAllowForwarded === true;
  const configured = TOKEN_SHAPE.test(token) && owners.length > 0;

  const state = {
    verified: false, running: false, botUsername: null, lastPollAt: null,
    lastError: null, consecutiveErrors: 0, processed: 0, rejected: 0,
  };
  const warnings = [];
  const warn = text => { if (!warnings.includes(text)) warnings.push(text); };
  const hasOffsetStore = typeof store?.getTelegramOffset === 'function' && typeof store?.setTelegramOffset === 'function';
  if (enabled && !hasOffsetStore) warn('Telegram offset is kept in memory only; a restart may re-fetch unconfirmed updates.');

  let memoryOffset = 0; // next offset to request (highest handled update_id + 1)
  let lastHandled = 0;
  const seen = new Set();
  let controller = null;
  let loopPromise = null;
  let stopping = false;

  const redact = text => {
    let out = String(text ?? '');
    if (token) out = out.split(token).join('[REDACTED]');
    return out.replace(TOKEN_ANYWHERE, '[REDACTED]').replace(/bot\[REDACTED\]/g, 'bot[REDACTED]');
  };
  const audit = async event => {
    try { await store?.audit?.({ ...event, at: new Date().toISOString() }); } catch { /* auditing must not break the channel */ }
  };
  const fail = (reason, error) => {
    state.lastError = redact(`${reason}${error ? `: ${error.name ?? 'Error'}${error.code ? ` ${error.code}` : ''}` : ''}`).slice(0, 200);
  };

  // One Bot API call. Throws only on transport failure (error.uncertain = true: the server may have acted).
  async function call(method, body = {}, { timeoutMs = 15000, multipart = null } = {}) {
    const request = new AbortController();
    const onStop = () => request.abort();
    controller?.signal.addEventListener('abort', onStop, { once: true });
    if (controller?.signal.aborted) request.abort();
    const timer = setTimeout(() => request.abort(), timeoutMs);
    try {
      let res;
      try {
        res = await fetchImpl(`${API}/bot${token}/${method}`, {
          method: 'POST', redirect: 'error', signal: request.signal,
          headers: { 'content-type': multipart ? multipart.contentType : 'application/json' },
          body: multipart ? multipart.body : JSON.stringify(body),
        });
      } catch (error) {
        const wrapped = new Error(redact(`${method} transport failure: ${error?.name ?? 'Error'}`));
        wrapped.name = 'TelegramTransportError';
        wrapped.uncertain = true;
        wrapped.aborted = Boolean(controller?.signal.aborted);
        throw wrapped;
      }
      let json = null;
      try { json = await res.json(); } catch { /* non-JSON error body */ }
      return {
        httpStatus: res.status, ok: res.ok && json?.ok === true, result: json?.result,
        errorCode: json?.error_code ?? res.status, description: redact(json?.description ?? ''),
        retryAfter: Number(json?.parameters?.retry_after) || 0,
      };
    } finally {
      clearTimeout(timer);
      controller?.signal.removeEventListener('abort', onStop);
    }
  }

  async function verify() {
    try {
      const reply = await call('getMe');
      if (reply.ok && reply.result?.is_bot !== false && typeof reply.result?.username === 'string') {
        state.verified = true;
        state.botUsername = reply.result.username;
        state.lastError = null;
        // getUpdates fails while a webhook is set; this does not drop pending updates.
        try {
          const hook = await call('deleteWebhook', { drop_pending_updates: false });
          if (!hook.ok) warn(`deleteWebhook failed (HTTP ${hook.httpStatus}); polling may conflict with a webhook.`);
        } catch { warn('deleteWebhook could not be sent; polling may conflict with a webhook.'); }
        // Fills the "/" menu in Telegram. Cosmetic, so a failure changes nothing.
        try { await call('setMyCommands', { commands: COMMANDS.map(([command, what]) => ({ command, description: what.slice(0, 250) })) }); } catch { /* the menu stays as it was */ }
        return 'ok';
      }
      if (reply.errorCode === 401 || reply.errorCode === 404) { fail('Bot token rejected by Telegram'); return 'fatal'; }
      fail(`getMe failed (HTTP ${reply.httpStatus})`);
    } catch (error) { fail('getMe unreachable', error); }
    return 'retry';
  }

  async function loadOffset() {
    if (!hasOffsetStore) return;
    try {
      const value = Number(await store.getTelegramOffset());
      if (Number.isSafeInteger(value) && value > 0) { memoryOffset = value; lastHandled = value - 1; }
    } catch { warn('Could not read the stored Telegram offset; starting from the server queue.'); }
  }
  async function saveOffset(value) {
    memoryOffset = value;
    if (!hasOffsetStore) return;
    try { await store.setTelegramOffset(value); } catch { warn('Could not persist the Telegram offset; it is kept in memory only.'); }
  }

  const ready = () => enabled && configured && state.verified && !stopping;
  const PARSE_ERROR = /can't parse entities|can't find end|unsupported start tag|parse entities/i;

  // Delivers one Bot API request. `make(plain)` builds [body, options]. 429 (not sent) waits and repeats; a 400 parse
  // error repeats once as plain text; anything uncertain (transport failure, 5xx) is never repeated.
  let lastFail = null;
  async function deliver(method, make, { formatted = false } = {}) {
    let plain = false, rateRetries = 0;
    for (let attempt = 0; attempt < 5; attempt++) {
      let reply;
      try { reply = await call(method, ...make(plain)); }
      catch (error) {
        await audit({ type: 'telegram_send_uncertain', error: error.name });
        return null;
      }
      if (reply.ok) return reply;
      if (reply.errorCode === 429 && reply.retryAfter > 0 && rateRetries < 2) {
        rateRetries++;
        await sleep(Math.min(reply.retryAfter, MAX_RETRY_AFTER_S) * 1000, controller?.signal);
        if (stopping) return null;
        continue;
      }
      if (reply.errorCode === 400 && formatted && !plain && PARSE_ERROR.test(reply.description)) { plain = true; continue; }
      lastFail = { status: reply.errorCode, description: reply.description };
      await audit({ type: 'telegram_send_failed', status: reply.errorCode });
      return null;
    }
    return null;
  }

  // `html` is Telegram HTML, or plain text when opts.plain.
  async function sendOne(chatId, html, { plain = false, markup = null, out = null } = {}) {
    const reply = await deliver('sendMessage', usePlain => {
      const body = { chat_id: chatId, text: plain ? html : usePlain ? htmlToPlain(html) : html };
      if (!plain && !usePlain) body.parse_mode = 'HTML';
      if (markup) body.reply_markup = markup;
      return [body];
    }, { formatted: !plain });
    if (!reply) return false;
    if (out) out.messageId = reply.result?.message_id;
    return true;
  }

  // Replies are markdown from the model: converted to Telegram HTML. Pass { plain: true } for strings that are already plain.
  async function sendText(chatId, text, { plain = false, markup = null, out = null } = {}) {
    const raw = String(text ?? '').trim() || 'The task completed without a text response.';
    let chunks = plain ? chunkText(raw) : splitForTelegram(markdownToTelegramHtml(raw), TELEGRAM_LIMIT);
    if (!chunks.length) chunks = ['The task completed without a text response.'];
    if (chunks.length > MAX_CHUNKS) {
      chunks = chunks.slice(0, MAX_CHUNKS);
      const tailLimit = TELEGRAM_LIMIT - 20;
      chunks[MAX_CHUNKS - 1] = `${plain ? chunks[MAX_CHUNKS - 1].slice(0, tailLimit) : splitForTelegram(chunks[MAX_CHUNKS - 1], tailLimit)[0]}\n[truncated]`;
    }
    for (let i = 0; i < chunks.length; i++) {
      if (stopping) return false;
      if (i > 0) await sleep(CHUNK_GAP_MS, controller?.signal);
      const last = i === chunks.length - 1;
      if (!await sendOne(chatId, chunks[i], { plain, markup: last ? markup : null, out: last ? out : null })) return false; // never skip a chunk and continue
    }
    return true;
  }

  // ---- outbound media (hand-built multipart) ----
  const toBuffer = data => (Buffer.isBuffer(data) ? data : data instanceof Uint8Array ? Buffer.from(data) : null);

  async function sendMedia(method, field, defaultName, limit, { data, filename, caption }) {
    if (!ready() || !owners.length) return false;
    const buf = toBuffer(data);
    if (!buf || !buf.length || buf.length > limit) {
      await audit({ type: 'telegram_media_rejected', reason: !buf || !buf.length ? 'empty' : 'too_large' });
      return false;
    }
    const name = sanitizeFilename(filename, defaultName);
    const text = typeof caption === 'string' ? caption.trim() : '';
    const html = text ? markdownToTelegramHtml(text) : '';
    const inline = html && html.length <= CAPTION_LIMIT;
    const mediaFields = usePlain => {
      const fields = { chat_id: String(owners[0]) };
      if (inline) {
        fields.caption = usePlain ? htmlToPlain(html) : html;
        if (!usePlain) fields.parse_mode = 'HTML';
      }
      return fields;
    };
    const attempt = (m, f) => deliver(m, usePlain => [{}, { multipart: buildMultipart({ fields: mediaFields(usePlain), file: { field: f, filename: name, data: buf } }), timeoutMs: UPLOAD_TIMEOUT_MS }], { formatted: Boolean(inline) });
    lastFail = null;
    let reply = await attempt(method, field);
    if (!reply && method === 'sendPhoto' && lastFail?.status === 400 && /PHOTO_|dimension/i.test(lastFail.description)) reply = await attempt('sendDocument', 'document');
    if (!reply) return false;
    if (text && !inline) await sendText(owners[0], text).catch(() => {}); // caption too long: follow-up text
    return true;
  }

  const sendPhotoToOwner = args => sendMedia('sendPhoto', 'photo', 'image.png', PHOTO_MAX, args ?? {});
  const sendDocumentToOwner = args => sendMedia('sendDocument', 'document', 'file', DOCUMENT_MAX, args ?? {});

  // A photo the bot can replace later (used by /live). Returns the message id, or null.
  async function photoRequest(method, fields, field, data) {
    const buf = toBuffer(data);
    if (!ready() || !owners.length || !buf?.length || buf.length > PHOTO_MAX) return null;
    const multipart = buildMultipart({ fields: { chat_id: String(owners[0]), ...fields }, file: { field, filename: 'screen.png', data: buf } });
    return deliver(method, () => [{}, { multipart, timeoutMs: UPLOAD_TIMEOUT_MS }]);
  }
  const sendReplaceablePhoto = async ({ data, caption = '' }) => (await photoRequest('sendPhoto', { caption }, 'photo', data))?.result?.message_id ?? null;
  const replacePhoto = async (messageId, { data, caption = '' }) => Boolean(await photoRequest('editMessageMedia',
    { message_id: String(messageId), media: JSON.stringify({ type: 'photo', media: 'attach://frame', caption }) }, 'frame', data));

  async function withTyping(chatId, work) {
    const ping = () => call('sendChatAction', { chat_id: chatId, action: 'typing' }, { timeoutMs: 5000 }).catch(() => {});
    ping();
    const timer = setInterval(ping, TYPING_EVERY_MS);
    timer.unref?.();
    try { return await work(); } finally { clearInterval(timer); }
  }

  async function reject(reason) {
    state.rejected++;
    await audit({ type: 'telegram_rejected', reason });
    return 'rejected';
  }

  // ---- extension points ----
  const commands = new Map();
  let approvalHandler = null, mediaHandler = null, buttonHandler = null;
  let paused = false, pauseNotified = false;
  const pendingApprovals = new Map(); // id -> { chatId, messageId, text }

  const registerCommand = (name, handler) => {
    const key = String(name ?? '').replace(/^\//, '').toLowerCase();
    if (!/^[a-z0-9_]{1,32}$/.test(key) || typeof handler !== 'function') return false;
    commands.set(key, handler);
    return true;
  };
  const setApprovalHandler = fn => { approvalHandler = typeof fn === 'function' ? fn : null; };
  const setMediaHandler = fn => { mediaHandler = typeof fn === 'function' ? fn : null; };
  let interceptor = null;
  let interceptorActive = null;
  const setInterceptor = (fn, isActive) => {
    interceptor = typeof fn === 'function' ? fn : null;
    interceptorActive = typeof isActive === 'function' ? isActive : (typeof fn?.active === 'function' ? fn.active : null);
  };
  const flowActive = chatId => { try { return !!interceptorActive?.(String(chatId)); } catch { return true; } };
  // Deletes a message and reports honestly whether Telegram accepted it.
  async function deleteInbound(chatId, messageId) {
    if (!Number.isSafeInteger(messageId)) return false;
    try { const r = await call('deleteMessage', { chat_id: chatId, message_id: messageId }, { timeoutMs: 5000 }); return r?.ok === true; } catch { return false; }
  }
  const DELETE_WARNING = 'I could not delete your message, please delete it yourself';
  const setButtonHandler = fn => { buttonHandler = typeof fn === 'function' ? fn : null; };

  const byteLength = value => Buffer.byteLength(String(value), 'utf8');
  const callbackPayload = (prefix, id) => `${prefix}${id}`;

  function keyboard(buttons) {
    const row = [];
    for (const button of Array.isArray(buttons) ? buttons.slice(0, 8) : []) {
      const id = String(button?.id ?? ''), label = String(button?.label ?? '').trim().slice(0, 64);
      const data = callbackPayload('bt:', id);
      if (!id || !label || byteLength(data) > CALLBACK_DATA_MAX) continue;
      row.push({ text: label, callback_data: data });
    }
    if (!row.length) return null;
    const rows = [];
    for (let i = 0; i < row.length; i += 3) rows.push(row.slice(i, i + 3));
    return { inline_keyboard: rows };
  }

  // One tappable URL button (https only), used for sign-in links so the chat is not full of a long raw URL.
  const linkMarkup = link => (link && /^https:\/\//.test(String(link.url ?? '')) && String(link.url).length <= 2000 && String(link.label ?? '').trim()
    ? { inline_keyboard: [[{ text: String(link.label).trim().slice(0, 64), url: String(link.url) }]] } : null);
  // Messages handled outside the model (inbox checks, email drafts, briefings) still belong to the conversation,
  // so "him", "that one" and "again" make sense on the next turn. Never used for messages that carried a secret.
  async function remember(conversationId, messages) {
    try {
      const last = (await store.getMessages(conversationId)).at(-1);
      for (const message of messages) {
        if (!message.content?.trim() || (messages.length === 1 && message.role === 'assistant' && last?.role === 'assistant' && last.content === message.content)) continue;
        await store.appendMessage(conversationId, { role: message.role, content: message.content.slice(0, 2000) });
      }
    } catch { /* memory is best effort and must never block a reply */ }
  }
  async function sendToOwner(text, options = {}) {
    if (!ready()) return false;
    try {
      const sent = await sendText(owners[0], text, { markup: linkMarkup(options?.link) ?? keyboard(options?.buttons) });
      if (sent && !options?.link) await remember(`telegram:${owners[0]}`, [{ role: 'assistant', content: String(text) }]);
      return sent;
    } catch { return false; }
  }

  async function askOwnerApproval({ id, text } = {}) {
    if (!ready() || typeof id !== 'string' || !id) return false;
    const yes = `ap:${id}:y`, no = `ap:${id}:n`;
    if (byteLength(yes) > CALLBACK_DATA_MAX) return false;
    const out = {};
    const body = String(text ?? '').slice(0, 3500) || 'Approval needed.';
    try {
      const ok = await sendText(owners[0], body, {
        plain: true, out,
        markup: { inline_keyboard: [[{ text: '✅ Approve', callback_data: yes }, { text: '❌ Deny', callback_data: no }]] },
      });
      if (!ok) return false;
      pendingApprovals.set(id, { chatId: owners[0], messageId: out.messageId, text: body });
      while (pendingApprovals.size > MAX_PENDING) pendingApprovals.delete(pendingApprovals.keys().next().value);
      return true;
    } catch { return false; }
  }

  async function handleCallback(query) {
    const from = query.from, message = query.message;
    const answer = (text, alert = false) => call('answerCallbackQuery', { callback_query_id: query.id, ...(text ? { text, show_alert: alert } : {}) }, { timeoutMs: 5000 }).catch(() => {});
    if (!from || from.is_bot === true || !Number.isSafeInteger(from.id) || !ownerSet.has(from.id)) return reject('not_owner');
    if (message && (message.chat?.type !== 'private' || message.chat?.id !== from.id)) return reject('not_private');
    const data = typeof query.data === 'string' ? query.data : '';
    const approval = /^ap:(.+):(y|n)$/s.exec(data);
    if (approval) {
      const id = approval[1], decision = approval[2] === 'y' ? 'approved' : 'denied';
      const entry = pendingApprovals.get(id);
      if (!entry || !approvalHandler || (message && entry.messageId && message.message_id !== entry.messageId)) {
        await answer('That request is no longer pending.');
        if (message?.message_id) await call('editMessageReplyMarkup', { chat_id: from.id, message_id: message.message_id, reply_markup: { inline_keyboard: [] } }, { timeoutMs: 5000 }).catch(() => {});
        return 'stale';
      }
      pendingApprovals.delete(id); // a second press finds nothing
      let result;
      try { result = await approvalHandler(id, decision, { by: `telegram:${from.id}`, id: from.id, username: from.username ?? null, channel: 'telegram' }); }
      catch {
        pendingApprovals.set(id, entry);
        await audit({ type: 'telegram_approval_failed' });
        await answer('Could not record that decision. Try again.', true);
        return 'failed';
      }
      // The handler reports whether the decision took effect; anything but ok:true (expired, resolved, unknown, timed out) is stale.
      const accepted = !(result && typeof result === 'object' && result.ok === false);
      if (!accepted) {
        await audit({ type: 'telegram_approval_stale', decision });
        // A card approved or denied on the dashboard is not "expired"; say what really happened.
        const why = result.reason === 'already resolved' ? 'That was already decided elsewhere' : 'That request already expired';
        await answer(why);
        if (entry.messageId) {
          await call('editMessageText', {
            chat_id: entry.chatId, message_id: entry.messageId,
            text: `${entry.text}\n\n${why}`.slice(0, TELEGRAM_LIMIT),
            reply_markup: { inline_keyboard: [] },
          }, { timeoutMs: 5000 }).catch(() => {});
        }
        return 'stale';
      }
      await audit({ type: 'telegram_approval', decision });
      await answer(decision === 'approved' ? 'Approved' : 'Denied');
      if (entry.messageId) {
        await call('editMessageText', {
          chat_id: entry.chatId, message_id: entry.messageId,
          text: `${entry.text}\n\n${decision === 'approved' ? '✅ Approved' : '❌ Denied'}`.slice(0, TELEGRAM_LIMIT),
          reply_markup: { inline_keyboard: [] },
        }, { timeoutMs: 5000 }).catch(() => {});
      }
      return decision;
    }
    const button = /^bt:(.+)$/s.exec(data);
    if (button && buttonHandler) {
      try { await buttonHandler(button[1], { id: from.id, username: from.username ?? null }); await answer(); return 'button'; }
      catch { await answer('That did not work.'); return 'failed'; }
    }
    await answer();
    return 'ignored';
  }

  // ---- commands ----
  // Written out here so /help never needs a model. The same list fills Telegram's command menu.
  const COMMANDS = [
    ['help', 'show this list'],
    ['model', 'list models with their speed; /model 2 switches, /model pull <name> downloads, /model speed times it'],
    ['status', 'what the assistant is doing'],
    ['screen', 'screenshot of its sandbox desktop'],
    ['live', 'a screenshot that keeps refreshing for 3 minutes; /live stop ends it'],
    ['accounts', 'list the logins you saved'],
    ['addaccount', 'save a login: /addaccount netflix'],
    ['removeaccount', 'delete a saved login: /removeaccount netflix'],
    ['connect', 'connect your mail or calendar: /connect gmail'],
    ['cancel', 'stop adding a login'],
    ['mode', 'how often it asks first: /mode minimal, none, sensitive or all'],
    ['pause', 'stop answering messages (commands still work)'],
    ['resume', 'answer messages again'],
    ['forget', 'delete something it remembers: /forget <key>'],
    ['reset', 'clear the chat history'],
  ];
  const HELP = ['Commands:', ...COMMANDS.map(([name, what]) => `/${name} - ${what}`), '', 'Email: "email Sam that says hi", or "email Sam a short note about Friday", then "make it shorter" or "send it".', 'Say "remember that ..." to save a fact about you.', 'Reminders: "remind me to stretch in 20 minutes", "what reminders do I have", "cancel the reminder to stretch".', 'Websites: "log into netflix and cancel it".', 'Files: "save that as a file called groceries", "show my files", "send me the file groceries".'];

  async function runCommand(name, args, chatId, from) {
    const ctx = {
      chatId, from: { id: from.id, username: from.username ?? null }, args, conversationId: `telegram:${from.id}`,
      sendPhoto: opts => sendMedia('sendPhoto', 'photo', 'image.png', PHOTO_MAX, opts ?? {}),
      sendDocument: opts => sendMedia('sendDocument', 'document', 'file', DOCUMENT_MAX, opts ?? {}),
      sendText: (text, opts) => sendText(chatId, text, opts),
    };
    const registered = commands.get(name);
    let reply;
    try {
      switch (name) {
        case 'start': case 'help': {
          const listed = new Set(['start', ...COMMANDS.map(([n]) => n)]);
          const extra = [...commands.keys()].filter(k => !listed.has(k)).map(k => `/${k}`);
          const hello = name === 'start' ? ["Hi, I'm your assistant. Just text me what you need.", 'To let me read your mail or calendar: /connect gmail or /connect calendar. /status shows what is set up.', ''] : [];
          reply = { plain: true, text: [...hello, ...HELP, ...(extra.length ? ['Also: ' + extra.join(' ')] : [])].join('\n') };
          if (registered) reply = await registered(args, ctx);
          break;
        }
        case 'pause': paused = true; pauseNotified = true; reply = { plain: true, text: 'Paused. I will not answer messages until /resume. Commands still work.' }; break;
        case 'resume': paused = false; pauseNotified = false; reply = { plain: true, text: 'Resumed.' }; break;
        case 'status':
          reply = registered ? await registered(args, ctx)
            : { plain: true, text: `Telegram: connected${state.botUsername ? ` as @${state.botUsername}` : ''}\nAgent: ${paused ? 'paused' : 'running'}` };
          if (registered && paused && typeof reply === 'string') reply = `${reply} I am paused; send /resume.`;
          break;
        case 'screen':
          reply = registered ? await registered(args, ctx) : { plain: true, text: 'Screenshots are not available.' };
          break;
        case 'forget': {
          const key = args.trim();
          if (!key && !registered) reply = { plain: true, text: 'Usage: /forget <key>' };
          else reply = registered ? await registered(key, ctx) : { plain: true, text: 'Memory is not connected.' };
          break;
        }
        case 'mode': {
          const value = args.trim().toLowerCase();
          if (value && !MODES.includes(value)) reply = { plain: true, text: 'Usage: /mode <minimal|none|sensitive|all>' };
          else reply = registered ? await registered(value, ctx) : { plain: true, text: 'Approval mode is not connected.' };
          break;
        }
        default:
          reply = registered ? await registered(args, ctx) : { plain: true, text: 'Unknown command. Send /help for the list.' };
      }
    } catch {
      await audit({ type: 'telegram_command_failed', command: name });
      reply = { plain: true, text: 'That command failed. Check the local logs.' };
    }
    if (reply && typeof reply === 'object' && 'text' in reply) await sendText(chatId, reply.text, { plain: reply.plain });
    else if (typeof reply === 'string' && reply.trim()) await sendText(chatId, reply);
    return 'command';
  }

  // ---- inbound media ----
  const pickMedia = message => {
    if (Array.isArray(message.photo) && message.photo.length) {
      const best = message.photo.filter(p => typeof p?.file_id === 'string')
        .sort((x, y) => ((y.file_size ?? 0) - (x.file_size ?? 0)) || ((y.width ?? 0) * (y.height ?? 0) - (x.width ?? 0) * (x.height ?? 0)))[0];
      return best ? { kind: 'photo', file: best, mime: 'image/jpeg', filename: 'photo.jpg' } : null;
    }
    for (const kind of ['document', 'voice', 'audio']) {
      const file = message[kind];
      if (file && typeof file === 'object' && typeof file.file_id === 'string') {
        return { kind, file, mime: file.mime_type ?? (kind === 'voice' ? 'audio/ogg' : undefined), filename: file.file_name ?? (kind === 'voice' ? 'voice.ogg' : undefined) };
      }
    }
    return null;
  };

  async function download(fileId, declaredSize) {
    if (Number(declaredSize) > INBOUND_FILE_MAX) return { error: 'too_large' };
    const meta = await call('getFile', { file_id: fileId }, { timeoutMs: 15000 });
    const filePath = meta.result?.file_path;
    if (!meta.ok || typeof filePath !== 'string' || !/^[\w./-]+$/.test(filePath) || filePath.includes('..')) return { error: 'unavailable' };
    if (Number(meta.result.file_size) > INBOUND_FILE_MAX) return { error: 'too_large' };
    const request = new AbortController();
    const onStop = () => request.abort();
    controller?.signal.addEventListener('abort', onStop, { once: true });
    const timer = setTimeout(() => request.abort(), DOWNLOAD_TIMEOUT_MS);
    try {
      const res = await fetchImpl(`${API}/file/bot${token}/${filePath}`, { method: 'GET', redirect: 'error', signal: request.signal });
      if (!res.ok) return { error: 'unavailable' };
      const length = Number(res.headers?.get?.('content-length'));
      if (length > INBOUND_FILE_MAX) return { error: 'too_large' };
      const data = Buffer.from(await res.arrayBuffer());
      if (data.length > INBOUND_FILE_MAX) return { error: 'too_large' };
      return { data, filePath };
    } finally {
      clearTimeout(timer);
      controller?.signal.removeEventListener('abort', onStop);
    }
  }

  // Returns the text to give the agent, or { reply } when the owner should just be told something.
  async function ingestMedia(chat, media, caption) {
    if (!mediaHandler) {
      await sendText(chat.id, caption ? 'Files, photos and voice notes are not supported yet; I only read the text.' : 'Files, photos and voice notes are not supported yet.', { plain: true });
      return null;
    }
    let got;
    try { got = await withTyping(chat.id, () => download(media.file.file_id, media.file.file_size)); }
    catch (error) { await audit({ type: 'telegram_download_failed', error: redact(error?.name ?? 'Error') }); got = { error: 'unavailable' }; }
    if (got.error) {
      await sendText(chat.id, got.error === 'too_large' ? 'That file is too large (limit 20 MB).' : 'I could not download that file.', { plain: true });
      return null;
    }
    const filename = media.filename ?? got.filePath.split('/').pop();
    let produced;
    try {
      produced = await withTyping(chat.id, () => mediaHandler({ kind: media.kind, data: got.data, mime: media.mime ?? sniffMime(got.data) ?? 'application/octet-stream', filename: sanitizeFilename(filename), caption }));
    } catch {
      await audit({ type: 'telegram_media_handler_failed', kind: media.kind });
      await sendText(chat.id, 'I could not process that file.', { plain: true });
      return null;
    }
    const text = typeof produced === 'string' && produced.trim() ? produced : caption;
    if (!text) { await sendText(chat.id, 'Received it, but there was nothing to act on.', { plain: true }); return null; }
    return text.slice(0, MAX_MEDIA_TEXT);
  }

  const chatTails = new Map();
  // Lets other features (a login follow-up task) run on the owner's chat queue, so it never overlaps a normal turn.
  const runInOwnerChat = fn => {
    const id = owners[0]; if (id === undefined) return Promise.resolve().then(fn);
    const tail = (chatTails.get(id) ?? Promise.resolve()).then(fn).catch(() => undefined);
    chatTails.set(id, tail);
    tail.finally(() => { if (chatTails.get(id) === tail) chatTails.delete(id); });
    return tail;
  };
  async function handleUpdate(update, opts = {}) {
    try {
      const id = update?.update_id;
      if (!Number.isSafeInteger(id)) return 'ignored';
      if (id <= lastHandled || seen.has(id)) return 'duplicate';
      seen.add(id);
      if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value);
      lastHandled = Math.max(lastHandled, id);

      if (update.callback_query && typeof update.callback_query === 'object') return await handleCallback(update.callback_query);

      const message = update.message; // edited_message and other types are not in allowed_updates and are ignored here
      if (!message || typeof message !== 'object') return 'ignored';
      const from = message.from, chat = message.chat;
      if (chat?.type !== 'private') return reject('not_private');
      if (!from || from.is_bot === true) return reject('bot_sender');
      if (!Number.isSafeInteger(from.id) || !ownerSet.has(from.id) || chat.id !== from.id) return reject('not_owner');
      if (!allowForwarded && (message.forward_origin || message.forward_date || message.forward_from || message.forward_from_chat || message.forward_sender_name)) {
        await audit({ type: 'telegram_ignored', reason: 'forwarded' });
        return 'ignored';
      }

      let text = typeof message.text === 'string' ? message.text : '';
      if (text.length > MAX_INBOUND) { await audit({ type: 'telegram_ignored', reason: 'too_long' }); await sendText(chat.id, `That message is too long for me (over ${MAX_INBOUND} characters). Send it in parts.`, { plain: true }); return 'ignored'; }
      const conversationId = `telegram:${from.id}`;

      const media0 = pickMedia(message);
      const nonText = !text.trim() && (!!media0 || typeof message.caption === 'string');
      const isForwarded = !!(message.forward_origin || message.forward_date || message.forward_from || message.forward_from_chat || message.forward_sender_name);
      // Paused means no answering; commands and a half-finished private question still work.
      if (interceptor && !(paused && !text.trim().startsWith('/') && !flowActive(chat.id)) && (text.trim() || nonText || (isForwarded && flowActive(chat.id)))) {
        let verdict = null, failed = false;
        try { verdict = await interceptor({ text: text.trim() ? text : (nonText ? undefined : text), chatId: chat.id, messageId: message.message_id, forwarded: isForwarded, nonText }); }
        catch { failed = true; await audit({ type: 'telegram_interceptor_failed' }); }
        if (failed && flowActive(chat.id)) {
          // Fail closed: a secret may be in this message. Never forward it to the model.
          const deleted = await deleteInbound(chat.id, message.message_id);
          await sendText(chat.id, `Something went wrong, send /cancel and try again${deleted ? '' : `\n${DELETE_WARNING}`}`, { plain: true });
          return 'intercepted';
        }
        if (verdict && verdict.handled === true) {
          let deleted = true;
          if (verdict.deleteInbound === true) deleted = await deleteInbound(chat.id, message.message_id); // delete BEFORE replying
          if (typeof verdict.reply === 'string' && verdict.reply.trim()) await sendText(chat.id, deleted ? verdict.reply : `${verdict.reply}\n\n${DELETE_WARNING}`, { markup: linkMarkup(verdict.link) });
          else if (!deleted) await sendText(chat.id, DELETE_WARNING, { plain: true });
          if (verdict.deleteInbound !== true && !verdict.link && !flowActive(chat.id) && text.trim() && !/password|passcode|secret|token|[?&]code=/i.test(text)) await remember(conversationId, [{ role: 'user', content: text }, { role: 'assistant', content: String(verdict.reply ?? '') }]);
          return 'intercepted';
        }
      }

      const command = /^\/([A-Za-z0-9_]{1,32})(?:@(\w+))?(?:\s+([\s\S]*))?$/.exec(text.trim());
      if (command) {
        if (command[2] && state.botUsername && command[2].toLowerCase() !== state.botUsername.toLowerCase()) return 'ignored';
        return await runCommand(command[1].toLowerCase(), (command[3] ?? '').trim(), chat.id, from);
      }

      const media = media0;
      if (media) {
        if (paused) return await pausedNotice(chat.id);
        const produced = await ingestMedia(chat, media, typeof message.caption === 'string' ? message.caption.slice(0, MAX_INBOUND) : '');
        if (produced === null) return 'ignored';
        text = produced;
        // A spoken "what time is it" or "ask me first" is handled the same as a typed one.
        const spoken = /(?:^|\n)\(voice note\)\s+([\s\S]+)$/.exec(text)?.[1];
        if (spoken && interceptor) {
          let verdict = null;
          try { verdict = await interceptor({ text: spoken.trim(), chatId: chat.id, messageId: message.message_id, forwarded: isForwarded }); } catch { await audit({ type: 'telegram_interceptor_failed' }); }
          if (verdict?.handled === true) {
            const deleted = verdict.deleteInbound === true ? await deleteInbound(chat.id, message.message_id) : true;
            if (typeof verdict.reply === 'string' && verdict.reply.trim()) await sendText(chat.id, deleted ? verdict.reply : `${verdict.reply}\n\n${DELETE_WARNING}`, { markup: linkMarkup(verdict.link) });
            return 'intercepted';
          }
        }
      } else if (!text.trim() && (message.video || message.video_note || message.location || message.contact || message.poll)) {
        await sendText(chat.id, 'I cannot read videos, locations, contacts or polls yet. Send it as text, a photo or a file.', { plain: true });
        return 'ignored';
      } else if (!text.trim()) return 'ignored';
      else if (paused) return await pausedNotice(chat.id);

      // A swipe-to-reply tells the model which message "this" means.
      const original = message.reply_to_message?.text ?? message.reply_to_message?.caption;
      const quoted = typeof original === 'string' ? original.replace(/\s+/g, ' ').slice(0, 500) : '';
      if (quoted) text = `(Replying to this earlier message: "${quoted}")\n${text}`;

      const turn = async () => {
        let answer;
        try {
          answer = await withTyping(chat.id, () => agent.run({ conversationId, text }));
        } catch {
          await audit({ type: 'telegram_agent_failed', conversationId });
          await sendText(chat.id, 'The assistant hit an error. Check the local logs.', { plain: true });
          return 'failed';
        }
        state.processed++;
        return await sendText(chat.id, answer) ? 'replied' : 'send_failed';
      };
      if (!opts.background) return await turn();
      // Run the turn off the poll loop (one at a time per chat) so approval taps and 2FA codes can arrive while it waits.
      const tail = (chatTails.get(chat.id) ?? Promise.resolve()).then(turn).catch(() => 'failed');
      chatTails.set(chat.id, tail);
      tail.finally(() => { if (chatTails.get(chat.id) === tail) chatTails.delete(chat.id); });
      return 'queued';
    } catch (error) {
      await audit({ type: 'telegram_update_crashed', error: redact(error?.name ?? 'Error') });
      return 'failed';
    }
  }

  async function pausedNotice(chatId) {
    if (!pauseNotified) { pauseNotified = true; await sendText(chatId, 'Paused: send /resume to continue. Commands still work.', { plain: true }); }
    return 'paused';
  }

  async function loop(gen, firstAttempt) {
    const current = () => !stopping && gen === generation;
    let backoff = BACKOFF_START_MS;
    const wait = async () => { await sleep(backoff, controller.signal); backoff = Math.min(backoff * 2, BACKOFF_CAP_MS); };
    while (current()) {
      if (state.verified) firstAttempt();
      if (!state.verified) {
        const outcome = await verify();
        firstAttempt();
        if (outcome === 'fatal') break;
        if (outcome === 'retry') { await wait(); continue; }
        backoff = BACKOFF_START_MS;
      }
      let reply;
      const pollStart = Date.now();
      try {
        reply = await call('getUpdates', {
          ...(memoryOffset > 0 ? { offset: memoryOffset } : {}),
          timeout: POLL_TIMEOUT_S, limit: 100, allowed_updates: ['message', 'callback_query'],
        }, { timeoutMs: (POLL_TIMEOUT_S + 15) * 1000 });
      } catch (error) {
        if (!current()) break;
        state.consecutiveErrors++;
        fail('getUpdates unreachable', error);
        await wait();
        continue;
      }
      if (!reply.ok) {
        state.consecutiveErrors++;
        if (reply.errorCode === 401 || reply.errorCode === 404) { state.verified = false; fail('Bot token rejected by Telegram'); break; }
        fail(`getUpdates failed (HTTP ${reply.httpStatus})${reply.errorCode === 409 ? ' conflict: another poller or a webhook is active' : ''}`);
        if (reply.errorCode === 429 && reply.retryAfter > 0) await sleep(Math.min(reply.retryAfter, MAX_RETRY_AFTER_S) * 1000, controller.signal);
        else await wait();
        continue;
      }
      backoff = BACKOFF_START_MS;
      state.consecutiveErrors = 0;
      state.lastError = null;
      state.lastPollAt = new Date().toISOString();
      const updates = (Array.isArray(reply.result) ? reply.result : [])
        .filter(update => Number.isSafeInteger(update?.update_id)).sort((a, b) => a.update_id - b.update_id);
      if (!updates.length) {
        const elapsed = Date.now() - pollStart;
        if (elapsed < MIN_POLL_INTERVAL_MS && current()) await sleep(MIN_POLL_INTERVAL_MS - elapsed, controller.signal);
      }
      for (const update of updates) {
        if (!current()) break;
        // Confirm before handling: at-most-once, so a crash never repeats an agent turn with side effects.
        await saveOffset(Math.max(memoryOffset, update.update_id + 1));
        await handleUpdate(update, { background: true });
      }
    }
    firstAttempt();
    if (gen === generation) state.running = false;
  }

  let generation = 0;

  async function start() {
    if (!enabled || !configured || loopPromise) return status();
    stopping = false;
    controller = new AbortController();
    state.running = true;
    await loadOffset();
    const gen = ++generation;
    let release;
    const first = new Promise(resolve => { release = resolve; });
    loopPromise = loop(gen, () => release()).catch(error => { fail('poll loop crashed', error); if (gen === generation) state.running = false; });
    await first;
    return status();
  }

  async function stop() {
    stopping = true;
    controller?.abort();
    const pending = loopPromise;
    if (pending) await Promise.race([pending, new Promise(resolve => { const t = setTimeout(resolve, 2000); t.unref?.(); })]);
    loopPromise = null;
    state.running = false;
    return status();
  }

  function status() {
    return {
      enabled, configured, verified: state.verified, running: state.running,
      botUsername: state.botUsername, ownerCount: owners.length,
      offsetPersistent: hasOffsetStore, lastPollAt: state.lastPollAt, lastError: state.lastError,
      consecutiveErrors: state.consecutiveErrors, processed: state.processed, rejected: state.rejected,
      paused, pendingApprovals: pendingApprovals.size, warnings: [...warnings],
    };
  }

  return {
    start, stop, status, handleUpdate, runInOwnerChat, sendToOwner, sendPhotoToOwner, sendDocumentToOwner, sendReplaceablePhoto, replacePhoto, askOwnerApproval,
    setApprovalHandler, setMediaHandler, setInterceptor, setButtonHandler, registerCommand, isPaused: () => paused,
  };
}

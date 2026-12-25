// Wires the assistant features (mail, calendar, proactive alerts, approvals, goals, live view, voice, vault login) into the app.
// Optional modules load defensively: a missing or broken feature is reported in status() and never stops the assistant booting.
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { createApprovals } from './approvals.js';
import { createGoals } from './goals.js';
import { createLiveFeed } from './telegram/live.js';
import { createLiveView } from './liveview.js';
import { createNotifier } from './notify.js';
import { createProactive } from './proactive.js';
import { createVoice } from './voice.js';
import { createCredentialsChat } from './credentials-chat.js';
import { createGmailApi } from './connectors/gmail-api.js';
import { createFiles } from './files.js';
import { createGoogleCalendar } from './connectors/google-calendar.js';
import { parseLoginIntent } from './login-intent.js';
import { looksSecret } from './stated-facts.js';
import { parseLookup, answerLookup, resolveQuery } from './lookup.js';
import { parseClockQuestion, answerClock, parseCalendarQuestion, answerCalendar, parseFreeTime, answerFreeTime, parseHelpQuestion, answerHelp, parseScreenRequest } from './quick-answers.js';
import { createModelSwitch, parseModelCommand } from './model-switch.js';
import { createMailComposer } from './mail-send-intent.js';

async function optional(label, loader, problems) {
  try { return await loader(); } catch (error) { problems.push(`${label}: ${String(error?.message ?? error).slice(0, 160)}`); return null; }
}
const safeName = name => String(name || 'file').replace(/[^\w.\- ]+/g, '_').slice(0, 80) || 'file';

export async function createFeatures({ config, store, fetchImpl = fetch, googleAuth }) {
  const problems = [];
  const refs = { telegram: null, notifier: null, agent: null, tools: null };

  const approvals = createApprovals({
    config, store,
    askOwner: async request => { try { return Boolean(await refs.telegram?.askOwnerApproval?.(request)); } catch { return false; } },
  });

  const mailMod = await optional('mail', () => import('./connectors/mail.js'), problems);
  const calMod = await optional('calendar', () => import('./connectors/calendar-ics.js'), problems);
  const secMod = await optional('secrets', () => import('./secrets.js'), problems);
  const tgToolsMod = await optional('telegram tools', () => import('./telegram/tools.js'), problems);
  const secrets = secMod?.createSecrets ? secMod.createSecrets({ config, dataDir: config.dataDir }) : null;
  // Mail and calendar can be connected at runtime from chat (credentials live in the vault), so they sit behind stable wrappers
  // that are rebuilt whenever the stored credentials change.
  const live = { mail: null, calendar: null };
  function rebuild() {
    const vaultGmail = (() => { try { return secrets?.has?.('mail') ? secrets.use('mail') : null; } catch { return null; } })();
    const vaultCal = (() => { try { return secrets?.has?.('calendar') ? secrets.use('calendar') : null; } catch { return null; } })();
    const cfg = { ...config, ...(vaultGmail ? { mailUser: vaultGmail.username, mailAppPassword: vaultGmail.password } : {}), ...(vaultCal ? { calendarIcsUrls: [vaultCal.password, ...(config.calendarIcsUrls ?? [])] } : {}) };
    try { live.mail?.close?.(); } catch { /* ignore */ }
    const imap = mailMod?.createMail ? mailMod.createMail({ config: cfg }) : null;
    // Signed in with Google (OAuth) and no app password: read mail through the Gmail API instead.
    live.mail = !imap?.configured && googleAuth?.isConnected?.() ? createGmailApi({ googleAuth, fetchImpl }) : imap;
    const ics = calMod?.createCalendar ? calMod.createCalendar({ config: cfg, fetchImpl }) : null;
    // Signed in with Google (calendar scope) and no iCal link: use the Google Calendar API.
    live.calendar = !ics?.configured && googleAuth?.isConnected?.() ? createGoogleCalendar({ googleAuth, fetchImpl, timezone: config.timezone || 'UTC' }) : ics;
  }
  rebuild();
  const wrap = key => new Proxy({}, { get: (_t, prop) => (prop === 'configured' ? Boolean(live[key]?.configured) : typeof live[key]?.[prop] === 'function' ? (...a) => live[key][prop](...a) : live[key]?.[prop]) });
  const mail = wrap('mail'), calendar = wrap('calendar');
  const dynamicConnector = key => ({
    definitions: () => live[key]?.connector?.().definitions() ?? [],
    execute: (n, a, c) => live[key].connector().execute(n, a, c),
    status: () => live[key]?.connector?.().status() ?? { name: key, kind: 'token', configured: false, connected: false },
  });
  const voice = createVoice({ config, fetchImpl });

  // Connectors that must exist before the tool set is built. A function entry receives the live remote-worker client.
  const extraConnectors = [
    mailMod?.createMail ? dynamicConnector('mail') : null,
    calMod?.createCalendar ? dynamicConnector('calendar') : null,
    secMod?.createSecretsConnector && secrets ? ({ remote }) => secMod.createSecretsConnector({ secrets, remote, mailReady: () => Boolean(live.mail?.configured), askOwner: q => refs.credChat?.ask(String(config.telegramOwnerIds?.[0] ?? 'owner'), q, 150000) ?? null }) : null,
    tgToolsMod?.createTelegramTools ? ({ remote }) => tgToolsMod.createTelegramTools({ telegram: new Proxy({}, { get: (_t, key) => (...args) => refs.telegram?.[key]?.(...args) }), remote }).connector() : null,
  ].filter(Boolean);

  let goals = null, proactive = null, liveview = null, liveFeed = null, notifier = null;

  // The Google OAuth client the owner pasted in chat lives in the vault; load it into the auth service at startup.
  async function loadGoogleClient() {
    try {
      if (!googleAuth?.configure || !secrets?.has?.('google-oauth') || googleAuth.status().clientIdSet) return;
      const c = secrets.use('google-oauth');
      await googleAuth.configure({ clientId: c.username, clientSecret: c.password === 'none' ? '' : c.password });
      rebuild();
    } catch { /* an unusable stored client just means Google is not connected yet */ }
  }

  function attach({ tools, agent, telegram, sms }) {
    Object.assign(refs, { telegram, agent, tools });
    loadGoogleClient();
    googleAuth?.onConnected?.(() => { rebuild(); refs.telegram?.sendToOwner?.('Google is connected. I can read and search your Gmail now, and I will tell you when something urgent lands. Try "check my email".'); });
    notifier = refs.notifier = createNotifier({ config, telegram, sms, store });
    const notify = (text, opts) => notifier.notify(text, opts);
    goals = createGoals({ config, store, run: ({ conversationId, text }) => agent.run({ conversationId, text }), notify });
    tools.addConnector?.(goals.connector());
    // Urgency classification talks to the local model directly (no tools, no history, tiny output).
    const classify = async (prompt, { maxTokens = 200, maxChars = 2000, temperature = 0 } = {}) => {
      try {
        const res = await fetchImpl(`${config.modelBaseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST', headers: { 'content-type': 'application/json', ...(config.modelApiKey ? { authorization: `Bearer ${config.modelApiKey}` } : {}) },
          body: JSON.stringify({ model: config.modelName, messages: [{ role: 'user', content: String(prompt).slice(0, 4000) + (/qwen3/i.test(config.modelName) ? '\n/no_think' : '') }], temperature, max_tokens: maxTokens, stream: false }),
          signal: AbortSignal.timeout(120000),
        });
        if (!res.ok) return '';
        return String((await res.json())?.choices?.[0]?.message?.content ?? '').replace(/<think\b[\s\S]*?<\/think>/gi, '').trim().slice(0, maxChars);
      } catch { return ''; }
    };
    proactive = createProactive({ config, store, mail, calendar, notify, goals, classify });
    if (config.liveViewEnabled && tools.remote) liveview = createLiveView({ remote: tools.remote, store, config });

    // Telegram hooks: approvals buttons, files and voice notes, owner commands.
    telegram?.setApprovalHandler?.((id, decision, from) => approvals.resolve(id, decision, { by: from?.by ?? 'telegram' }));
    const credChat = refs.credChat = createCredentialsChat({
      secrets, googleAuth, send: text => refs.telegram?.sendToOwner?.(text), webLogin: () => refs.tools?.execute?.('web_mail_inbox', {}, { conversationId: 'credentials' }), testMailLogin: mailMod?.testMailLogin, onLogin: (name, task) => loginAndReport(name, task),
      onMailConnected: rebuild, onCalendarConnected: rebuild, onSecretsChanged: rebuild,
    });
    // Sign in with a saved login in the sandbox browser and report back (2FA codes are asked for by the login tool itself).
    async function loginAndReport(name, task) {
      let out;
      try { out = await tools.execute('remote_browser_login', { secret: name }, { conversationId: 'login' }); } catch (e) { out = { error: String(e?.message ?? e) }; }
      const msg = out?.loggedIn ? `Logged in to ${name}${out.title ? ` (${String(out.title).slice(0, 60)})` : ''}. I will stay signed in for later tasks.`
        : out?.needs === 'captcha' ? `${name} showed a CAPTCHA, which I cannot solve. Open the site yourself once, or text /screen to see it.`
        : out?.needs === '2fa' ? `${name} wants a code and none arrived in time. Say "log into ${name}" and I will ask again.`
        : out?.needs === 'wrong_password' ? `${name} said the username or password is wrong. To update the saved login send: log into ${name} user <x> password <y>.`
        : /Login refused: (\S+) is not allowed for these credentials/.test(out?.error ?? '') ? `${name}'s login moved to ${/Login refused: (\S+) is not allowed for these credentials/.exec(out.error)[1]}, a different domain, so I stopped before typing your password. If that is the real site, say: trust ${/Login refused: (\S+) is not allowed for these credentials/.exec(out.error)[1]} for ${name}`
        : out?.error ? `I could not log in to ${name}: ${out.error.slice(0, 120)}`
        : `${name} did not sign me in. The username or password may be wrong, or the site wants something else (the screenshot shows the page). To update the saved login send: log into ${name} user <x> password <y>.`;
      await refs.telegram?.sendToOwner?.(msg);
      if (out?.loggedIn && task && refs.agent) {
        const owner = config.telegramOwnerIds?.[0];
        const runTask = async () => { try { const reply = await refs.agent.run({ conversationId: `telegram:${owner}`, text: `${task} (I am already logged in to ${name} in the browser.)` }); await refs.telegram?.sendToOwner?.(reply); } catch { /* the owner can ask again */ } };
        await (refs.telegram?.runInOwnerChat ? refs.telegram.runInOwnerChat(runTask) : runTask());
      }
      // When it did not clearly work, show what the browser is looking at so the owner can see why.
      if (!out?.loggedIn && out?.needs !== '2fa' && liveview && refs.telegram?.sendPhotoToOwner) {
        const shot = await liveview.screen().catch(() => null);
        if (shot) await refs.telegram.sendPhotoToOwner({ data: shot.data, filename: 'login.png', caption: `Where ${name} stands now.` }).catch(() => {});
      }
    }
    const loginIntent = async (text, chatId) => {
      const parsed = parseLoginIntent(text);
      if (!parsed) return null;
      const site = credChat.siteOf(parsed.site); const name = site.split('.')[0].replace(/[^a-z0-9._-]/g, '');
      const task = parsed.task;
      if (secrets?.has?.(name)) { loginAndReport(name, task).catch(() => {}); return { handled: true, reply: `Logging in to ${name}. Give me a moment.`, deleteInbound: false }; }
      return credChat.startAccount(chatId, site, task);
    };
    // Plain-language approval switch. Only the owner's own chat message can reach this (it runs before the model), so web pages and mail cannot flip it.
    const approvalIntent = async text => {
      const t = String(text ?? '').trim().replace(/[.!\s]+$/, '');
      if (!t || t.startsWith('/') || t.length > 140) return null;
      // A card is waiting: a typed answer must never be read as anything else.
      const waiting = approvals.pending?.() ?? [];
      if (waiting.length && /^(?:no|nope|nah|cancel|deny|stop|don'?t(?: send)?(?: it)?|do not send(?: it)?)$/i.test(t)) {
        for (const card of waiting) approvals.resolve(card.id, 'denied', { by: 'typed reply' });
        return { handled: true, reply: 'Okay, I will not do that.', deleteInbound: false };
      }
      if (waiting.length && /^(?:yes|yep|yeah|ok|okay|sure|approve|send|send it|do it|go ahead)$/i.test(t)) return { handled: true, reply: 'Tap Approve on the card above and I will do it.', deleteInbound: false };
      // Changing the mode takes a whole message about approvals, so "don't ask Sam, just email him" stays an ordinary request.
      const what = '(?:approvals?|permissions?|confirmations?)';
      const lead = '^(?:(?:hey|ok|okay|please|pls)[,\\s]+)*(?:(?:can|could) you\\s+)?';
      const tail = '(?:\\s+(?:please|now|anymore|from now on|for me|completely|entirely|mode))*$';
      const is = body => new RegExp(`${lead}(?:${body})${tail}`, 'i').test(t);
      let next = null;
      if (is(`(?:turn|switch|shut) off (?:all |the )?${what}|(?:turn|switch|shut) (?:all |the )?${what} off|(?:set|put) ${what} (?:to )?off|disable (?:all |the )?${what}|${what} off|(?:stop|quit) (?:asking(?: me)?|sending(?: me)?)(?: for)? ${what}|stop asking(?: me)?(?: for)?(?: ok| permission)?|no more ${what}|(?:don'?t|do not|never) (?:ask(?: me)?(?: for)?|need) (?:my )?${what}|(?:go )?unrestricted mode|no ${what} mode`)) next = 'none';
      else if (is(`(?:turn|switch) (?:on (?:the )?${what}|(?:the )?${what} (?:back )?on)|(?:set|put) ${what} (?:back )?on|require ${what}|ask me (?:first|before(?: (?:you )?(?:do anything|send(?:ing)?(?: anything)?))?)`)) next = approvals.mode() === 'none' ? 'minimal' : null;
      if (!next) return null;
      await approvals.setMode(next); await store.audit({ type: 'approval_mode_changed', status: next, name: 'chat' }).catch(() => {});
      return { handled: true, reply: next === 'none' ? 'Done. I will not ask for approval for anything now. Say "ask me first" to bring it back.' : 'Okay, I will only ask before I send messages or email, post, upload files or spend money.', deleteInbound: false };
    };
    refs.approvalIntent = approvalIntent;
    const files = createFiles({ dir: path.join(config.workspaceDir, 'files'), store, sendDocument: args => refs.telegram?.sendDocumentToOwner?.(args) });
    const fileIntent = async (text, conversationId = `telegram:${config.telegramOwnerIds?.[0] ?? 'owner'}`) => {
      const reply = await files(text, conversationId);
      return reply ? { handled: true, reply, deleteInbound: false } : null;
    };
    // The time, the date and the calendar are read in code; a small model would make them up.
    const quickIntent = async text => {
      const zone = config.timezone || 'UTC';
      const say = reply => ({ handled: true, reply, deleteInbound: false });
      if (parseHelpQuestion(text)) return say(answerHelp({ mail: Boolean(live.mail?.configured || secrets?.has?.('gmail')), calendar: Boolean(live.calendar?.configured) }));
      const clock = parseClockQuestion(text);
      if (clock) return say(answerClock(clock, { timezone: zone }));
      const free = parseFreeTime(text);
      if (free) {
        try { return say(await answerFreeTime(free, { calendar: live.calendar, timezone: zone })); }
        catch (e) { return say(`I could not read your calendar just now (${String(e?.message ?? e).slice(0, 100)}).`); }
      }
      const range = parseCalendarQuestion(text);
      if (!range) return null;
      try { return say(await answerCalendar(range, { calendar: live.calendar, timezone: zone })); }
      catch (e) { return say(`I could not read your calendar just now (${String(e?.message ?? e).slice(0, 100)}).`); }
    };
    // "check my email" when mail is only reachable through the saved Gmail login: fetch the inbox in code (small models do not pick the tool),
    // summarize it, and send the answer from the background so a Google code prompt can still be answered meanwhile.
    // Start background work a moment later so the instant "On it" reply always lands first.
    const later = fn => { setTimeout(() => { Promise.resolve().then(fn).catch(() => {}); }, 1200); };
    const mailIntent = async text => {
      const t = String(text ?? '').trim();
      if (!t || t.startsWith('/') || t.length > 140) return null;
      // "my slack inbox" is that site's, not the mailbox.
      if (/\b(?:linkedin|instagram|facebook|twitter|reddit|discord|github|tiktok|twitch|canvas|handshake|pinterest|slack)\s+(?:notifications|messages|dms|inbox|feed)\b/i.test(t)) return null;
      const NAME = '((?!(?:my|the|a|an|that|this|today|yesterday)\\b)[A-Za-z0-9._@-]{2,40}(?:\\s+(?-i:[A-Z])[\\w\'-]+){0,2})';
      const pick = source => new RegExp(source.replace('NAME', NAME.replace('(?-i:[A-Z])', '[A-Z]')), 'i').exec(t)?.[1];
      // Capitalized words after the first are part of the same name ("Mary Jane").
      const whole = name => { if (!name) return name; const [first, ...more] = name.split(/\s+/); const kept = []; for (const w of more) { if (!/^[A-Z]/.test(w)) break; kept.push(w); } return [first, ...kept].join(' '); };
      const readFrom = whole(pick('^(?:please\\s+)?(?:read|open|show)(?:\\s+me)?(?:\\s+the)?(?:\\s+(?:latest|newest|last|first))?(?:\\s+(?:one|e-?mail|mail|message))?\\s+(?:from|by)\\s+(?:(?:my|the)\\s+)?NAME'));
      // Talk about email that asks for nothing to be read.
      if (!readFrom && (/^(?:i|my|how)\b|\b(?:email me|would email|will email|emailed me that|signature|address)\b/i.test(t) || !/\b(?:summari[sz]e|go through|open|check|show|read|any|anything|new|unread|latest|recent|inbox|from|what|did|search|find|see|got|list)\b/i.test(t))) return null;
      if (!readFrom && (!/\b(e-?mails?|inbox|gmail|new mail|my mail|check mail)\b/i.test(t) || /\b(send|write|draft|reply|forward|delete|connect|set ?up|disconnect|remove)\b/i.test(t))) return null;
      const from = readFrom ?? whole(pick('\\bfrom\\s+(?:(?:my|the|a|an|that|this)\\s+)?NAME') ?? pick('\\b(?:what did|did)\\s+NAME\\s+(?:e-?mail|send|write|say)'));
      const topic = !from ? /\b(?:about|regarding|re:|search (?:my )?(?:e-?mail|inbox|mail) for)\s+([A-Za-z0-9 ._'-]{3,60}?)\s*[?.!]*$/i.exec(t)?.[1] : '';
      const since = /\btoday\b/i.test(t) ? 'newer_than:1d' : /\byesterday\b/i.test(t) ? 'newer_than:2d' : /\b(?:this|last) week\b/i.test(t) ? 'newer_than:7d' : '';
      const query = [from ? (/\s/.test(from) ? `from:(${from})` : `from:${from}`) : topic ? topic : /\bunread\b/i.test(t) ? 'is:unread' : '', since].filter(Boolean).join(' ');
      if (readFrom && live.mail?.configured) {
        later(async () => {
          let full;
          try { const [m] = await live.mail.search({ query, limit: 1 }); if (!m) { await refs.telegram?.sendToOwner?.(`I found no mail from ${readFrom}.`); return; } full = await live.mail.read(m.id ? { id: m.id } : { uid: m.uid }); }
          catch (e) { await refs.telegram?.sendToOwner?.(`I could not open that (${String(e?.message ?? e).slice(0, 100)}).`); return; }
          const h = full.headers ?? {}; const body = String(full.text ?? '').slice(0, 3500);
          const summary = await classify(`Summarize this email for the owner in at most 4 short plain-text lines. Say what it wants from them, if anything. Do not invent details.\n\nFrom: ${h.from}\nSubject: ${h.subject}\n\n${body}`);
          await refs.telegram?.sendToOwner?.(`From: ${String(h.from ?? '').slice(0, 80)}\nSubject: ${String(h.subject ?? '').slice(0, 100)}\n\n${summary.trim() || body.slice(0, 700)}`);
        });
        return { handled: true, reply: 'Opening it.', deleteInbound: false };
      }
      if (live.mail?.configured) {
        later(async () => {
          let msgs;
          try { msgs = query ? await live.mail.search({ query, limit: 10 }) : await live.mail.listRecent({ limit: 10 }); } catch (e) { await refs.telegram?.sendToOwner?.(`I could not read your mail just now (${String(e?.message ?? e).slice(0, 100)}).`); return; }
          if (!msgs?.length) { await refs.telegram?.sendToOwner?.(query === 'is:unread' ? 'No unread mail.' : query ? `I found no mail ${/^from:/.test(query) ? `from ${query.slice(5)}` : `about "${query}"`}.` : 'Your inbox is empty.'); return; }
          const who = f => String(f ?? '').replace(/<[^>]*>/g, '').replace(/["']/g, '').trim() || String(f ?? '').slice(0, 40);
          const unread = msgs.filter(m => m.unread).length;
          const body = msgs.slice(0, 8).map(m => `${m.unread ? '* ' : '  '}${who(m.from).slice(0, 28)}: ${String(m.subject ?? '').slice(0, 70)}`).join('\n');
          await refs.telegram?.sendToOwner?.(`${query ? `Mail matching ${query}` : 'Your latest mail'} (${unread} unread, * = unread):\n${body}\n\nSay "read the one from <sender>" for the full message.`);
        });
        return { handled: true, reply: 'On it, checking your inbox.', deleteInbound: false };
      }
      if (!secrets?.has?.('gmail')) return { handled: true, reply: 'Your mail is not connected yet. Send /connect gmail to set it up.', deleteInbound: false };
      later(async () => {
        let out;
        try { out = await tools.execute('web_mail_inbox', query ? { query } : {}, { conversationId: 'mail-check' }); } catch (e) { out = { error: String(e?.message ?? e) }; }
        const page = typeof out?.inbox === 'string' ? out.inbox : '';
        if (!page) { await refs.telegram?.sendToOwner?.(out?.needs === '2fa' ? 'Google still wants a verification code. Say "check my email" again and I will ask for it.' : 'Google blocks automated browsers from signing in with a normal password, so that will not work for Gmail. The fix takes a minute: open myaccount.google.com/apppasswords (2-Step Verification must be on), create one called Abliteragent, then text me /connect gmail and send your address and the 16 letters.'); return; }
        const summary = await classify(`You are texting the owner a short summary of their Gmail inbox page below${query ? ` (search: ${query})` : ''}. Plain text only, no markdown or symbols. At most 6 lines: sender and subject, newest first, and say how many look unread or important. Do not invent anything.\n\nPAGE:\n${page.slice(0, 3500)}`);
        await refs.telegram?.sendToOwner?.(summary.trim() || page.slice(0, 900));
      });
      return { handled: true, reply: 'On it, checking your inbox. Give me a minute.', deleteInbound: false };
    };
    refs.mailIntent = mailIntent;
    // Writing email from chat, with its follow-ups. Sends go through the normal tool path, so the approval card still appears.
    const composer = createMailComposer({
      mail: () => live.mail, store, later, testContact: config.testContact,
      say: text => refs.telegram?.sendToOwner?.(text),
      write: prompt => classify(prompt, { maxTokens: 900, maxChars: 6000, temperature: 0.6 }),
      send: async args => { try { return await tools.execute('mail_send', args, { conversationId: `telegram:${config.telegramOwnerIds?.[0] ?? 'owner'}` }); } catch (e) { return { error: String(e?.message ?? e) }; } },
    });
    const mailSendIntent = text => composer.handle(text);
    // "remember that ..." is saved in code, so it does not depend on the model choosing the memory tool.
    const rememberIntent = async text => {
      const fact = /^(?:please\s+)?remember\s+that\s+([\s\S]{3,300})$/i.exec(String(text ?? '').trim())?.[1];
      if (!fact) return null;
      if (looksSecret(fact)) return { handled: true, reply: 'I do not keep passwords, codes or card numbers in memory, and I deleted your message. For a login, send /addaccount and the site name so it goes in the encrypted vault.', deleteInbound: true };
      await store.setMemory(`note_${Date.now()}`, fact.trim());
      return { handled: true, reply: 'Got it, I will remember that.', deleteInbound: false };
    };
    refs.mailSendIntent = mailSendIntent;
    const screenIntent = async text => {
      if (!parseScreenRequest(text) || !refs.sendScreen) return null;
      const problem = await refs.sendScreen();
      return { handled: true, reply: problem || 'That is my screen. If it is black, nothing is open right now.', deleteInbound: false };
    };
    let lastSearch = '';
    // Lookups answer in the background: "Looking." first, then what the page actually says.
    const lookupIntent = async text => {
      const request = parseLookup(text);
      if (!request || !tools?.execute) return null;
      if (request.kind === 'search') { request.query = resolveQuery(request.query, lastSearch); lastSearch = request.query; }
      const zone = config.timezone || 'UTC';
      const conversationId = `telegram:${config.telegramOwnerIds?.[0] ?? 'owner'}`;
      const place = String(await Promise.resolve(store.getMemory?.('my_city')).catch(() => '') || '');
      later(async () => {
        let out;
        try { out = await answerLookup(request, { tools, classify, conversationId, place, today: new Intl.DateTimeFormat('en-US', { timeZone: zone, dateStyle: 'full' }).format(new Date()) }); }
        catch (e) { out = `I tried to look that up and could not: ${String(e?.message ?? e).slice(0, 120)}.`; }
        await refs.telegram?.sendToOwner?.(out);
      });
      return { handled: true, reply: 'Looking it up.', deleteInbound: false };
    };
    // "/model gemma", "which model are you": switch local models from chat.
    const models = createModelSwitch({ config, fetchImpl });
    models.restore().catch(() => {});
    const modelIntent = async text => {
      const cmd = parseModelCommand(text, models.presets);
      if (!cmd) return null;
      const say = reply => ({ handled: true, reply, deleteInbound: false });
      try {
        if (cmd.action === 'list') return say(await models.list());
        if (cmd.action === 'use') {
          later(async () => { let out; try { out = await models.switchTo(cmd.name); } catch (e) { out = `I could not reach the model server: ${String(e?.message ?? e).slice(0, 100)}`; } await refs.telegram?.sendToOwner?.(out); });
          return say(`Loading ${cmd.name}, this can take a minute.`);
        }
        if (cmd.action === 'speed') {
          later(async () => { let out; try { out = await models.measure(config.modelName); } catch (e) { out = `I could not reach the model server: ${String(e?.message ?? e).slice(0, 100)}`; } await refs.telegram?.sendToOwner?.(out); });
          return say(`Timing ${config.modelName}.`);
        }
        later(async () => {
          try { const tag = await models.pull(cmd.name); await refs.telegram?.sendToOwner?.(`Downloaded ${tag}. ${await models.switchTo(tag)}`); }
          catch (e) { await refs.telegram?.sendToOwner?.(`I could not download ${cmd.name}: ${String(e?.message ?? e).slice(0, 120)}`); }
        });
        return say(`Downloading ${cmd.name}. Models are a few GB, so this takes a while. I will tell you when it is ready.`);
      } catch (e) { return say(`I could not reach the model server: ${String(e?.message ?? e).slice(0, 100)}`); }
    };
    // The other texting channels get the in-code answers too: clock, calendar, "remember that" and lookups, in one reply.
    // Approvals, logins and saved passwords stay on Telegram, which can delete a message.
    refs.direct = async (text, conversationId) => {
      const simple = (await fileIntent(text, conversationId)) ?? (await quickIntent(text)) ?? (await rememberIntent(text));
      if (simple) return simple.reply;
      const request = tools?.execute ? parseLookup(text) : null;
      if (!request) return null;
      const place = String(await Promise.resolve(store.getMemory?.('my_city')).catch(() => '') || '');
      try { return await answerLookup(request, { tools, classify, conversationId, place, today: new Intl.DateTimeFormat('en-US', { timeZone: config.timezone || 'UTC', dateStyle: 'full' }).format(new Date()) }); }
      catch (e) { return `I tried to look that up and could not: ${String(e?.message ?? e).slice(0, 120)}.`; }
    };
    telegram?.setInterceptor?.(async args => (credChat.active(String(args?.chatId ?? 'owner')) ? null : (await approvalIntent(args?.text)) ?? (await fileIntent(args?.text)) ?? (await quickIntent(args?.text)) ?? (await screenIntent(args?.text)) ?? (await modelIntent(args?.text)) ?? (await mailSendIntent(args?.text)) ?? (await rememberIntent(args?.text)) ?? (await mailIntent(args?.text)) ?? (await lookupIntent(args?.text)) ?? (await loginIntent(args?.text, String(args?.chatId ?? 'owner')))) ?? credChat.intercept({ ...args, chatId: String(args?.chatId ?? 'owner') }), chatId => credChat.active(String(chatId ?? 'owner')));
    telegram?.setMediaHandler?.(async ({ kind, data, mime, filename, caption }) => {
      if ((kind === 'voice' || kind === 'audio') && voice.configured) {
        const { text } = await voice.transcribe({ data, mime, filename });
        return text ? `${caption ? `${caption}\n` : ''}(voice note) ${text}` : null;
      }
      if (kind === 'voice' || kind === 'audio') return 'I sent a voice note, but voice notes are not set up on this computer. Tell me that in one short sentence.';
      const dir = path.join(config.workspaceDir, 'inbox'); await mkdir(dir, { recursive: true });
      const name = `${Date.now()}-${safeName(filename || `${kind}.bin`)}`;
      await writeFile(path.join(dir, name), data, { mode: 0o600 });
      return `${caption || `I sent you a ${kind}.`}\n(The ${kind} was saved in your workspace at inbox/${name}.)`;
    });
    telegram?.registerCommand?.('mode', async args => {
      const wanted = String(args || '').trim().toLowerCase();
      if (!wanted) return `Approval mode is "${approvals.mode()}". Use /mode minimal, /mode none (never ask), /mode sensitive or /mode all.`;
      try { await approvals.setMode(wanted); return `Approval mode is now "${wanted}".`; } catch { return 'Use /mode minimal, /mode none, /mode sensitive or /mode all.'; }
    });
    telegram?.registerCommand?.('reset', async () => { for (const id of (config.telegramOwnerIds ?? [])) await store.clearMessages?.(`telegram:${id}`); return 'Okay, I cleared our chat history. Fresh start.'; });
    if (telegram?.replacePhoto) liveFeed = createLiveFeed({ screen: async () => (liveview ? liveview.screen() : null), send: telegram.sendReplaceablePhoto, edit: telegram.replacePhoto });
    telegram?.registerCommand?.('live', async args => {
      if (!liveview || !liveFeed) return 'Live view is not available.';
      if (/^(stop|off|end)$/i.test(String(args || '').trim())) return (await liveFeed.stop()) ? '' : 'The live view is not running.';
      return liveFeed.start();
    });
    const sendScreen = async () => {
      if (!liveview || !telegram.sendPhotoToOwner) return 'Live view is not available.';
      const shot = await liveview.screen();
      if (!shot) return 'The sandbox desktop is not reachable right now.';
      return (await telegram.sendPhotoToOwner({ data: shot.data, filename: 'screen.png', caption: 'The sandbox desktop right now.' })) ? '' : 'I could not send the screenshot.';
    };
    refs.sendScreen = sendScreen;
    telegram?.registerCommand?.('screen', sendScreen);
    telegram?.registerCommand?.('status', async () => {
      const p = proactive?.status?.() ?? {}; const g = goals?.status?.() ?? {};
      const gs = googleAuth?.status?.() ?? {};
      const viaGoogle = gs.authorized === true;
      const calOk = calendar?.configured || (viaGoogle && (gs.scopes ?? []).some(x => /calendar/.test(x)));
      const last = Number(p.lastTickAt) ? new Date(Number(p.lastTickAt)).toLocaleString() : 'never';
      return `Mode: approvals ${approvals.mode()}, proactive ${config.proactiveMode}. Goals active: ${g.goals ?? 0}. Pending approvals: ${approvals.pending().length}. Mail: ${mail?.configured ? `connected${viaGoogle ? ' (Google)' : ''}` : 'not set up'}. Calendar: ${calOk ? `connected${viaGoogle && !calendar?.configured ? ' (Google)' : ''}` : 'not set up'}. Last proactive run: ${last}.`;
    });
    telegram?.registerCommand?.('forget', async args => {
      const key = String(args || '').trim();
      if (!key) {
        const rows = (await Promise.resolve(store.listMemory?.()).catch(() => [])) ?? [];
        return rows.length ? `What I remember:\n${rows.slice(-20).map(r => `${r.key}: ${String(r.value).slice(0, 80)}`).join('\n')}\n\nSend /forget and the name before the colon to delete one.` : 'I have nothing saved about you.';
      }
      try { const r = await tools.execute('memory_forget', { key }, { conversationId: 'telegram' }); return r?.forgotten === false ? `I had nothing saved under "${key}".` : `Forgot "${key}".`; } catch { return 'I could not forget that.'; }
    });
  }

  // Google test-mode sign-ins lapse after about a week. When that happens, send the owner a fresh one-tap link (at most every 6 hours).
  let lastReauthNudge = 0;
  async function reauthNudge() {
    if (!live.mail?.status?.().needsReauth || Date.now() - lastReauthNudge < 6 * 3600 * 1000 || !googleAuth?.begin) return;
    lastReauthNudge = Date.now();
    try { const { url } = googleAuth.begin(); await refs.telegram?.sendToOwner?.('Google signed me out of your Gmail (this happens about weekly). Tap to sign back in.', { link: { label: 'Sign in with Google', url } }); } catch { /* try again next window */ }
  }
  async function tick() {
    await Promise.allSettled([goals?.tick?.(), proactive?.tick?.(), reauthNudge()]);
  }
  const json = async (req, h) => { try { return JSON.parse(await h.readBody(req, 4000)); } catch { return undefined; } };

  // Returns true when the request was handled.
  async function handleApi(req, url, res, h) {
    const { send } = h; const p = url.pathname;
    if (req.method === 'GET' && p === '/api/live/screen') {
      if (!liveview) return send(res, 404, { error: 'Live view is off' }), true;
      const shot = await liveview.screen().catch(() => null);
      if (!shot) return send(res, 503, { error: 'The sandbox desktop is not reachable' }), true;
      return send(res, 200, shot.data, shot.contentType || 'image/png', { 'X-Taken-At': String(shot.takenAt ?? Date.now()) }), true;
    }
    if (req.method === 'GET' && p === '/api/live/page') {
      if (!liveview) return send(res, 404, { error: 'Live view is off' }), true;
      return send(res, 200, (await liveview.page().catch(() => null)) ?? { idle: true, url: '', text: '' }), true;
    }
    if (req.method === 'GET' && p === '/api/live/activity') {
      if (!liveview) return send(res, 404, { error: 'Live view is off' }), true;
      const since = url.searchParams.get('since') ?? undefined;
      return send(res, 200, { events: await liveview.activity({ since, limit: 60 }) }), true;
    }
    if (req.method === 'GET' && p === '/api/chat/history') {
      const raw = await store.getMessages('console').catch(() => []);
      const messages = raw.filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim()).slice(-60).map(m => ({ role: m.role, content: m.content.slice(0, 8000), ...(m.at ? { at: m.at } : {}) }));
      return send(res, 200, { messages }), true;
    }
    // Test harness (off unless ENABLE_TEST_ROUTES=true): plays an owner message through the same agent and Telegram delivery path.
    if (req.method === 'POST' && p === '/api/test/telegram-message' && process.env.ENABLE_TEST_ROUTES === 'true') {
      const body = await json(req, h);
      const owner = config.telegramOwnerIds?.[0];
      if (!body || typeof body.text !== 'string' || !body.text.trim() || !owner || !refs.agent || !refs.telegram) return send(res, 400, { error: 'Provide {text}; Telegram and an owner id must be configured' }), true;
      await refs.telegram.sendToOwner?.(`(test message) ${body.text.slice(0, 500)}`);
      const handled = (await refs.approvalIntent?.(body.text)) ?? await refs.credChat?.intercept({ text: body.text, chatId: String(owner) });
      if (handled?.handled) { const ok = await refs.telegram.sendToOwner?.(handled.reply); return send(res, 200, { reply: handled.reply, delivered: Boolean(ok), intercepted: true }), true; }
      const reply = await refs.agent.run({ conversationId: `telegram:${owner}`, text: body.text.slice(0, 4000) });
      const delivered = await refs.telegram.sendToOwner?.(reply);
      return send(res, 200, { reply, delivered: Boolean(delivered) }), true;
    }
    if (req.method === 'GET' && p === '/api/approvals') return send(res, 200, { pending: approvals.pending(), mode: approvals.mode(), status: approvals.status() }), true;
    if (req.method === 'POST' && p === '/api/approvals/resolve') {
      const body = await json(req, h);
      if (!body || typeof body.id !== 'string' || !['approved', 'denied'].includes(body.decision)) return send(res, 400, { error: 'Provide {id, decision: approved|denied}' }), true;
      return send(res, 200, await approvals.resolve(body.id, body.decision, { by: 'dashboard' })), true;
    }
    if (req.method === 'POST' && p === '/api/settings/approval-mode') {
      const body = await json(req, h);
      if (!body || !['minimal', 'sensitive', 'none', 'all'].includes(body.mode)) return send(res, 400, { error: 'Provide {mode: minimal|sensitive|none|all}' }), true;
      await approvals.setMode(body.mode); await store.audit({ type: 'approval_mode_changed', status: body.mode, name: 'dashboard' }).catch(() => {});
      return send(res, 200, { mode: approvals.mode() }), true;
    }
    if (req.method === 'GET' && p === '/api/proactive/status') return send(res, 200, { mode: config.proactiveMode, quietHours: config.quietHours, briefingTime: config.briefingTime, ...(proactive?.status?.() ?? {}), mail: Boolean(mail?.configured), calendar: Boolean(calendar?.configured), notifications: notifier?.status?.() }), true;
    if (req.method === 'GET' && p === '/api/goals') return send(res, 200, { goals: goals?.list?.() ?? [], status: goals?.status?.() }), true;
    return false;
  }

  return {
    approvals, extraConnectors, attach, tick, handleApi, voice,
    direct: async (text, conversationId) => {
      const reply = await refs.direct?.(text, conversationId);
      if (typeof reply !== 'string' || !reply) return null;
      for (const [role, content] of [['user', text], ['assistant', reply]]) await store.appendMessage?.(conversationId, { role, content });
      return reply;
    },
    start() { goals?.start?.(); proactive?.start?.(); },
    stop() { liveFeed?.stop(); goals?.stop?.(); proactive?.stop?.(); try { live.mail?.close?.(); } catch { /* ignore */ } },
    status: () => ({ problems: [...problems], mail: live.mail?.status?.() ?? null, calendar: live.calendar?.status?.() ?? null, vault: secrets ? { configured: secrets.configured !== false } : null, approvals: approvals.status(), proactive: proactive?.status?.() ?? null, goals: goals?.status?.() ?? null, voice: { configured: voice.configured } }),
  };
}

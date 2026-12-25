// "Password center" over chat. The owner texts /addaccount, /connect gmail etc.; this module collects the details step by step,
// stores them in the encrypted vault and asks Telegram to delete the owner's message. It runs BEFORE the model, so the model never sees a password.
import { loginUrl } from './login-pages.js';
const TTL_MS = 10 * 60 * 1000;
const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const cleanText = (v, max = 300) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
const normName = v => cleanText(v, 60).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

export function createCredentialsChat({ secrets, googleAuth, onLogin, send, webLogin, testMailLogin, onMailConnected, onCalendarConnected, onSecretsChanged, now = Date.now } = {}) {
  const flows = new Map(); // chatId -> { kind, step, data, expires }
  const waiters = new Map(); // chatId -> { resolve, timer }: a tool is waiting for one private reply (a 2FA code)
  const ok = (reply, deleteInbound = false) => ({ handled: true, reply, deleteInbound });
  const help = 'I can keep your logins in an encrypted vault and use them when you ask me to do things. Send /addaccount <name> to save one (for example /addaccount netflix), /connect gmail to give me your mail, /connect calendar for your calendar, /accounts to see what I have, or /removeaccount <name>. I delete your message right after I read a password.';

  function ready() {
    if (!secrets) return 'The password vault is not available in this install.';
    if (secrets.configured === false) return 'The vault has no encryption key yet. Run npm run go on your computer once, then try again.';
    return null;
  }

  async function start(kind, text, chatId) {
    const problem = ready(); if (problem) return ok(problem);
    if (kind === 'account') {
      const name = normName(text);
      if (!NAME.test(name)) return ok('Give it a short name, like /addaccount netflix.');
      if (/^(gmail|google|googlemail|mail|email|e-mail|calendar)$/.test(name)) return ok('For your Gmail and Google Calendar, send /connect gmail and /connect calendar instead. To use a Gmail app password, so your real password never has to be stored, send /connect gmail password. If you want me to sign into Google in the browser, save it under another name, like /addaccount google-login.');
      flows.set(chatId, { kind, step: 'site', data: { name }, expires: now() + TTL_MS });
      return ok(`Okay, saving "${name}". What is the site address? (for example netflix.com, or say skip)`);
    }
    // An app password is the quick way. Google sign-in needs the owner's own OAuth client, so it is used only if one is already set up or they ask for it.
    if (kind === 'gmail' && googleAuth?.status && !/password|app ?pass/i.test(text) && (/google\b|oauth|sign.?in/i.test(text) || googleAuth.status().configured)) return startGoogle(chatId);
    if (kind === 'gmail') {
      flows.set(chatId, { kind, step: 'gmail-user', data: {}, expires: now() + TTL_MS });
      return ok('This takes about two minutes.\n1. Turn on 2-Step Verification: myaccount.google.com/signinoptions/two-step-verification\n2. Make an app password: myaccount.google.com/apppasswords\n3. Send me your Gmail address, then the 16 letters.\nI delete the password message right after. (/cancel to stop. To use "Sign in with Google" instead, send /connect gmail google.)');
    }
    flows.set(chatId, { kind: 'calendar', step: 'cal-url', data: {}, expires: now() + TTL_MS });
    return ok('Open Google Calendar > Settings > your calendar > Integrate calendar and copy the "Secret address in iCal format". Paste it here. I delete your message right away. (/cancel to stop)');
  }

  // Sign in with Google (OAuth): the owner just taps Allow on Google's own page. Google needs an OAuth client once per install.
  const GOOGLE_SETUP = 'To sign in with Google I need a free Google OAuth client. You make it once (about 3 minutes, easiest on a computer):\n1. console.cloud.google.com: create a project and enable the Gmail API (and the Calendar API).\n2. Google Auth Platform: set it up as External, add your own Gmail as a test user, and set publishing to In production so the sign-in does not expire after 7 days.\n3. Clients: create one of type Desktop app.\n4. Paste the Client ID here (it ends in .apps.googleusercontent.com). I will ask for the secret next.\nFull steps are in docs/GOOGLE_OAUTH.md. (/cancel to stop)';
  function googleLink(chatId) {
    const { url } = googleAuth.begin();
    flows.set(chatId, { kind: 'gmail', step: 'google-paste', data: {}, expires: now() + 6 * 60 * 1000 });
    return { text: 'Tap the button and choose Allow on Google\'s page. On the computer running me it finishes by itself and I will message you. If you open it on your phone, the last page will say it cannot connect: that is normal, copy the whole address from the address bar and paste it here.', link: { label: 'Sign in with Google', url } };
  }
  const withLink = (g, prefix = '') => ({ ...ok(prefix + g.text, !!prefix), link: g.link });
  async function startGoogle(chatId) {
    const g = googleAuth.status();
    if (g.authorized) return ok('Gmail is already connected through Google. Say "check my email" any time.');
    if (!g.configured) { flows.set(chatId, { kind: 'gmail', step: 'google-id', data: {}, expires: now() + TTL_MS }); return ok(GOOGLE_SETUP); }
    try { return withLink(googleLink(chatId)); } catch { return ok('I could not start the Google sign-in. Try /connect gmail again.'); }
  }

  const siteOf = v => String(v ?? '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[\/?#].*$/, '').replace(/[^a-z0-9.-]/g, '').replace(/^\.+|\.+$/g, '');
  const SKIP_SITE = /^(is|log|sign|back|my|me|in|into|to|on|at|the|a|an|it|there|here|gmail|google|mail|email|inbox|calendar|again|now|please|account)$/i;
  // "log into netflix, username bob@x.com password hunter22" in ONE message: save it, delete the message, sign in.
  async function quickAccount(text, chatId) {
    const t = String(text).trim();
    if (t.length > 300 || t.startsWith('/')) return null;
    const verb = /\b(?:log ?(?:me )?(?:back )?in(?:to)?|sign ?(?:me )?(?:back )?in(?:to)?|login|add|save)\b/i;
    const pwAt = /(?:^|[\s,;])(?:pass(?:word)?|pwd|pw)(?:\s+is\b|\s*[:=])?\s+/i.exec(t);
    if (!pwAt || !verb.test(t)) return null;
    // The message has to be asking for a login: "add a reminder that the password is changing" is not.
    const asking = /^(?:(?:hey|ok|okay|please|pls|can you|could you)[,\s]+)*(?:log|sign|login|add|save)\b/i.test(t) || /\b(?:log ?in|account) is\b|\buser(?:name)?\b/i.test(t);
    if (!asking || /\b(?:remind(?:er)?|draft)\b/i.test(t)) return null;
    const user = /(?:^|[\s,;])(?:user(?:name)?\s*(?:is\b|:|=)?|e-?mail\s*(?:is\b|:|=))\s*([^\s,;]+)/i.exec(t)?.[1] ?? /([^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+)/.exec(t)?.[1];
    if (!user || /^pass/i.test(user)) return null;
    // From here the message holds a password: it is never passed on to the model.
    const pw = t.slice(pwAt.index + pwAt[0].length).trim();
    const siteWord = /\bmy\s+([a-z0-9][a-z0-9.-]*)\s+(?:log ?in|account)\s+is\b/i.exec(t)?.[1]
      ?? /\b(?:log ?(?:me )?(?:back )?in(?:to)?|sign ?(?:me )?(?:back )?in(?:to)?|login|add|save)\b(?:\s+(?:to|into|on|at|for))?\s+(?:my\s+)?(?:https?:\/\/)?([a-z0-9][a-z0-9./-]*)(?=\s*(?:$|[,;:]|with\b|using\b|account\b|log ?in\b|user|e-?mail|pass|pwd|pw\b|\S+@))/i.exec(t)?.[1];
    if (!siteWord || SKIP_SITE.test(siteWord) || !pw || /\s/.test(pw)) return ok('I deleted that because it had a password in it, but I could not tell the site and password apart. Send /addaccount <site>, for example /addaccount netflix, and I will ask for each part.', true);
    const m = [null, siteWord];
    const problem = ready(); if (problem) return ok(problem, true);
    const site = siteOf(m[1]); const name = normName(site.split('.')[0]);
    if (!NAME.test(name)) return null;
    const path = /\//.test(m[1]) ? m[1].replace(/^https?:\/\/[^/]+/i, '').replace(/^[^/]*/, '').replace(/[?#].*$/, '') : '';
    try {
      // Updating a saved login keeps its address, trusted hosts and authenticator key.
      const old = secrets.has?.(name) ? secrets.use(name) : null;
      await secrets.set(name, { username: user.replace(/[,;]$/, ''), password: pw.replace(/[,;]$/, '').slice(0, 400), url: old?.url && !site.includes('.') && !path ? old.url : path ? `https://${site.includes('.') ? site : site + '.com'}${path}` : loginUrl(site.includes('.') ? site : `${site}.com`), ...(old?.totpSecret ? { totpSecret: old.totpSecret } : {}), ...(old?.hosts?.length ? { hosts: old.hosts } : {}) });
    }
    catch (e) { return ok(`I could not save that: ${cleanText(e?.message, 120)}`, true); }
    onSecretsChanged?.(name);
    Promise.resolve().then(() => onLogin?.(name)).catch(() => {});
    return ok(`Saved ${name} and deleted your message. Signing in now. If it asks for a code I will message you here.`, true);
  }
  // Begin the save-a-login flow with the site already known (skips the name and address questions).
  function startAccount(chatId, rawSite, task) {
    const site = siteOf(rawSite); const name = normName(site.split('.')[0]);
    if (!NAME.test(name)) return null;
    flows.set(String(chatId), { kind: 'account', step: 'user', data: { name, task: task || '', site: site.includes('.') ? site : `${site}.com` }, expires: now() + TTL_MS });
    return ok(`I do not have a login for ${name} yet. What is the username or email? (You can send both at once: "user bob@x.com password hunter22".)`);
  }

  async function advance(flow, text, chatId) {
    const t = cleanText(text, 600);
    const done = () => flows.delete(chatId);
    switch (flow.step) {
      case 'site': flow.data.site = /^skip$/i.test(t) ? '' : t.replace(/^https?:\/\//i, '').replace(/[?#].*$/, '').replace(/\/+$/, ''); flow.step = 'user'; return ok('What is the username or email for it?');
      case 'user': {
        if (!t) return ok('I need a username or email.');
        const both = /^(?:user(?:name)?\s*[:=]?\s*)?(\S+)[\s,;]+(?:and\s+)?pass(?:word)?(?:\s+is\b|\s*[:=])?\s+(\S.*?)\s*$/i.exec(String(text));
        if (both) { flow.data.username = both[1].replace(/[,;]$/, ''); flow.step = 'pass'; return advance(flow, both[2], chatId); }
        flow.data.username = t; flow.step = 'pass'; return ok('And the password? I will delete your message as soon as I have it.');
      }
      case 'pass': if (!text) return ok('I need the password.', true); flow.data.password = String(text).slice(0, 400); flow.step = 'totp'; return ok('Saved that and deleted your message. Does it use an authenticator app? If so paste the setup key (the long code under the QR), or say skip.', true);
      case 'totp': {
        const seed = /^skip$|^no$|^none$/i.test(t) ? '' : t.replace(/\s+/g, '');
        const { name, site, username, password } = flow.data;
        try { await secrets.set(name, { username, password, ...(seed ? { totpSecret: seed } : {}), ...(site ? { url: loginUrl(site) } : {}) }); }
        catch (e) { done(); return ok(`I could not save that: ${cleanText(e?.message, 120)}`, !!seed); }
        done(); onSecretsChanged?.(name);
        Promise.resolve().then(() => onLogin?.(name, flow.data.task)).catch(() => {});
        return ok(`All set. "${name}" is saved${seed ? ' with its authenticator key' : ''}. Signing in now; next time just say "log into ${name}".`, !!seed);
      }
      case 'google-id': {
        if (!/^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(t)) return ok('That does not look like a Client ID. It ends in .apps.googleusercontent.com. Try again or /cancel.', true);
        flow.data.clientId = t; flow.step = 'google-secret';
        return ok('Got it. Now the Client secret (Google shows it next to the ID). I delete your message right after.', true);
      }
      case 'google-secret': {
        const secret = t.replace(/\s+/g, '');
        if (secret.length < 8 && !/^skip$/i.test(t)) return ok('That seems too short. Paste the Client secret, or /cancel.', true);
        try {
          await googleAuth.configure({ clientId: flow.data.clientId, clientSecret: /^skip$/i.test(t) ? '' : secret });
          await secrets.set('google-oauth', { username: flow.data.clientId, password: /^skip$/i.test(t) ? 'none' : secret });
        } catch (e) { done(); return ok(`I could not save that: ${cleanText(e?.message, 120)}`, true); }
        done();
        try { return withLink(googleLink(chatId), 'Saved, and I deleted your message. '); } catch { return ok('Saved, but I could not start the sign-in. Send /connect gmail.', true); }
      }
      case 'google-paste': {
        let u; try { u = new URL(t.replace(/^.*?(https?:\/\/\S+).*$/s, '$1')); } catch { return ok('Paste the whole address from the browser bar (it contains code=).', true); }
        try { await googleAuth.handleCallback({ code: u.searchParams.get('code') ?? undefined, state: u.searchParams.get('state') ?? undefined, error: u.searchParams.get('error') ?? undefined }); }
        catch (e) { done(); return ok(`Google did not accept that (${cleanText(e?.message, 100)}). Send /connect gmail to start again.`, true); }
        done(); return ok('Got it, finishing the sign-in.', true);
      }
      case 'gmail-user': {
        // People often send "address + password" in one message: take both, and delete it.
        const both = /([^\s@<>:]+@[^\s@<>]+\.[^\s@<>,;]+)[\s\S]*?[\s,;]pass(?:word)?(?:\s+is\b|\s*[:=]|\s)\s*(\S[\s\S]*)$/i.exec(String(text));
        if (both) { flow.data.user = both[1].replace(/[,;]$/, ''); flow.step = 'gmail-pass'; return advance(flow, both[2].trim(), chatId); }
        if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(t)) return ok('That does not look like an email address. Try again or /cancel.', /pass|@\S+\s+\S/i.test(String(text)));
        flow.data.user = t; flow.step = 'gmail-pass'; return ok('Now the 16-letter app password from myaccount.google.com/apppasswords (not your normal password). I delete your message right after.');
      }
      case 'gmail-pass': {
        const password = String(text).replace(/\s+/g, '');
        if (!/^[a-z]{16}$/.test(password) && password.length >= 4) {
          // A normal password: save it for the sandbox browser, sign in there, and report back in the background (a 2FA code may be needed).
          const user0 = flow.data.user;
          try { await secrets.set('gmail', { username: user0, password: String(text).slice(0, 400), url: 'https://accounts.google.com/', hosts: ['google.com'] }); } catch (e) { done(); return ok(`I could not save that: ${cleanText(e?.message, 120)}`, true); }
          done(); onSecretsChanged?.('gmail');
          if (typeof webLogin === 'function') {
            Promise.resolve().then(() => webLogin()).then(r => send?.(r?.inbox !== undefined ? 'Signed in to your Gmail. I can read your inbox now, try "check my email".' : r?.needs === '2fa' ? 'Google still wants a code. Say "check my email" and I will ask for it again.' : 'Google blocked that sign-in (it does not allow automated browsers with a normal password). Open myaccount.google.com/apppasswords, create an app password called Abliteragent, then text me /connect gmail and send your address and the 16 letters. Google always accepts that.'), () => send?.('I could not sign in just now. Say "check my email" to try again.'));
          }
          return ok('Got it and deleted your message. Signing in to Gmail in my browser now. If Google sends a code or asks you to tap approve on your phone, I will message you here.', true);
        }
        if (password.length < 8) return ok('That seems too short. Try again or /cancel.', true);
        const user = flow.data.user;
        let result = { ok: true };
        if (testMailLogin) { try { result = await testMailLogin({ host: 'imap.gmail.com', port: 993, user, password }); } catch { result = { ok: false, error: 'could not reach Gmail' }; } }
        if (!result?.ok) { done(); return ok(`Gmail said no (${cleanText(result?.error || 'login failed', 100)}). Check that 2-Step Verification is on and the app password is right, then send /connect gmail again.`, true); }
        try { await secrets.set('mail', { username: user, password, url: 'https://mail.google.com' }); } catch (e) { done(); return ok(`I could not save that: ${cleanText(e?.message, 120)}`, true); }
        done(); onMailConnected?.({ user, password });
        return ok(`Connected ${user}. I can read and search your mail now, and I will tell you when something urgent lands. I deleted your message.`, true);
      }
      case 'cal-url': {
        if (!/^https:\/\/\S+$/i.test(t)) return ok('That should be a link starting with https://. Try again or /cancel.', true);
        try { await secrets.set('calendar', { username: 'calendar', password: t }); } catch (e) { done(); return ok(`I could not save that: ${cleanText(e?.message, 120)}`, true); }
        done(); onCalendarConnected?.(t);
        return ok('Calendar connected, and I deleted your message. I will remind you before events.', true);
      }
      default: done(); return null;
    }
  }

  // Steps that expect a secret (or a private link): everything typed there is data, never a command, except an exact /cancel.
  const SECRET_STEPS = new Set(['user', 'pass', 'totp', 'gmail-pass', 'cal-url', 'google-id', 'google-secret']);
  const isCancel = text => /^(?:\/cancel(?:@\w+)?|cancel)$/i.test(String(text).trim());
  // Other commands keep working while a question is open; they are never stored as an answer.
  const OTHER_COMMAND = /^\/(?:status|accounts|vault|model|mode|pause|resume|screen|forget|reset|passwords|logins)(?:@\w+)?(?:\s|$)/i;
  // At a password question anything else starting with "/" may be the password; elsewhere help works too.
  const HELP_COMMAND = /^\/(?:help|start)(?:@\w+)?$/i;
  const NEW_FLOW = /^\/(?:addaccount|connect|removeaccount|forgetaccount)(?:@\w+)?(?:\s|$)/i;
  const FAIL = 'Something went wrong, send /cancel and try again';

  // Returns null when the message is not for us (it goes on to the model). Fails closed while a flow is live.
  async function intercept({ text, chatId = 'owner', forwarded = false, nonText = false } = {}) {
    chatId = String(chatId);
    const wasLive = flows.has(chatId); // a flow that finishes (or dies) inside this call still owned this message
    try { return await run({ text, chatId, forwarded, nonText }); }
    catch { if (wasLive || flows.has(chatId)) return { handled: true, reply: FAIL, deleteInbound: true }; throw new Error('credentials-chat failed'); }
  }

  // Ask the owner one question mid-task and resolve with their next message (deleted from chat). Resolves null on timeout or /cancel.
  function ask(chatId, question, timeoutMs = 5 * 60 * 1000) {
    chatId = String(chatId);
    if (typeof send !== 'function') return Promise.resolve(null);
    waiters.get(chatId)?.resolve(null);
    return new Promise(resolve => {
      const done = v => { clearTimeout(timer); if (waiters.get(chatId)?.resolve === done) waiters.delete(chatId); resolve(v); };
      const timer = setTimeout(() => done(null), timeoutMs); timer.unref?.();
      waiters.set(chatId, { resolve: done });
      Promise.resolve(send(question)).then(sent => { if (sent === false) done(null); }, () => done(null));
    });
  }

  async function run({ text, chatId, forwarded, nonText }) {
    const waiter = waiters.get(chatId);
    if (waiter) {
      if (forwarded || nonText || typeof text !== 'string') return ok('Please type it as a plain message, or send /cancel.', true);
      if (isCancel(text)) { waiter.resolve(null); return ok('Okay, cancelled.'); }
      waiter.resolve(cleanText(text, 200));
      return ok('Got it, trying that now.', true);
    }
    const flow = flows.get(chatId);
    if (flow && flow.expires < now()) flows.delete(chatId);
    let live = flows.get(chatId);
    if (live?.step === 'google-paste') {
      if (googleAuth?.isConnected?.()) { flows.delete(chatId); live = undefined; }
      else if (typeof text === 'string' && /[?&]code=/.test(text) && !isCancel(text)) return advance(live, text, chatId);
    }
    // Ordinary talk at the address or username question means the owner moved on.
    if (live && ['site', 'user', 'gmail-user'].includes(live.step) && typeof text === 'string' && !forwarded && !/@|pass|^\s*\//i.test(text) && (text.includes('?') || text.trim().split(/\s+/).length > 2)) { flows.delete(chatId); return null; }
    if (flow && !live && SECRET_STEPS.has(flow.step) && flow.step !== 'user' && now() - flow.expires < TTL_MS && typeof text === 'string' && !/\s/.test(text.trim()) && !text.startsWith('/')) return ok('That question timed out, so nothing was saved. I deleted your message in case it was a password. Start again with /addaccount or /connect.', true);
    if (live && typeof text === 'string' && (OTHER_COMMAND.test(text.trim()) || HELP_COMMAND.test(text.trim()) && ['site', 'user', 'gmail-user'].includes(live.step))) {
      if (/^\/(?:accounts|vault|passwords|logins)/i.test(text.trim())) live = undefined; else return null;
    }
    if (live && SECRET_STEPS.has(live.step) && !(typeof text === 'string' && NEW_FLOW.test(text.trim()))) {
      if (forwarded || nonText || typeof text !== 'string') return ok('Please type it as a plain message (not forwarded, not a file or voice note), or send /cancel.', true);
      if (isCancel(text)) { flows.delete(chatId); return ok('Cancelled. Nothing was saved.'); }
      return advance(live, text, chatId);
    }
    if (typeof text !== 'string') return null;
    if (!live) { const q = await quickAccount(text, chatId); if (q) return q; }
    // "trust auth.example.com for netflix": allow the login to continue on another domain (single sign-on hops).
    const trust = !live && /^(?:please\s+)?(?:trust|allow)\s+([a-z0-9][a-z0-9.-]*\.[a-z]{2,})\s+for\s+([a-z0-9._-]{1,40})\s*[.!]?$/i.exec(String(text).trim());
    if (trust) {
      const problem = ready(); if (problem) return ok(problem);
      const name = normName(trust[2]); const host = trust[1].toLowerCase();
      if (!secrets.has?.(name)) return ok(`I have no login called "${name}".`);
      try { const r = secrets.use(name); await secrets.set(name, { username: r.username, password: r.password, ...(r.totpSecret ? { totpSecret: r.totpSecret } : {}), ...(r.url ? { url: r.url } : {}), hosts: [...new Set([...(r.hosts ?? []), host])] }); }
      catch (e) { return ok(`I could not update that: ${cleanText(e?.message, 120)}`); }
      onSecretsChanged?.(name);
      Promise.resolve().then(() => onLogin?.(name)).catch(() => {});
      return ok(`Okay, I will type ${name}'s login on ${host} too. Signing in again now.`);
    }
    // Plain-language requests to connect mail or calendar start the same private flow (the model never handles these).
    if (!live && !text.trim().startsWith('/') && text.length <= 90 && /\b(connect|link|hook ?up|set ?up|add|sync|integrate)\b/i.test(text) && /\b(gmail|e-?mail|inbox|google mail|calendar)\b/i.test(text) && !/\b(not|don'?t|stop|disconnect|remove|unlink)\b/i.test(text)) {
      return start(/calendar/i.test(text) && !/mail|inbox/i.test(text) ? 'calendar' : 'gmail', '', chatId);
    }
    const m = /^\/(\w+)(?:@\w+)?\s*(.*)$/s.exec(text.trim());
    const cmd = m?.[1]?.toLowerCase(), arg = m?.[2] ?? '';
    if (cmd === 'cancel') { if (live) { flows.delete(chatId); return ok('Cancelled. Nothing was saved.'); } return ok('There is nothing to cancel.'); }
    if (cmd === 'addaccount') return start('account', arg, chatId);
    if (cmd === 'connect') {
      const what = arg.trim().toLowerCase();
      if (what.startsWith('gmail') || what.startsWith('mail') || what.startsWith('email')) return start('gmail', what, chatId);
      if (what.startsWith('cal')) return start('calendar', '', chatId);
      return ok('I can connect gmail or calendar: send /connect gmail or /connect calendar. For any other site use /addaccount <name>.');
    }
    if (cmd === 'accounts' || cmd === 'vault') {
      const problem = ready(); if (problem) return ok(problem);
      const list = secrets.list();
      return ok(list.length ? `I have logins for: ${list.map(s => s.name + (s.username && s.name !== 'calendar' ? ` (${s.username})` : '')).join(', ')}.` : 'No saved logins yet. Send /addaccount <name> to add one.');
    }
    if (cmd === 'removeaccount' || cmd === 'forgetaccount') {
      const problem = ready(); if (problem) return ok(problem);
      const name = normName(arg); if (!name) return ok('Which one? Try /removeaccount <name>.');
      const removed = await secrets.remove(name); if (removed !== false) onSecretsChanged?.(name);
      return ok(removed === false ? `I have no login called "${name}".` : `Removed "${name}" from the vault.`);
    }
    if (cmd === 'passwords' || cmd === 'logins') return ok(help);
    if (live && !cmd) return advance(live, text, chatId);
    if (live && cmd) { flows.delete(chatId); return null; }
    return null;
  }
  return { intercept, startAccount, siteOf, help: () => help, active: chatId => { const f = flows.get(String(chatId)); return (!!f && f.step !== 'google-paste') || waiters.has(String(chatId)); }, ask };
}

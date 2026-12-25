// Friendly first-time setup wizard. `npm run go` or `node scripts/vm.js setup`.
// All I/O is injected (see defaultIo) so tests need no TTY, network or Docker.
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveModel, parseEnv, setEnvKey } from './vm-lib.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_RE = /^\d{5,16}:[A-Za-z0-9_-]{30,60}$/;
const OWNER_RE = /^\d{1,16}(,\s*\d{1,16})*$/;
const TRIES = 3;
const APPROVAL_MODES = ['minimal', 'sensitive', 'none', 'all'];
const PROACTIVE_MODES = ['balanced', 'minimal', 'chatty', 'off'];
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const YES_RE = /^(y|yes|1)$/i;

// Default mail check: loads the connector lazily. Throws when it is missing; the caller treats that as "skipped".
async function defaultTestMailLogin(args) {
  const m = await import('../src/connectors/mail.js');
  return m.testMailLogin(args);
}

export function parseSetupFlags(argv) {
  const f = { model: undefined, tokenEnv: undefined, ownerId: undefined, noTelegram: false, yes: false, mailUser: undefined, mailPasswordEnv: undefined, calendarUrlEnv: undefined, noMail: false, approvalMode: undefined, proactiveMode: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--model') f.model = argv[++i];
    else if (a === '--telegram-token-env') f.tokenEnv = argv[++i];
    else if (a === '--owner-id') f.ownerId = argv[++i];
    else if (a === '--no-telegram') f.noTelegram = true;
    else if (a === '--mail-user') f.mailUser = argv[++i];
    else if (a === '--mail-password-env') f.mailPasswordEnv = argv[++i];
    else if (a === '--calendar-url-env') f.calendarUrlEnv = argv[++i];
    else if (a === '--no-mail') f.noMail = true;
    else if (a === '--approval-mode') f.approvalMode = argv[++i];
    else if (a === '--proactive-mode') f.proactiveMode = argv[++i];
    else if (a === '--yes' || a === '-y') f.yes = true;
    else throw new Error(`Unknown option "${a}". Options: --model <preset|tag> --telegram-token-env NAME --owner-id N --no-telegram --mail-user EMAIL --mail-password-env NAME --calendar-url-env NAME --no-mail --approval-mode <sensitive|none|all> --proactive-mode <balanced|minimal|chatty|off> --yes`);
  }
  if (f.approvalMode !== undefined && !APPROVAL_MODES.includes(f.approvalMode)) throw new Error(`--approval-mode must be one of: ${APPROVAL_MODES.join(', ')}.`);
  if (f.proactiveMode !== undefined && !PROACTIVE_MODES.includes(f.proactiveMode)) throw new Error(`--proactive-mode must be one of: ${PROACTIVE_MODES.join(', ')}.`);
  return f;
}

export function dockerHelp(platform) {
  if (platform === 'win32') return ['Install Docker Desktop: https://docs.docker.com/desktop/setup/install/windows-install/', 'Open it, wait until it says "Engine running", then run: npm run go'];
  if (platform === 'darwin') return ['Install Docker Desktop: https://docs.docker.com/desktop/setup/install/mac-install/', 'Open it, wait until the whale icon stops moving, then run: npm run go'];
  return ['Install Docker Engine: https://docs.docker.com/engine/install/', 'Start it with: sudo systemctl start docker', 'Then run: npm run go'];
}

export async function validateBotToken(token, doFetch) {
  let res;
  try { res = await doFetch(`https://api.telegram.org/bot${token}/getMe`); }
  catch { return { ok: false, why: 'Could not reach Telegram. Check your internet connection and try again.' }; }
  let body = null;
  try { body = await res.json(); } catch { /* not json */ }
  if (res.status === 401 || res.status === 404) return { ok: false, why: 'Telegram says that token is not valid. Copy it again from @BotFather (send /mybots, pick your bot, API Token).' };
  if (!res.ok || !body?.ok) return { ok: false, why: `Telegram did not accept that token (HTTP ${res.status}). Try again in a moment.` };
  const username = body.result?.username;
  if (!username || !/^[A-Za-z0-9_]{3,64}$/.test(username)) return { ok: false, why: 'Telegram answered, but not with a bot. Make sure you copied a bot token.' };
  return { ok: true, username };
}

export async function runSetup(argv = [], io) {
  io ??= await buildDefaultIo();
  const flags = parseSetupFlags(argv);
  const presets = io.presets;
  let secret = null; // never printed
  const masked = new Set(); // app password, calendar links: never printed either
  const mask = (v) => { if (v && String(v).length >= 4) masked.add(String(v)); };
  const scrub = (line) => { let t = String(line); for (const m of [secret, ...masked]) if (m) t = t.split(m).join('***'); return t; };
  const say = (line = '') => io.log(scrub(line));
  const ask = async (q, def) => {
    if (flags.yes) return '';
    return String(await io.ask(q, def) ?? '').trim();
  };

  say('\nWelcome! This takes about two minutes. Press Enter to accept the choice in [brackets].\n');

  // 1) Docker
  say('Step 1 of 7: Checking Docker');
  const d = io.docker();
  if (!d.ok) {
    say(d.why ? `  ${d.why}` : '  Docker is not ready.');
    say('  How to fix it:');
    for (const l of dockerHelp(io.platform)) say(`    - ${l}`);
    throw new Error('Docker is not ready yet. Fix it using the steps above, then run this again.');
  }
  say('  Docker is running.');
  say(d.gpu ? '  Found an NVIDIA graphics card. Replies will be fast.' : '  No NVIDIA graphics card found. It will use your processor, so replies will be slower. That is fine to start with.');

  let text = io.readEnv();
  const env = parseEnv(text);
  mask(env.get('MAIL_APP_PASSWORD'));
  for (const u of (env.get('CALENDAR_ICS_URLS') || '').split(/[\s,]+/)) mask(u);

  // 2) Models: tick any number to download; one of them is used first.
  say('\nStep 2 of 7: Pick which models to download');
  const current = env.get('MODEL_NAME');
  const names = Object.keys(presets.presets);
  const label = k => { const p = presets.presets[k]; const marks = [k === presets.default ? 'recommended' : '', p.tag === current ? 'current' : ''].filter(Boolean).join(', '); return `${k}${marks ? ` (${marks})` : ''}${p.gb ? `, ${p.gb} GB` : ''}: ${p.note}`; };
  const words = a => String(a ?? '').split(/[\s,]+/).filter(Boolean);
  let picked = [];
  if (flags.model) picked = [resolveModel(flags.model)];
  else {
    const keepTag = current || presets.presets[presets.default].tag;
    if (current && !names.some(k => presets.presets[k].tag === current)) say(`  Now using: ${current}. Press Enter to keep it.`);
    if (io.checkbox && !flags.yes) {
      const chosen = await io.checkbox(names.map(label), names.map(k => presets.presets[k].tag === keepTag));
      picked = chosen.map(i => presets.presets[names[i]].tag);
      for (let n = 0; ; n++) {
        const a = await ask('Add your own models? Type Ollama names or hf.co links, or press Enter to skip: ');
        try { picked.push(...words(a).map(w => resolveModel(w))); break; }
        catch (e) { say(`  ${e.message}`); if (n + 1 >= TRIES) break; }
      }
      if (!picked.length) picked = [keepTag];
    } else {
      names.forEach((k, i) => say(`  ${i + 1}) [${presets.presets[k].tag === keepTag ? 'x' : ' '}] ${label(k)}`));
      say(`  ${names.length + 1}) Type any Ollama model name`);
      say('  Type the numbers you want (like "1 2"), add your own names after them, or press Enter for the ticked one.');
      for (let n = 0; ; n++) {
        const a = await ask('Your choice [Enter = the ticked one]: ', keepTag);
        try {
          picked = [];
          for (const w of words(a)) {
            const i = /^\d+$/.test(w) ? Number(w) : 0;
            if (!/^\d+$/.test(w)) picked.push(resolveModel(w));
            else if (i >= 1 && i <= names.length) picked.push(presets.presets[names[i - 1]].tag);
            else if (i === names.length + 1) picked.push(resolveModel(await ask('Model name (for example llama3.2:3b): ')));
            else throw new Error(`Pick a number from 1 to ${names.length + 1}.`);
          }
          if (!picked.length) picked = [resolveModel(keepTag)];
          break;
        } catch (e) {
          say(`  ${e.message}`);
          if (flags.yes || n + 1 >= TRIES) throw new Error('No valid model chosen.');
        }
      }
    }
  }
  picked = [...new Set(picked)];
  // The one used first: keep the current or recommended model if it is ticked. The screenshot model cannot chat.
  const chatty = picked.filter(t => t !== presets.presets.vision?.tag);
  if (!chatty.length) picked.unshift(presets.presets[presets.default].tag);
  const tag = [current, presets.presets[presets.default].tag].find(t => t && picked.includes(t)) ?? chatty[0] ?? picked[0];
  const extras = picked.filter(t => t !== tag);
  say(`  Using: ${tag}`);
  if (extras.length) say(`  Also downloading: ${extras.join(', ')}`);
  text = setEnvKey(text, 'MODEL_NAME', tag);

  // 3) Telegram
  say('\nStep 3 of 7: How do you want to text it?');
  const hadTelegram = env.get('TELEGRAM_ENABLED') === 'true' && TOKEN_RE.test(env.get('TELEGRAM_BOT_TOKEN') || '');
  let bot = null;
  let useTelegram;
  if (flags.noTelegram) useTelegram = false;
  else if (flags.tokenEnv || flags.ownerId) useTelegram = true;
  else if (flags.yes) useTelegram = hadTelegram;
  else {
    say('  1) Telegram (recommended, free)');
    say('  2) Just use the dashboard for now (you can add Telegram later by running this again)');
    // Someone who chose the dashboard last time keeps that by pressing Enter.
    const usual = env.get('TELEGRAM_ENABLED') === 'false' ? '2' : '1';
    const c = (await ask(`Your choice [${usual}]: `, usual)) || usual;
    useTelegram = c === '1';
    if (c !== '' && c !== '1' && c !== '2') { say('  Not sure what that was, so I will skip Telegram for now.'); useTelegram = false; }
  }

  if (useTelegram) {
    let token = null;
    if (flags.tokenEnv) {
      token = io.env[flags.tokenEnv] ?? '';
      if (!TOKEN_RE.test(token)) throw new Error(`The environment variable ${flags.tokenEnv} does not hold a bot token that looks right.`);
      secret = token;
    } else {
      if (!hadTelegram || !flags.yes) {
        say('  In the Telegram app, open @BotFather, send /newbot and follow the questions.');
        say('  Copy the token it gives you and paste it below.');
      }
      const saved = hadTelegram ? env.get('TELEGRAM_BOT_TOKEN') : '';
      if (flags.yes) token = saved;
      else for (let n = 0; n < TRIES && !token; n++) {
        const t = String(await io.askHidden(saved ? 'Bot token (hidden, Enter keeps the saved one): ' : 'Bot token (hidden): ') ?? '').trim();
        if (t) secret = t;
        if (!t && saved) token = saved;
        else if (TOKEN_RE.test(t)) token = t;
        else say('  That does not look like a bot token. It is long, with a colon in the middle, like 123456789:AA...');
      }
      if (!token) throw new Error('No bot token entered. Run this again when you have it from @BotFather.');
      secret = token;
    }
    const check = await validateBotToken(token, io.fetch);
    if (!check.ok) throw new Error(check.why);
    bot = check.username;
    say(`  Found your bot: @${bot}`);

    const savedOwner = env.get('TELEGRAM_OWNER_IDS') || '';
    let owner = flags.ownerId !== undefined ? String(flags.ownerId).trim() : '';
    if (flags.ownerId !== undefined) {
      if (!OWNER_RE.test(owner)) throw new Error('The owner id must be digits only, for example 123456789.');
    } else if (flags.yes) {
      owner = savedOwner;
      if (!OWNER_RE.test(owner)) throw new Error('Pass --owner-id with your numeric Telegram id.');
    } else {
      // No saved id: pair by sending a code to the bot, so nobody has to look their number up.
      if (!savedOwner && io.pair) {
        try { owner = (await io.pair({ token, username: bot, say })) ?? ''; } catch (e) { say(`  ${e.message}`); }
        if (!owner) say('  Pairing did not finish. Type your numeric id instead (@userinfobot will tell you).');
      }
      for (let n = 0; n < TRIES && !owner; n++) {
        const a = await ask(`Your numeric Telegram id${savedOwner ? ` [${savedOwner}]` : ''}: `, savedOwner);
        const v = a || savedOwner;
        if (OWNER_RE.test(v) && v.split(',').every(x => Number(x) > 0)) owner = v.replace(/\s+/g, '');
        else say('  That should be numbers only, like 123456789. @userinfobot will tell you.');
      }
      if (!owner) throw new Error('No valid owner id entered.');
    }
    if (!owner.split(',').every(x => Number(x.trim()) > 0)) throw new Error('The owner id must be a positive number.');
    text = setEnvKey(text, 'TELEGRAM_ENABLED', 'true');
    text = setEnvKey(text, 'TELEGRAM_BOT_TOKEN', token);
    text = setEnvKey(text, 'TELEGRAM_OWNER_IDS', owner.replace(/\s+/g, ''));
  } else {
    say('  OK, dashboard only.');
    if (env.get('TELEGRAM_ENABLED') === 'true') text = setEnvKey(text, 'TELEGRAM_ENABLED', 'false');
  }

  // 4) Gmail and Calendar (optional)
  say('\nStep 4 of 7: Connect Gmail and Calendar? (optional)');
  const savedUser = env.get('MAIL_USER') || '';
  const savedPass = env.get('MAIL_APP_PASSWORD') || '';
  const savedCal = env.get('CALENDAR_ICS_URLS') || '';
  const hadMail = Boolean(savedUser && savedPass);
  let mailUser = null, mailPass = null, calUrls = null, mailChecked = null;
  const flagMail = flags.mailUser !== undefined || flags.mailPasswordEnv !== undefined;
  const flagCal = flags.calendarUrlEnv !== undefined;
  const testLogin = io.testMailLogin ?? defaultTestMailLogin;
  const checkLogin = async (user, password) => {
    try {
      const r = await testLogin({ host: 'imap.gmail.com', port: 993, user, password });
      if (r && typeof r.ok === 'boolean') return r.ok ? { ok: true } : { ok: false, error: scrub(String(r.error || '')) };
    } catch { /* fall through */ }
    return { skipped: true };
  };
  const cleanPass = (v) => String(v ?? '').replace(/\s+/g, '');
  const parseCal = (v) => {
    const parts = String(v ?? '').split(/[\s,]+/).filter(Boolean);
    return parts.length && parts.every(u => /^https:\/\/\S+$/i.test(u)) ? parts : null;
  };

  if (flags.noMail) {
    say('  Skipping Gmail and Calendar.');
  } else if (flagMail || flagCal) {
    if (flagMail) {
      const user = String(flags.mailUser ?? '').trim();
      if (!EMAIL_RE.test(user)) throw new Error('--mail-user must be your Gmail address, like you@gmail.com.');
      if (!flags.mailPasswordEnv) throw new Error('Pass --mail-password-env NAME with the name of the variable that holds your Gmail app password.');
      const raw = io.env[flags.mailPasswordEnv] ?? '';
      mask(raw);
      const pass = cleanPass(raw);
      mask(pass);
      if (!pass) throw new Error(`The environment variable ${flags.mailPasswordEnv} is empty.`);
      const r = await checkLogin(user, pass);
      if (r.skipped) say('  Could not check the Gmail login here, so I skipped the check. Saving it anyway.');
      else if (!r.ok) throw new Error('Gmail did not accept that address and app password. Make a new app password and try again.');
      else say('  Gmail login works.');
      mailUser = user; mailPass = pass;
    }
    if (flagCal) {
      const raw = io.env[flags.calendarUrlEnv] ?? '';
      mask(raw);
      const urls = parseCal(raw);
      if (!urls) throw new Error(`The environment variable ${flags.calendarUrlEnv} must hold a calendar link that starts with https://`);
      urls.forEach(mask);
      calUrls = urls;
    }
  } else if (flags.yes) {
    say(hadMail || savedCal ? '  Keeping your saved Gmail and Calendar settings.' : '  Skipping Gmail and Calendar.');
  } else {
    say('  It can read your mail and calendar, and draft replies. You can skip this and add it later.');
    const c = await ask(`Connect them now? (y/N${hadMail || savedCal ? ', Enter keeps what is saved' : ', Enter skips'}): `, 'n');
    if (!YES_RE.test(c)) say(hadMail || savedCal ? '  OK, keeping what is saved.' : '  OK, skipping. Run this again any time to add it.');
    else {
      say('  Gmail needs an app password. This is a special 16-character password just for this app:');
      say('    1. Turn on 2-Step Verification for your Google account.');
      say('    2. Go to myaccount.google.com/apppasswords and name it Abliteragent.');
      say('    3. Copy the 16 characters Google shows you.');
      let user = '';
      for (let n = 0; n < TRIES && !user; n++) {
        const a = await ask(`Your Gmail address${savedUser ? ` [${savedUser}]` : ''} (Enter to skip Gmail): `, savedUser);
        const v = a || savedUser;
        if (!v) break;
        if (EMAIL_RE.test(v)) user = v; else say('  That does not look like an email address, like you@gmail.com.');
      }
      if (!user) say('  Skipping Gmail.');
      else {
        let done = false;
        for (let n = 0; n < TRIES && !done; n++) {
          const raw = String(await io.askHidden(savedPass && user === savedUser ? 'App password (hidden, Enter keeps the saved one): ' : 'App password (hidden, Enter to skip): ') ?? '');
          mask(raw);
          const pass = cleanPass(raw);
          mask(pass);
          if (!pass) {
            if (savedPass && user === savedUser) { mailUser = user; mailPass = savedPass; say('  Keeping the saved app password.'); }
            else say('  Skipping Gmail.');
            done = true; break;
          }
          if (pass.length < 12) { say('  That is too short. Google shows 16 characters, with or without spaces.'); continue; }
          const r = await checkLogin(user, pass);
          if (r.ok) { say('  Gmail login works.'); mailUser = user; mailPass = pass; done = true; }
          else if (r.skipped) {
            say('  I could not check the login on this computer, so the check was skipped.');
            const s = await ask('Save it anyway? (y/N): ', 'n');
            if (YES_RE.test(s)) { mailUser = user; mailPass = pass; say('  Saved without checking.'); } else say('  Not saved.');
            done = true;
          } else {
            say('  Gmail did not accept that. Check the address, and that you copied the app password (not your normal password).');
            if (r.error) say(`  Detail: ${r.error}`);
            if (n + 1 >= TRIES) say('  Skipping Gmail for now. Run this again to retry.');
          }
        }
      }
      say('  For your calendar, copy its private link:');
      say("    Google Calendar > Settings > your calendar > Integrate calendar > 'Secret address in iCal format'.");
      for (let n = 0; n < TRIES && !calUrls; n++) {
        const raw = String(await io.askHidden(savedCal ? 'Calendar link (hidden, Enter keeps the saved one): ' : 'Calendar link (hidden, Enter to skip): ') ?? '').trim();
        mask(raw);
        if (!raw) { if (savedCal) say('  Keeping the saved calendar link.'); else say('  Skipping the calendar.'); break; }
        const urls = parseCal(raw);
        if (urls) { urls.forEach(mask); calUrls = urls; say('  Calendar link saved.'); }
        else say('  That link must start with https://');
      }
    }
  }
  if (mailUser && mailPass) {
    text = setEnvKey(text, 'MAIL_USER', mailUser);
    text = setEnvKey(text, 'MAIL_APP_PASSWORD', mailPass);
  }
  if (calUrls) text = setEnvKey(text, 'CALENDAR_ICS_URLS', calUrls.join(','));

  // 5) Permission style
  say('\nStep 5 of 7: How should it ask permission?');
  const approvalNames = { minimal: '1', sensitive: '1', none: '2', all: '3' };
  const savedApproval = APPROVAL_MODES.includes(env.get('APPROVAL_MODE')) ? env.get('APPROVAL_MODE') : 'minimal';
  let approval;
  if (flags.approvalMode) approval = flags.approvalMode;
  else if (flags.yes) approval = savedApproval;
  else {
    say('  1) Ask me only before it sends messages or email, posts, uploads files or spends money (recommended)');
    say('  2) Never ask. It is unrestricted');
    say('  3) Ask me for everything');
    for (let n = 0; n < TRIES && !approval; n++) {
      const a = (await ask(`Your choice [${approvalNames[savedApproval]}]: `, approvalNames[savedApproval])) || approvalNames[savedApproval];
      const hit = ['minimal', 'none', 'all'].find(m => approvalNames[m] === a);
      if (hit) approval = hit; else say('  Pick 1, 2 or 3.');
    }
    approval ??= savedApproval;
  }
  if (approval === 'none') say('  Warning: it will act on its own without asking, including sending email and spending money.');
  say(`  Permission style: ${approval === 'minimal' ? 'ask only for messages, email, posts, uploads and purchases' : approval === 'sensitive' ? 'ask first for sensitive things' : approval === 'none' ? 'never ask' : 'ask for everything'}.`);
  text = setEnvKey(text, 'APPROVAL_MODE', approval);
  // Reminders and calendar alerts use this clock; the container would otherwise default to UTC and show the wrong times.
  if (!env.get('TIMEZONE')) { try { const tz = Intl.DateTimeFormat().resolvedOptions().timeZone; if (tz) text = setEnvKey(text, 'TIMEZONE', tz); } catch { /* keep the default */ } }

  // 6) Proactive messages
  say('\nStep 6 of 7: How often should it message you first?');
  const proNames = { balanced: '1', minimal: '2', chatty: '3', off: '4' };
  const savedPro = PROACTIVE_MODES.includes(env.get('PROACTIVE_MODE')) ? env.get('PROACTIVE_MODE') : 'balanced';
  let proactive;
  if (flags.proactiveMode) proactive = flags.proactiveMode;
  else if (flags.yes) proactive = savedPro;
  else {
    say('  1) Balanced: a morning summary and important things only (recommended)');
    say('  2) Minimal: only urgent things');
    say('  3) Chatty: also small updates and reminders');
    say('  4) Off: it only talks when you talk to it');
    for (let n = 0; n < TRIES && !proactive; n++) {
      const a = (await ask(`Your choice [${proNames[savedPro]}]: `, proNames[savedPro])) || proNames[savedPro];
      const hit = PROACTIVE_MODES.find(m => proNames[m] === a);
      if (hit) proactive = hit; else say('  Pick 1, 2, 3 or 4.');
    }
    proactive ??= savedPro;
  }
  say(`  It will message you first: ${proactive}.`);
  text = setEnvKey(text, 'PROACTIVE_MODE', proactive);

  // Private key for stored site logins (kept if one already exists)
  if (!env.get('SECRETS_KEY')) text = setEnvKey(text, 'SECRETS_KEY', (io.randomHex ?? (() => randomBytes(24).toString('hex')))());
  io.writeEnv(text);
  say('\n  Saved your answers to .env (private to you).');

  // 4) Start it
  say('\nStep 7 of 7: Starting everything (the first run downloads the model, so it can take a few minutes)\n');
  await io.up(['--model', tag]);
  for (const extra of extras) {
    try { await io.pull(extra); }
    catch (e) { say(`  Could not download ${extra} (${e.message}). Add it later with: npm run vm:add -- ${extra}`); }
  }

  const port = io.env.DASHBOARD_PORT || parseEnv(io.readEnv()).get('DASHBOARD_PORT') || '3210';
  const lines = [
    'You are done!',
    '',
    `Dashboard:   http://127.0.0.1:${port}`,
    'Open it:     run  npm run vm:dashboard',
    'Live view:   open the Live view card on the dashboard to watch it work',
    'Chat window: npm run window     Commands: send /help to the bot',
    'Site logins: npm run vm:secret -- set <name>  (it never sees the password)',
    'It messages you first on Telegram (when you turned that on).',
    ...(bot ? ['', `Open Telegram and send hi to @${bot}`] : ['', 'Want Telegram later? Run  npm run go  again.']),
    '',
    'Stop it:  npm run vm:down     Check it:  npm run vm:status'
  ];
  const w = Math.max(...lines.map(l => l.length));
  say(`\n+${'-'.repeat(w + 2)}+`);
  for (const l of lines) say(`| ${l.padEnd(w)} |`);
  say(`+${'-'.repeat(w + 2)}+`);
  return { model: tag, bot, telegram: Boolean(bot), mail: Boolean((mailUser && mailPass) || hadMail), calendar: Boolean(calUrls || savedCal), approvalMode: approval, proactiveMode: proactive };
}


// Arrow keys move, space ticks, Enter confirms. Returns the ticked positions.
function terminalCheckbox(labels, ticked) {
  return new Promise(resolve => {
    const marks = [...ticked]; let at = 0, drawn = false;
    const width = () => Math.max(20, (process.stdout.columns || 80) - 1);
    const draw = () => {
      if (drawn) process.stdout.write(`\x1b[${labels.length}A`);
      drawn = true;
      for (let i = 0; i < labels.length; i++) process.stdout.write(`\x1b[2K${`${i === at ? '>' : ' '} [${marks[i] ? 'x' : ' '}] ${labels[i]}`.slice(0, width())}\n`);
    };
    process.stdout.write('  Up and down to move, space to tick or untick, Enter to continue.\n');
    draw();
    process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8');
    const onData = key => {
      if (key === '\u0003') { process.stdin.setRawMode(false); process.exit(130); }
      if (key === '\r' || key === '\n') { process.stdin.setRawMode(false); process.stdin.pause(); process.stdin.off('data', onData); return resolve(marks.flatMap((m, i) => (m ? [i] : []))); }
      if (key === '\x1b[A' || key === 'k') at = (at + labels.length - 1) % labels.length;
      else if (key === '\x1b[B' || key === 'j') at = (at + 1) % labels.length;
      else if (key === ' ') marks[at] = !marks[at];
      draw();
    };
    process.stdin.on('data', onData);
  });
}

let pipedLines = null;
async function nextPipedLine(readline) {
  if (!pipedLines) {
    const queue = []; const waiters = []; let ended = false;
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', l => (waiters.length ? waiters.shift()(l) : queue.push(l)));
    rl.on('close', () => { ended = true; while (waiters.length) waiters.shift()(''); });
    pipedLines = () => new Promise(res => { if (queue.length) res(queue.shift()); else if (ended) res(''); else waiters.push(res); });
  }
  return pipedLines();
}

export async function buildDefaultIo() {
  const vm = await import('./vm-lib.js');
  const readline = await import('node:readline/promises');
  const presets = JSON.parse(readFileSync(path.join(here, '..', 'src', 'presets.json'), 'utf8'));
  return {
    presets, platform: process.platform, env: process.env, fetch: (u) => fetch(u, { signal: AbortSignal.timeout(15000) }),
    log: (l) => console.log(l),
    docker: () => vm.dockerReady(),
    readEnv: () => vm.loadEnv(),
    writeEnv: (t) => vm.saveEnv(t),
    up: (a) => vm.commands.up(a),
    pull: (t) => vm.commands.add([t]),
    ...(process.stdin.isTTY ? { checkbox: terminalCheckbox } : {}),
    testMailLogin: defaultTestMailLogin,
    pair: async args => (await import('./pair.js')).pairOwner(args),
    // Piped (non-TTY) input: one shared reader so every line is kept; end of input answers with an empty line (= keep the default).
    async ask(q) {
      if (!process.stdin.isTTY) { process.stdout.write(q); const v = await nextPipedLine(readline); process.stdout.write(`${v}\n`); return v; }
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); try { return await rl.question(q); } finally { rl.close(); }
    },
    askHidden(q) {
      return new Promise((resolve) => {
        process.stdout.write(q);
        if (!process.stdin.isTTY) { nextPipedLine(readline).then(v => { process.stdout.write('\n'); resolve(v); }); return; }
        let buf = ''; process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8');
        const onData = (ch) => {
          for (const c of ch) {
            if (c === '\r' || c === '\n') { process.stdin.setRawMode(false); process.stdin.pause(); process.stdin.off('data', onData); process.stdout.write('\n'); return resolve(buf); }
            if (c === '\u0003') { process.stdin.setRawMode(false); process.exit(130); }
            if (c === '\u007f' || c === '\b') buf = buf.slice(0, -1); else buf += c;
          }
        };
        process.stdin.on('data', onData);
      });
    }
  };
}

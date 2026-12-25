import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runSetup, validateBotToken, parseSetupFlags } from '../scripts/setup-vm.js';
import { parseEnv } from '../scripts/vm.js';

const presets = JSON.parse(readFileSync(new URL('../src/presets.json', import.meta.url), 'utf8'));
const TOKEN = '123456789:AAHsecretsecretsecretsecretsecret_abcd';
const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { username: 'cool_bot', is_bot: true } }) });

function makeIo({ env = '', answers = [], hidden = [], docker = { ok: true, gpu: false }, fetch = okFetch, procEnv = {} } = {}) {
  const io = {
    presets, platform: 'linux', env: procEnv, fetch, logs: [], asked: [], upCalls: [], file: env,
    log: l => io.logs.push(l),
    docker: () => docker,
    readEnv: () => io.file,
    writeEnv: t => { io.file = t; },
    up: async a => { io.upCalls.push(a); },
    pulled: [], pull: async t => { io.pulled.push(t); },
    ask: async q => { io.asked.push(q); return answers.shift() ?? ''; },
    askHidden: async () => hidden.shift() ?? ''
  };
  return io;
}
const everything = io => io.logs.join('\n') + '\n' + io.asked.join('\n');

test('picking a preset by number saves it and starts', async () => {
  const io = makeIo({ answers: ['3', '2'] });
  await runSetup([], io);
  assert.equal(parseEnv(io.file).get('MODEL_NAME'), presets.presets.smart.tag);
  assert.deepEqual(io.upCalls, [['--model', presets.presets.smart.tag]]);
  assert.match(io.logs.join('\n'), /You are done/);
});

test('several models can be ticked, plus your own; the recommended one is used first', async () => {
  const io = makeIo({ answers: ['1 2 4 llama3.2:3b', '2'] });
  await runSetup([], io);
  assert.equal(parseEnv(io.file).get('MODEL_NAME'), presets.presets.fast.tag);
  assert.deepEqual(io.pulled, [presets.presets.tiny.tag, presets.presets.llama.tag, 'llama3.2:3b']);
});

test('the checkbox list works and takes extra names', async () => {
  const io = makeIo({ answers: ['hf.co/me/mine:Q4_K_M', '2'] });
  io.checkbox = async (labels, ticked) => { assert.equal(labels.length, Object.keys(presets.presets).length); assert.equal(ticked.filter(Boolean).length, 1); return [1, 2]; };
  await runSetup([], io);
  assert.deepEqual(io.pulled, [presets.presets.smart.tag, 'hf.co/me/mine:Q4_K_M']);
});

test('Enter takes the default (fast) preset', async () => {
  const io = makeIo({ answers: ['', '2'] });
  await runSetup([], io);
  assert.equal(parseEnv(io.file).get('MODEL_NAME'), presets.presets.fast.tag);
});

test('custom tag is accepted when valid and rejected when not', async () => {
  const n = Object.keys(presets.presets).length + 1;
  const good = makeIo({ answers: [String(n), 'llama3.2:3b', '2'] });
  await runSetup([], good);
  assert.equal(parseEnv(good.file).get('MODEL_NAME'), 'llama3.2:3b');
  const bad = makeIo({ answers: [String(n), 'x;rm -rf /', String(n), '$(id)', String(n), 'a b'] });
  await assert.rejects(runSetup([], bad), /No valid model/);
  assert.equal(bad.upCalls.length, 0);
});

test('non-numeric owner id is rejected, then a good one is saved with the token', async () => {
  const io = makeIo({ answers: ['', '1', 'abc', '12x4', '987654'], hidden: [TOKEN] });
  await runSetup([], io);
  const e = parseEnv(io.file);
  assert.equal(e.get('TELEGRAM_OWNER_IDS'), '987654');
  assert.equal(e.get('TELEGRAM_ENABLED'), 'true');
  assert.equal(e.get('TELEGRAM_BOT_TOKEN'), TOKEN);
  assert.match(io.logs.join('\n'), /numbers only/);
  assert.match(io.logs.join('\n'), /send hi to @cool_bot/);
});

test('flag owner id must be digits', async () => {
  const io = makeIo({ procEnv: { TB: TOKEN } });
  await assert.rejects(runSetup(['--yes', '--telegram-token-env', 'TB', '--owner-id', 'bob'], io), /digits only/);
});

test('the token never appears in any output, prompt or error', async () => {
  const io = makeIo({ answers: ['', '1', '555555'], hidden: [TOKEN] });
  await runSetup([], io);
  assert.ok(!everything(io).includes(TOKEN));
  assert.ok(!everything(io).includes('AAHsecret'));
  const failing = makeIo({ hidden: [TOKEN], answers: ['', '1'], fetch: async () => { throw new Error(`boom https://api.telegram.org/bot${TOKEN}/getMe`); } });
  await assert.rejects(runSetup([], failing), e => { assert.ok(!e.message.includes(TOKEN)); return true; });
  assert.ok(!everything(failing).includes(TOKEN));
});

test('getMe failures give a plain message', async () => {
  const r401 = await validateBotToken(TOKEN, async () => ({ ok: false, status: 401, json: async () => ({ ok: false }) }));
  assert.equal(r401.ok, false); assert.match(r401.why, /not valid/); assert.ok(!r401.why.includes(TOKEN));
  const net = await validateBotToken(TOKEN, async () => { throw new Error('ENOTFOUND'); });
  assert.match(net.why, /Could not reach Telegram/);
  const io = makeIo({ answers: ['', '1'], hidden: [TOKEN], fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
  await assert.rejects(runSetup([], io), /not valid/);
  assert.equal(io.upCalls.length, 0);
  assert.equal(io.file, '');
});

test('a badly shaped token is re-asked without calling Telegram', async () => {
  let calls = 0;
  const io = makeIo({ answers: ['', '1', '42'], hidden: ['nope', TOKEN], fetch: async (...a) => { calls++; return okFetch(...a); } });
  await runSetup([], io);
  assert.equal(calls, 1);
});

test('.env is merged without clobbering other keys', async () => {
  const io = makeIo({ env: 'ADMIN_TOKEN=keepme\nFOO=bar\nMODEL_NAME=old\n', answers: ['1', '1', '42'], hidden: [TOKEN] });
  await runSetup([], io);
  const e = parseEnv(io.file);
  assert.equal(e.get('ADMIN_TOKEN'), 'keepme');
  assert.equal(e.get('FOO'), 'bar');
  assert.equal(e.get('MODEL_NAME'), presets.presets.tiny.tag);
  assert.equal(io.file.match(/MODEL_NAME=/g).length, 1);
});

test('re-running keeps previous answers when you press Enter', async () => {
  const first = makeIo({ answers: ['3', '1', '777'], hidden: [TOKEN] });
  await runSetup([], first);
  const again = makeIo({ env: first.file, answers: ['', '', ''], hidden: [''] });
  await runSetup([], again);
  const e = parseEnv(again.file);
  assert.equal(e.get('MODEL_NAME'), presets.presets.smart.tag);
  assert.equal(e.get('TELEGRAM_BOT_TOKEN'), TOKEN);
  assert.equal(e.get('TELEGRAM_OWNER_IDS'), '777');
  assert.ok(!everything(again).includes(TOKEN));
});

test('non-interactive flags work without prompts', async () => {
  const io = makeIo({ procEnv: { TB: TOKEN } });
  const r = await runSetup(['--yes', '--model', 'tiny', '--telegram-token-env', 'TB', '--owner-id', '99'], io);
  assert.equal(io.asked.length, 0);
  assert.equal(r.bot, 'cool_bot');
  assert.deepEqual(io.upCalls, [['--model', presets.presets.tiny.tag]]);
  const none = makeIo();
  await runSetup(['--yes', '--no-telegram'], none);
  assert.equal(parseEnv(none.file).get('TELEGRAM_ENABLED'), undefined);
});

test('missing docker prints per-OS help and stops', async () => {
  for (const [platform, re] of [['win32', /Docker Desktop/], ['darwin', /Docker Desktop/], ['linux', /systemctl/]]) {
    const io = makeIo({ docker: { ok: false, why: 'Docker is not installed.' } });
    io.platform = platform;
    await assert.rejects(runSetup(['--yes'], io), /Docker is not ready/);
    assert.match(io.logs.join('\n'), re);
    assert.equal(io.upCalls.length, 0);
  }
});

test('GPU message and unknown flags', async () => {
  const io = makeIo({ docker: { ok: true, gpu: true } });
  await runSetup(['--yes', '--no-telegram'], io);
  assert.match(io.logs.join('\n'), /NVIDIA.*fast/);
  assert.throws(() => parseSetupFlags(['--bogus']), /Unknown option/);
});

// ---- Gmail / Calendar, permissions, proactive ----
const APP_PW = 'abcdwxyzefghmnop';
const APP_PW_SPACED = 'abcd wxyz efgh mnop';
const CAL = 'https://calendar.google.com/calendar/ical/me%40gmail.com/private-0123456789abcdef/basic.ics';
// answers: model, telegram(2 = skip), then mail yes
const mailIo = (extra = {}) => {
  const calls = [];
  const io = makeIo({ answers: ['', '2', 'y', 'me@gmail.com'], hidden: [APP_PW_SPACED, CAL], ...extra });
  io.testMailLogin = extra.testMailLogin ?? (async a => { calls.push(a); return { ok: true }; });
  io.calls = calls;
  return io;
};
const noSecrets = io => { const all = everything(io); for (const s of [APP_PW, APP_PW_SPACED, CAL, 'private-0123456789abcdef']) assert.ok(!all.includes(s), `leaked ${s}`); };

test('mail: address, spaced app password and calendar link are validated and saved', async () => {
  const io = mailIo();
  const r = await runSetup([], io);
  assert.deepEqual(io.calls, [{ host: 'imap.gmail.com', port: 993, user: 'me@gmail.com', password: APP_PW }]);
  const e = parseEnv(io.file);
  assert.equal(e.get('MAIL_USER'), 'me@gmail.com');
  assert.equal(e.get('MAIL_APP_PASSWORD'), APP_PW);
  assert.equal(e.get('CALENDAR_ICS_URLS'), CAL);
  assert.ok(r.mail && r.calendar);
  assert.match(io.logs.join('\n'), /myaccount\.google\.com\/apppasswords/);
  assert.match(io.logs.join('\n'), /Secret address in iCal format/);
  noSecrets(io);
});

test('mail: pressing Enter skips everything and saves nothing', async () => {
  const io = makeIo({ answers: ['', '2'] });
  await runSetup([], io);
  const e = parseEnv(io.file);
  for (const k of ['MAIL_USER', 'MAIL_APP_PASSWORD', 'CALENDAR_ICS_URLS']) assert.equal(e.get(k), undefined);
});

test('mail: wrong password gets a friendly error and three tries, then Gmail is skipped', async () => {
  const bad = async () => ({ ok: false, error: `AUTHENTICATIONFAILED for ${APP_PW}` });
  const io = mailIo({ testMailLogin: bad, hidden: [APP_PW, APP_PW, APP_PW, ''] });
  await runSetup([], io);
  assert.equal(parseEnv(io.file).get('MAIL_APP_PASSWORD'), undefined);
  assert.match(io.logs.join('\n'), /did not accept/);
  noSecrets(io);
});

test('mail: second try can succeed', async () => {
  let n = 0;
  const io = mailIo({ testMailLogin: async () => (++n === 1 ? { ok: false, error: 'no' } : { ok: true }), hidden: ['wrongwrongwrongwrong', APP_PW, CAL] });
  await runSetup([], io);
  assert.equal(parseEnv(io.file).get('MAIL_APP_PASSWORD'), APP_PW);
  assert.equal(n, 2);
});

test('mail: when the check cannot run, it says so and asks before saving', async () => {
  const boom = async () => { throw new Error(`Cannot find module, pw ${APP_PW}`); };
  const no = mailIo({ testMailLogin: boom, answers: ['', '2', 'y', 'me@gmail.com', 'n'], hidden: [APP_PW, ''] });
  await runSetup([], no);
  assert.match(no.logs.join('\n'), /check was skipped/);
  assert.equal(parseEnv(no.file).get('MAIL_APP_PASSWORD'), undefined);
  noSecrets(no);
  const yes = mailIo({ testMailLogin: boom, answers: ['', '2', 'y', 'me@gmail.com', 'y'], hidden: [APP_PW, ''] });
  await runSetup([], yes);
  assert.equal(parseEnv(yes.file).get('MAIL_APP_PASSWORD'), APP_PW);
  noSecrets(yes);
});

test('calendar link must start with https://', async () => {
  const io = mailIo({ hidden: [APP_PW, 'http://insecure.example/x.ics', 'not a link', CAL] });
  await runSetup([], io);
  assert.match(io.logs.join('\n'), /must start with https/);
  assert.equal(parseEnv(io.file).get('CALENDAR_ICS_URLS'), CAL);
  noSecrets(io);
  const none = mailIo({ hidden: [APP_PW, 'ftp://x', 'x', 'y'] });
  await runSetup([], none);
  assert.equal(parseEnv(none.file).get('CALENDAR_ICS_URLS'), undefined);
});

test('mail: a bad address is re-asked', async () => {
  const io = mailIo({ answers: ['', '2', 'y', 'nope', 'me@gmail.com'] });
  await runSetup([], io);
  assert.match(io.logs.join('\n'), /does not look like an email/);
  assert.equal(parseEnv(io.file).get('MAIL_USER'), 'me@gmail.com');
});

test('mail flags work without prompts and never leak', async () => {
  const calls = [];
  const io = makeIo({ procEnv: { GP: APP_PW_SPACED, CU: CAL } });
  io.testMailLogin = async a => { calls.push(a); return { ok: true }; };
  await runSetup(['--yes', '--no-telegram', '--mail-user', 'me@gmail.com', '--mail-password-env', 'GP', '--calendar-url-env', 'CU'], io);
  assert.equal(io.asked.length, 0);
  assert.equal(calls[0].password, APP_PW);
  const e = parseEnv(io.file);
  assert.equal(e.get('MAIL_APP_PASSWORD'), APP_PW);
  assert.equal(e.get('CALENDAR_ICS_URLS'), CAL);
  noSecrets(io);
  const bad = makeIo({ procEnv: { GP: APP_PW } });
  bad.testMailLogin = async () => ({ ok: false, error: APP_PW });
  await assert.rejects(runSetup(['--yes', '--no-telegram', '--mail-user', 'me@gmail.com', '--mail-password-env', 'GP'], bad), e => { assert.ok(!e.message.includes(APP_PW)); return true; });
  const http = makeIo({ procEnv: { CU: 'http://x' } });
  await assert.rejects(runSetup(['--yes', '--no-telegram', '--calendar-url-env', 'CU'], http), /https:\/\//);
});

test('--no-mail keeps saved mail settings and re-runs keep them on Enter', async () => {
  const first = mailIo();
  await runSetup([], first);
  const again = makeIo({ env: first.file, answers: ['', '2', ''] });
  await runSetup([], again);
  const e = parseEnv(again.file);
  assert.equal(e.get('MAIL_APP_PASSWORD'), APP_PW);
  assert.equal(e.get('CALENDAR_ICS_URLS'), CAL);
  noSecrets(again);
  const nm = makeIo({ env: first.file });
  await runSetup(['--yes', '--no-telegram', '--no-mail'], nm);
  assert.equal(parseEnv(nm.file).get('MAIL_USER'), 'me@gmail.com');
});

test('permission style: menu choices map to APPROVAL_MODE, none warns', async () => {
  const mode = async (a, flags = []) => { const io = makeIo({ answers: ['', '2', '', ...a] }); await runSetup(flags, io); return io; };
  assert.equal(parseEnv((await mode([''])).file).get('APPROVAL_MODE'), 'minimal');
  assert.equal(parseEnv((await mode(['1'])).file).get('APPROVAL_MODE'), 'minimal');
  const none = await mode(['2']);
  assert.equal(parseEnv(none.file).get('APPROVAL_MODE'), 'none');
  assert.match(none.logs.join('\n'), /Warning: it will act on its own/);
  assert.equal(parseEnv((await mode(['3'])).file).get('APPROVAL_MODE'), 'all');
  assert.equal(parseEnv((await mode(['9', '3'])).file).get('APPROVAL_MODE'), 'all');
  assert.equal(parseEnv((await mode([], ['--approval-mode', 'none'])).file).get('APPROVAL_MODE'), 'none');
  assert.throws(() => parseSetupFlags(['--approval-mode', 'yolo']), /approval-mode/);
});

test('message frequency: menu choices map to PROACTIVE_MODE', async () => {
  const mode = async (a, flags = []) => { const io = makeIo({ answers: ['', '2', '', '', ...a] }); await runSetup(flags, io); return parseEnv(io.file).get('PROACTIVE_MODE'); };
  assert.equal(await mode(['']), 'balanced');
  assert.equal(await mode(['2']), 'minimal');
  assert.equal(await mode(['3']), 'chatty');
  assert.equal(await mode(['4']), 'off');
  assert.equal(await mode([], ['--proactive-mode', 'chatty']), 'chatty');
  assert.throws(() => parseSetupFlags(['--proactive-mode', 'loud']), /proactive-mode/);
});

test('re-run keeps earlier permission and frequency choices', async () => {
  const first = makeIo({ answers: ['', '2', '', '3', '4'] });
  await runSetup([], first);
  const again = makeIo({ env: first.file, answers: ['', '2', '', '', ''] });
  await runSetup([], again);
  assert.equal(parseEnv(again.file).get('APPROVAL_MODE'), 'all');
  assert.equal(parseEnv(again.file).get('PROACTIVE_MODE'), 'off');
  const yes = makeIo({ env: first.file });
  await runSetup(['--yes', '--no-telegram'], yes);
  assert.equal(parseEnv(yes.file).get('APPROVAL_MODE'), 'all');
});

test('SECRETS_KEY is generated once (48 hex), kept, and never printed', async () => {
  const io = makeIo({ answers: ['', '2'] });
  await runSetup([], io);
  const k = parseEnv(io.file).get('SECRETS_KEY');
  assert.match(k, /^[0-9a-f]{48}$/);
  assert.ok(!everything(io).includes(k));
  const again = makeIo({ env: io.file, answers: ['', '2'] });
  await runSetup([], again);
  assert.equal(parseEnv(again.file).get('SECRETS_KEY'), k);
});

test('final box mentions Live view, vm:secret and Telegram messages', async () => {
  const io = makeIo({ answers: ['', '2'] });
  await runSetup([], io);
  const t = io.logs.join('\n');
  assert.match(t, /Live view/);
  assert.match(t, /npm run vm:secret -- set <name>/);
  assert.match(t, /Telegram/);
});

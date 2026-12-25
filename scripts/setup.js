import { readFile, writeFile, mkdir, chmod } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

// Same patterns as src/config.js.
const TELEGRAM_TOKEN = /^\d{5,16}:[A-Za-z0-9_-]{30,60}$/;
const DEFAULT_MODEL = 'huihui_ai/qwen3-abliterated:4b';

export function generateToken() { return randomBytes(32).toString('hex'); }

export function localTimezone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

function validTimezone(value) {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
}

export function parseOwnerIds(value) {
  return String(value ?? '').split(',').map(v => v.trim()).filter(Boolean);
}

/** Returns an array of problem descriptions. Never echoes secret values. */
export function validateAnswers(answers = {}) {
  const issues = [];
  const model = String(answers.modelName ?? DEFAULT_MODEL).trim();
  if (!model || model.length > 256 || /[\s\x00-\x1f]/.test(model)) issues.push('Model name must be 1-256 characters with no spaces');
  const tz = String(answers.timezone ?? '').trim();
  if (tz && !validTimezone(tz)) issues.push('Timezone must be a valid IANA name such as America/New_York');
  if (answers.shellEnabled !== undefined && typeof answers.shellEnabled !== 'boolean') issues.push('Shell choice must be yes or no');
  if (answers.telegramEnabled) {
    if (!TELEGRAM_TOKEN.test(String(answers.telegramBotToken ?? '').trim())) issues.push('Telegram bot token must look like a BotFather token');
    const ids = parseOwnerIds(answers.telegramOwnerIds).map(Number);
    if (!ids.length) issues.push('Telegram needs at least one owner user id');
    else if (ids.some(id => !Number.isSafeInteger(id) || id <= 0)) issues.push('Telegram owner ids must be comma-separated positive numbers');
  }
  const remote = String(answers.remoteWorkerUrl ?? '').trim();
  if (remote) {
    try {
      const u = new URL(remote);
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error();
    } catch { issues.push('Remote worker URL must be an http(s) URL without credentials, query, or fragment'); }
    if (/[\r\n]/.test(String(answers.remoteWorkerToken ?? ''))) issues.push('Remote worker token must not contain line breaks');
  }
  if (answers.adminToken !== undefined && (String(answers.adminToken).length < 32 || /\s/.test(String(answers.adminToken)))) issues.push('Admin token must be at least 32 characters without whitespace');
  return issues;
}

function setKey(lines, key, value) {
  const pattern = new RegExp(`^${key}=.*$`);
  const index = lines.findIndex(line => pattern.test(line));
  if (index >= 0) lines[index] = `${key}=${value}`;
  else lines.push(`${key}=${value}`);
}

/**
 * Builds .env text from answers. Pure apart from token generation when
 * answers.adminToken is absent. Throws (without secrets) on invalid answers.
 */
export function buildEnv(answers = {}, template = '') {
  const adminToken = answers.adminToken ?? generateToken();
  const issues = validateAnswers({ ...answers, adminToken });
  if (issues.length) throw new Error(`Invalid answers: ${issues.join('; ')}`);
  const lines = String(template).replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  setKey(lines, 'ADMIN_TOKEN', adminToken);
  setKey(lines, 'MODEL_NAME', String(answers.modelName ?? DEFAULT_MODEL).trim());
  setKey(lines, 'SHELL_ENABLED', String(answers.shellEnabled ?? true));
  setKey(lines, 'TIMEZONE', String(answers.timezone ?? '').trim());
  setKey(lines, 'TELEGRAM_ENABLED', String(Boolean(answers.telegramEnabled)));
  if (answers.telegramEnabled) {
    setKey(lines, 'TELEGRAM_BOT_TOKEN', String(answers.telegramBotToken).trim());
    setKey(lines, 'TELEGRAM_OWNER_IDS', parseOwnerIds(answers.telegramOwnerIds).join(','));
  }
  const remote = String(answers.remoteWorkerUrl ?? '').trim();
  if (remote) {
    setKey(lines, 'REMOTE_WORKER_URL', remote);
    if (answers.remoteWorkerToken) setKey(lines, 'REMOTE_WORKER_TOKEN', String(answers.remoteWorkerToken).trim());
  }
  return `${lines.join('\n')}\n`;
}

/** Refuses secrets on the command line. Returns { options } or { error }. */
export function parseArgs(argv = []) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('-')) {
      if (TELEGRAM_TOKEN.test(arg)) return { error: 'Do not put keys on the command line. Setup asks for them at a hidden prompt.' };
      return { error: `Unexpected argument: ${arg.slice(0, 40)}` };
    }
    const [name, inline] = arg.replace(/^--?/, '').split(/=(.*)/s);
    if (/(token|key|secret|password|owner)/i.test(name)) return { error: 'Do not put keys on the command line. Setup asks for them at a hidden prompt (or SETUP_TELEGRAM_* environment variables when non-interactive).' };
    const value = () => (inline !== undefined ? inline : argv[++i]);
    switch (name) {
      case 'y': case 'yes': case 'non-interactive': options.nonInteractive = true; break;
      case 'model': options.modelName = value(); break;
      case 'telegram': options.telegramEnabled = true; break;
      case 'no-telegram': options.telegramEnabled = false; break;
      case 'shell': options.shellEnabled = true; break;
      case 'no-shell': options.shellEnabled = false; break;
      case 'timezone': options.timezone = value(); break;
      case 'remote-url': options.remoteWorkerUrl = value(); break;
      case 'doctor': options.runDoctor = true; break;
      case 'no-doctor': options.runDoctor = false; break;
      case 'dir': options.cwd = value(); break;
      default: return { error: `Unknown option: --${name.slice(0, 30)}` };
    }
  }
  return { options };
}

async function hardenPermissions(envPath) {
  try { await chmod(envPath, 0o600); } catch { /* best effort */ }
  if (process.platform === 'win32') {
    await new Promise(resolve => {
      try {
        execFile('icacls', [envPath, '/inheritance:r', '/grant:r', `${os.userInfo().username}:F`], { windowsHide: true, timeout: 10000 }, () => resolve());
      } catch { resolve(); }
    });
  }
}

function defaultDoctor(cwd, envFile) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [`--env-file=${envFile}`, path.join(cwd, 'scripts', 'doctor.js')], { cwd, stdio: 'inherit' });
    child.on('error', () => resolve(false));
    child.on('exit', code => resolve(code === 0));
  });
}

/** Real prompts. Hidden input uses raw mode on a TTY; refuses to echo otherwise. */
export function createTerminalIo(input = process.stdin, output = process.stdout) {
  const rl = readline.createInterface({ input, output, terminal: false });
  const lines = [];
  const waiters = [];
  rl.on('line', line => { const w = waiters.shift(); if (w) w(line); else lines.push(line); });
  rl.on('close', () => { while (waiters.length) waiters.shift()(''); });
  const nextLine = () => new Promise(resolve => { if (lines.length) resolve(lines.shift()); else waiters.push(resolve); });
  return {
    write: text => output.write(`${text}\n`),
    async ask(question, fallback = '') {
      output.write(fallback ? `${question} [${fallback}] ` : `${question} `);
      const answer = (await nextLine()).trim();
      return answer || fallback;
    },
    async askHidden(question) {
      output.write(`${question} (input hidden) `);
      if (!input.isTTY) { output.write('\n'); return (await nextLine()).trim(); }
      rl.pause();
      return new Promise(resolve => {
        let value = '';
        const onData = chunk => {
          for (const ch of chunk.toString('utf8')) {
            if (ch === '\r' || ch === '\n' || ch === '\u0004') { input.setRawMode(false); input.off('data', onData); output.write('\n'); rl.resume(); return resolve(value.trim()); }
            if (ch === '\u0003') { input.setRawMode(false); output.write('\n'); process.exit(130); }
            if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
            else if (ch >= ' ') value += ch;
          }
        };
        input.setRawMode(true); input.resume(); input.on('data', onData);
      });
    },
    close: () => rl.close(),
  };
}

const yes = value => /^(y|yes|true|1)$/i.test(String(value).trim());

async function gather(options, io, env) {
  const answers = {
    modelName: options.modelName ?? DEFAULT_MODEL,
    shellEnabled: options.shellEnabled ?? true,
    timezone: options.timezone ?? localTimezone(),
    telegramEnabled: options.telegramEnabled ?? false,
    remoteWorkerUrl: options.remoteWorkerUrl ?? '',
  };
  if (options.nonInteractive) {
    if (answers.telegramEnabled) {
      answers.telegramBotToken = env.SETUP_TELEGRAM_BOT_TOKEN ?? '';
      answers.telegramOwnerIds = env.SETUP_TELEGRAM_OWNER_IDS ?? '';
    }
    if (answers.remoteWorkerUrl && env.SETUP_REMOTE_WORKER_TOKEN) answers.remoteWorkerToken = env.SETUP_REMOTE_WORKER_TOKEN;
    return answers;
  }
  io.write('Answer a few questions. Press Enter to accept the safe default shown in brackets.\n');
  if (options.modelName === undefined) answers.modelName = await io.ask('Local model name (must be pulled in Ollama)?', DEFAULT_MODEL);
  if (options.telegramEnabled === undefined) answers.telegramEnabled = yes(await io.ask('Enable the free Telegram channel? (y/N)', 'n'));
  if (answers.telegramEnabled) {
    io.write('Create a bot with @BotFather and find your numeric id with @userinfobot. See docs/QUICKSTART.md.');
    answers.telegramBotToken = await io.askHidden('Telegram bot token?');
    answers.telegramOwnerIds = await io.askHidden('Your numeric Telegram user id?');
  }
  if (options.shellEnabled === undefined) {
    io.write('WARNING: the shell tool runs commands as YOUR Windows user, with no per-command approval. Only the owner can send it work.');
    answers.shellEnabled = yes(await io.ask('Enable the shell tool? (Y/n)', 'y'));
  }
  if (options.timezone === undefined) answers.timezone = await io.ask('Timezone for reminders?', answers.timezone);
  if (options.remoteWorkerUrl === undefined) answers.remoteWorkerUrl = await io.ask('Remote worker URL on another PC you own (blank to skip)?', '');
  if (answers.remoteWorkerUrl) answers.remoteWorkerToken = await io.askHidden('Remote worker token (blank to skip)?');
  return answers;
}

export async function setup({
  cwd = process.cwd(), write = console.log, argv = [], io, env = process.env,
  runDoctor = defaultDoctor, harden = hardenPermissions, answers: preset, options: presetOptions,
} = {}) {
  const parsed = presetOptions ? { options: presetOptions } : parseArgs(argv);
  if (parsed.error) throw new Error(parsed.error);
  const options = parsed.options;
  const root = options.cwd ? path.resolve(cwd, options.cwd) : cwd;
  const ownIo = io ?? (options.nonInteractive || preset || !process.stdin.isTTY ? { write, ask: async (_q, d = '') => d, askHidden: async () => '' } : createTerminalIo());
  const out = text => (io ? io.write(text) : write(text));
  try {
    const template = await readFile(path.join(root, '.env.example'), 'utf8').catch(() => '');
    const answers = preset ?? await gather(options, ownIo, env);
    const issues = validateAnswers(answers);
    if (issues.length) { for (const issue of issues) out(`Problem: ${issue}`); throw new Error('Setup answers need attention; nothing was written.'); }
    const contents = buildEnv(answers, template);
    const mainPath = path.join(root, '.env');
    let envPath = mainPath, created = true;
    try { await writeFile(mainPath, contents, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      created = false;
      envPath = path.join(root, '.env.new');
      try { await writeFile(envPath, contents, { flag: 'wx', mode: 0o600 }); }
      catch (e2) { if (e2.code === 'EEXIST') throw new Error('.env and .env.new both exist. Move or delete .env.new, then run setup again.'); throw e2; }
    }
    await harden(envPath);
    await Promise.all(['data', 'workspace'].map(directory => mkdir(path.join(root, directory), { recursive: true })));
    if (created) out(`Created configuration: ${envPath}`);
    else out(`Your existing .env was left untouched. New settings were written to ${envPath}. Compare the two and copy what you want.`);
    out('Your admin token (dashboard password) is in that file. Keep the file private; never share or commit it.');
    out('Next steps:\n  1. npm.cmd run doctor\n  2. .\\scripts\\start-local.ps1\n  3. Open http://127.0.0.1:3210 and sign in with the token from .env\n  Full walkthrough: docs/QUICKSTART.md');
    let doctorOk;
    let wantDoctor = options.runDoctor;
    if (wantDoctor === undefined && !options.nonInteractive && !preset) wantDoctor = yes(await ownIo.ask('Run the doctor check now? (Y/n)', 'y'));
    if (wantDoctor) doctorOk = await runDoctor(root, envPath);
    return { created, envPath, doctorOk };
  } finally { if (!io) ownIo.close?.(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  setup({ argv: process.argv.slice(2) }).catch(error => {
    console.error(`Setup stopped: ${String(error.message).slice(0, 300)}`);
    process.exitCode = 1;
  });
}

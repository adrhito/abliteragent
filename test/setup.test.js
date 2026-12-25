import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildEnv, validateAnswers, parseArgs, setup } from '../scripts/setup.js';
import { loadConfig } from '../src/config.js';

const BOT = '1234567890:AAH_abcdefghijklmnopqrstuvwxyz0123456';
const TEMPLATE = 'ADMIN_TOKEN=\nMODEL_NAME=x\nSHELL_ENABLED=true\nTIMEZONE=\nTELEGRAM_ENABLED=false\nTELEGRAM_BOT_TOKEN=\nTELEGRAM_OWNER_IDS=\n';

async function tempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'setup-test-'));
  await writeFile(path.join(dir, '.env.example'), TEMPLATE);
  return dir;
}
function parse(text) {
  return Object.fromEntries(text.split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

test('generated admin token is strong, unique and accepted by loadConfig', () => {
  const a = parse(buildEnv({}, TEMPLATE)).ADMIN_TOKEN;
  const b = parse(buildEnv({}, TEMPLATE)).ADMIN_TOKEN;
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.doesNotThrow(() => loadConfig({ ADMIN_TOKEN: a }));
});

test('buildEnv applies answers and telegram only when enabled', () => {
  const off = parse(buildEnv({ modelName: 'm:1b', shellEnabled: false, timezone: 'UTC' }, TEMPLATE));
  assert.equal(off.MODEL_NAME, 'm:1b');
  assert.equal(off.SHELL_ENABLED, 'false');
  assert.equal(off.TELEGRAM_ENABLED, 'false');
  assert.equal(off.TELEGRAM_BOT_TOKEN, '');
  const on = parse(buildEnv({ telegramEnabled: true, telegramBotToken: BOT, telegramOwnerIds: '42, 43' }, TEMPLATE));
  assert.equal(on.TELEGRAM_ENABLED, 'true');
  assert.equal(on.TELEGRAM_OWNER_IDS, '42,43');
  assert.doesNotThrow(() => loadConfig({ ...on }));
});

test('validateAnswers reports problems without echoing secrets', () => {
  const issues = validateAnswers({ telegramEnabled: true, telegramBotToken: 'bad-secret-value', telegramOwnerIds: 'abc', timezone: 'Nope/Zone', remoteWorkerUrl: 'ftp://x', modelName: 'has space' });
  assert.ok(issues.length >= 5);
  assert.ok(!issues.join(' ').includes('bad-secret-value'));
  assert.deepEqual(validateAnswers({ modelName: 'a:b', timezone: 'UTC' }), []);
  assert.throws(() => buildEnv({ telegramEnabled: true, telegramBotToken: 'x' }, TEMPLATE), /Invalid answers/);
  assert.ok(validateAnswers({ adminToken: 'short' }).length);
});

test('values with line breaks cannot inject extra settings', () => {
  assert.throws(() => buildEnv({ modelName: 'a\nSHELL_ENABLED=false' }, TEMPLATE));
  assert.throws(() => buildEnv({ remoteWorkerUrl: 'https://h/', remoteWorkerToken: 'a\nB=c' }, TEMPLATE));
});

test('parseArgs refuses keys on the command line', () => {
  assert.ok(parseArgs(['--telegram-token=abc']).error);
  assert.ok(parseArgs(['--admin-token', 'x']).error);
  assert.ok(parseArgs([BOT]).error);
  assert.ok(parseArgs(['--owner-ids=1']).error);
  assert.deepEqual(parseArgs(['--yes', '--model=m:1', '--no-shell']).options, { nonInteractive: true, modelName: 'm:1', shellEnabled: false });
});

test('never overwrites an existing .env', async () => {
  const dir = await tempDir();
  try {
    await writeFile(path.join(dir, '.env'), 'ADMIN_TOKEN=keepme\n');
    const logs = [];
    const result = await setup({ cwd: dir, write: m => logs.push(m), argv: ['--yes'], harden: async () => {} });
    assert.equal(result.created, false);
    assert.equal(path.basename(result.envPath), '.env.new');
    assert.equal(await readFile(path.join(dir, '.env'), 'utf8'), 'ADMIN_TOKEN=keepme\n');
    assert.match(await readFile(result.envPath, 'utf8'), /^ADMIN_TOKEN=[0-9a-f]{64}$/m);
    await assert.rejects(setup({ cwd: dir, write: () => {}, argv: ['--yes'], harden: async () => {} }), /both exist/);
    assert.equal(await readFile(path.join(dir, '.env'), 'utf8'), 'ADMIN_TOKEN=keepme\n');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('interactive run uses injected hidden prompt and keeps secrets out of output', async () => {
  const dir = await tempDir();
  const out = [], asked = [], hidden = [];
  const answersQ = { 'Local model': 'tiny:1b', 'Enable the free Telegram': 'y', 'Enable the shell': 'n', 'Timezone': 'UTC', 'Remote worker URL': '', 'Run the doctor': 'y' };
  const io = {
    write: m => out.push(m),
    ask: async (q, d) => { asked.push(q); const k = Object.keys(answersQ).find(x => q.startsWith(x)); return k ? answersQ[k] : d; },
    askHidden: async q => { hidden.push(q); return /token/i.test(q) ? BOT : '987654'; },
  };
  let doctorArgs;
  try {
    const result = await setup({ cwd: dir, io, argv: [], harden: async () => {}, runDoctor: async (...a) => { doctorArgs = a; return true; } });
    assert.equal(result.created, true);
    assert.equal(result.doctorOk, true);
    assert.equal(doctorArgs[0], dir);
    assert.equal(hidden.length, 2);
    const env = parse(await readFile(path.join(dir, '.env'), 'utf8'));
    assert.equal(env.MODEL_NAME, 'tiny:1b');
    assert.equal(env.SHELL_ENABLED, 'false');
    assert.equal(env.TELEGRAM_OWNER_IDS, '987654');
    const printed = [...out, ...asked].join('\n');
    assert.ok(!printed.includes(BOT));
    assert.ok(!printed.includes(env.ADMIN_TOKEN));
    assert.ok(!printed.includes('987654'));
    assert.match(printed, /WARNING.*runs commands as YOUR/);
    assert.match(printed, /QUICKSTART/);
    if (process.platform !== 'win32') assert.equal((await stat(path.join(dir, '.env'))).mode & 0o077, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('invalid answers write nothing and name only the problem', async () => {
  const dir = await tempDir();
  const logs = [];
  try {
    await assert.rejects(setup({ cwd: dir, write: m => logs.push(m), argv: ['--yes', '--telegram'], env: { SETUP_TELEGRAM_BOT_TOKEN: 'nope-secret', SETUP_TELEGRAM_OWNER_IDS: '1' }, harden: async () => {} }), /nothing was written/);
    await assert.rejects(stat(path.join(dir, '.env')));
    assert.ok(!logs.join('\n').includes('nope-secret'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('non-interactive telegram reads secrets from environment, not argv', async () => {
  const dir = await tempDir();
  try {
    await setup({ cwd: dir, write: () => {}, argv: ['--yes', '--telegram', '--no-doctor'], env: { SETUP_TELEGRAM_BOT_TOKEN: BOT, SETUP_TELEGRAM_OWNER_IDS: '5551' }, harden: async () => {} });
    const env = parse(await readFile(path.join(dir, '.env'), 'utf8'));
    assert.equal(env.TELEGRAM_ENABLED, 'true');
    assert.equal(env.TELEGRAM_BOT_TOKEN, BOT);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

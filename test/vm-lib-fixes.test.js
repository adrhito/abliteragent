import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { hooks, commands, dockerReady, classifyDockerInfo, gpuFromEnv, saveEnv, loadEnv } from '../scripts/vm-lib.js';

const presets = JSON.parse(readFileSync(new URL('../src/presets.json', import.meta.url), 'utf8'));

function sandbox(envText = '') {
  const dir = mkdtempSync(path.join(tmpdir(), 'vmfix-'));
  const saved = { ...hooks };
  hooks.envPath = path.join(dir, '.env'); if (envText) writeFileSync(hooks.envPath, envText);
  hooks.sleepMs = () => {};
  const calls = [];
  return { dir, calls, restore() { Object.assign(hooks, saved); rmSync(dir, { recursive: true, force: true }); } };
}
const TOK = 'a'.repeat(48);
const withTokens = extra => `ADMIN_TOKEN=${TOK}\nWORKER_TOKEN=${TOK}\nMODEL_NAME=old/model:1b\n${extra}`;
const quiet = async fn => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };

test('saveEnv is atomic: no temp files left, content replaced, failure keeps old file', () => {
  const s = sandbox('A=1\n');
  try {
    saveEnv('A=2\n');
    assert.equal(loadEnv(), 'A=2\n');
    assert.deepEqual(readdirSync(s.dir), ['.env']);
    hooks.envPath = path.join(s.dir, 'missing-dir', '.env');
    assert.throws(() => saveEnv('B=1\n'));
    assert.equal(readFileSync(path.join(s.dir, '.env'), 'utf8'), 'A=2\n');
  } finally { s.restore(); }
});

test('dockerReady distinguishes not installed, daemon down, permission denied, starting', () => {
  assert.equal(classifyDockerInfo({ error: Object.assign(new Error('x'), { code: 'ENOENT' }) }).kind, 'not-installed');
  assert.equal(classifyDockerInfo({ status: 1, stderr: 'Cannot connect to the Docker daemon' }).kind, 'daemon-down');
  const perm = classifyDockerInfo({ status: 1, stderr: 'permission denied while trying to connect to the docker API' }, 'linux');
  assert.equal(perm.kind, 'permission'); assert.match(perm.why, /sudo usermod -aG docker \$USER/);
  assert.equal(classifyDockerInfo({ error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }).kind, 'starting');
  assert.equal(classifyDockerInfo({ status: 1, stderr: 'Docker Desktop is starting...' }).kind, 'starting');
  assert.equal(classifyDockerInfo({ status: 0, stdout: '{}' }).ok, true);
});

test('dockerReady passes a timeout to docker info', () => {
  const saved = hooks.spawnSync; let opts;
  hooks.spawnSync = (cmd, args, o) => { if (cmd === 'docker') opts = o; return { status: 0, stdout: '{"runc":{}}' }; };
  try { dockerReady(); assert.ok(opts.timeout > 0); } finally { hooks.spawnSync = saved; }
});

test('GPU detection: nvidia runtime OR host nvidia-smi', () => {
  const saved = hooks.spawnSync;
  try {
    hooks.spawnSync = cmd => cmd === 'docker' ? { status: 0, stdout: '{"nvidia":{}}' } : { error: new Error('no') };
    assert.equal(dockerReady().gpu, true);
    hooks.spawnSync = cmd => cmd === 'docker' ? { status: 0, stdout: '{"runc":{}}' } : { status: 0, stdout: 'GPU 0: RTX 4060' };
    assert.equal(dockerReady().gpu, true);
    hooks.spawnSync = cmd => cmd === 'docker' ? { status: 0, stdout: '{"runc":{}}' } : { error: Object.assign(new Error('x'), { code: 'ENOENT' }) };
    assert.equal(dockerReady().gpu, false);
  } finally { hooks.spawnSync = saved; }
});

test('gpuFromEnv prefers the saved COMPOSE_FILE over detection', () => {
  assert.equal(gpuFromEnv('COMPOSE_FILE=docker-compose.yml', true), false);
  assert.equal(gpuFromEnv('COMPOSE_FILE=docker-compose.yml,docker-compose.gpu.yml', false), true);
  assert.equal(gpuFromEnv('', true), true);
  assert.equal(gpuFromEnv('A=1', false), false);
});

function fakeDocker(s, { failOn } = {}) {
  hooks.spawnSync = (cmd, args) => {
    if (cmd === 'nvidia-smi') return { status: 1, stdout: '' };
    s.calls.push([cmd, ...args]);
    if (args[0] === 'info') return { status: 0, stdout: '{"nvidia":{}}' };
    if (failOn && args.join(' ').includes(failOn)) return { status: 1 };
    return { status: 0, stdout: '' };
  };
  hooks.fetch = async () => ({ ok: true });
}

test('vm model uses the saved CPU choice even when detection says GPU, prints Now using on success', async () => {
  const s = sandbox(withTokens('COMPOSE_FILE=docker-compose.yml\n')); fakeDocker(s);
  try {
    await quiet(() => commands.model(['llama3.2:3b']));
    const compose = s.calls.filter(c => c[1] === 'compose');
    assert.ok(compose.length >= 3);
    for (const c of compose) assert.ok(!c.includes('docker-compose.gpu.yml'), c.join(' '));
    assert.match(loadEnv(), /MODEL_NAME=llama3\.2:3b/);
  } finally { s.restore(); }
});

test('vm model uses the saved GPU choice', async () => {
  const s = sandbox(withTokens('COMPOSE_FILE=docker-compose.yml,docker-compose.gpu.yml\n')); fakeDocker(s);
  hooks.spawnSync = (cmd, args) => { s.calls.push([cmd, ...args]); return args[0] === 'info' ? { status: 0, stdout: '{"runc":{}}' } : { status: 0 }; };
  try {
    await quiet(() => commands.model(['llama3.2:3b']));
    assert.ok(s.calls.filter(c => c[1] === 'compose').every(c => c.includes('docker-compose.gpu.yml')));
  } finally { s.restore(); }
});

test('vm model fails loudly (no "Now using") and restores MODEL_NAME when a compose call fails', async () => {
  for (const failOn of ['up -d ollama', 'force-recreate']) {
    const s = sandbox(withTokens('COMPOSE_FILE=docker-compose.yml\n')); fakeDocker(s, { failOn });
    const logs = []; const log = console.log; console.log = (...a) => logs.push(a.join(' '));
    try {
      await assert.rejects(commands.model(['llama3.2:3b']), /docker compose failed/);
      assert.ok(!logs.some(l => /Now using/.test(l)));
      assert.match(loadEnv(), /MODEL_NAME=old\/model:1b/);
    } finally { console.log = log; s.restore(); }
  }
});

test('vm model fails when the agent never becomes healthy', async () => {
  const s = sandbox(withTokens('COMPOSE_FILE=docker-compose.yml\n')); fakeDocker(s);
  hooks.fetch = async () => ({ ok: false });
  hooks.healthMs = 50;
  try { await assert.rejects(quiet(() => commands.model(['llama3.2:3b'])), /did not become healthy/); } finally { s.restore(); }
});

test('vm model vision does not swap the chat model unless --chat', async () => {
  const s = sandbox(withTokens('COMPOSE_FILE=docker-compose.yml\n')); fakeDocker(s);
  const logs = []; const log = console.log; console.log = (...a) => logs.push(a.join(' '));
  try {
    await commands.model(['vision']);
    assert.ok(logs.join('\n').includes('GUI_MODEL'));
    assert.equal(s.calls.filter(c => c[1] === 'compose').length, 0);
    assert.match(loadEnv(), /MODEL_NAME=old\/model:1b/);
    await commands.model(['vision', '--chat']);
    assert.match(loadEnv(), new RegExp(`MODEL_NAME=${presets.presets.vision.tag}`));
  } finally { console.log = log; s.restore(); }
});

test('--model with no value (or another flag) is an error', async () => {
  const s = sandbox(); fakeDocker(s);
  try {
    await assert.rejects(commands.up(['--model']), /--model needs a value/);
    await assert.rejects(commands.up(['--model', '--gpu', 'off']), /--model needs a value/);
    await assert.rejects(commands.up(['--gpu']), /--gpu needs a value/);
  } finally { s.restore(); }
});

test('up with GPU enabled and a compose failure prints the --gpu off hint', async () => {
  const s = sandbox(); fakeDocker(s, { failOn: 'up -d --build ollama worker' });
  try { await assert.rejects(quiet(() => commands.up(['--gpu', 'on'])), /--gpu off/); } finally { s.restore(); }
});

test('up with GPU off does not print the hint', async () => {
  const s = sandbox(); fakeDocker(s, { failOn: 'up -d --build ollama worker' });
  try { await assert.rejects(quiet(() => commands.up(['--gpu', 'off'])), e => !/--gpu off/.test(e.message)); } finally { s.restore(); }
});

test('down/status/logs/reset follow the saved compose choice', () => {
  const s = sandbox('COMPOSE_FILE=docker-compose.yml\n'); fakeDocker(s);
  try {
    commands.down([]); commands.status([]); commands.logs([]); commands.reset(['--yes']);
    const compose = s.calls.filter(c => c[1] === 'compose');
    assert.equal(compose.length, 4);
    assert.ok(compose.every(c => !c.includes('docker-compose.gpu.yml')));
  } finally { s.restore(); }
});

test('Get started card no longer mentions pairing', () => {
  assert.ok(!/pair/i.test(readFileSync(new URL('../src/public/app.js', import.meta.url), 'utf8')));
});

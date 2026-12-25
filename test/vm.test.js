import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveModel, parseEnv, setEnvKey } from '../scripts/vm.js';

const presets = JSON.parse(readFileSync(new URL('../src/presets.json', import.meta.url), 'utf8'));

test('presets resolve to tags and the default exists', () => {
  assert.ok(presets.presets[presets.default]);
  assert.equal(resolveModel(undefined), presets.presets[presets.default].tag);
  assert.equal(resolveModel('tiny'), presets.presets.tiny.tag);
});

test('any valid Ollama tag is accepted, so users can pick their own model', () => {
  assert.equal(resolveModel('llama3.2:3b'), 'llama3.2:3b');
  assert.equal(resolveModel('someone/custom-model:q4_K_M'), 'someone/custom-model:q4_K_M');
});

test('malformed or hostile model names are rejected', () => {
  for (const bad of ['', 'a b', 'x;rm -rf /', '$(id)', '../x', 'a'.repeat(300), 'x\nMODEL=y', '-flag']) {
    assert.throws(() => resolveModel(bad), /not a preset|valid Ollama/, JSON.stringify(bad));
  }
});

test('every preset tag is itself a valid tag', () => {
  for (const p of Object.values(presets.presets)) assert.doesNotThrow(() => resolveModel(p.tag));
});

test('env editing replaces, appends and never duplicates keys', () => {
  let t = 'A=1\nMODEL_NAME=old\n';
  t = setEnvKey(t, 'MODEL_NAME', 'new');
  t = setEnvKey(t, 'WORKER_TOKEN', 'abc');
  const env = parseEnv(t);
  assert.equal(env.get('MODEL_NAME'), 'new');
  assert.equal(env.get('A'), '1');
  assert.equal(env.get('WORKER_TOKEN'), 'abc');
  assert.equal(t.match(/MODEL_NAME/g).length, 1);
});

test('compose publishes only the dashboard, only on loopback, and never the worker or model server', () => {
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  const ports = [...compose.matchAll(/^\s+- "([^"]*:\d+)"/gm)].map(m => m[1]);
  assert.deepEqual(ports, ['127.0.0.1:${DASHBOARD_PORT:-3210}:3210']);
});

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/^\s*#.*$/gm, '').replace(/\s+#.*$/gm, '');
const serviceBlock = (text, name) => {
  const m = new RegExp(`^  ${name}:\\n((?:    .*\\n|\\s*\\n)+)`, 'm').exec(text);
  assert.ok(m, `service ${name} present`);
  return m[1];
};

test('worker shares no network with ollama; the agent joins both', () => {
  const compose = read('../docker-compose.yml');
  assert.match(serviceBlock(compose, 'worker'), /networks: \[worker_net\]/);
  assert.match(serviceBlock(compose, 'ollama'), /networks: \[model_net\]/);
  assert.match(serviceBlock(compose, 'agent'), /networks: \[worker_net, model_net\]/);
  assert.doesNotMatch(compose, /networks:\s*\[private\]/);
});

test('compose avoids newer-only syntax and never forwards the whole host .env', () => {
  const compose = read('../docker-compose.yml');
  assert.doesNotMatch(compose, /required:\s*false/);
  assert.doesNotMatch(compose, /^\s*env_file:/m);
  assert.doesNotMatch(compose, /COMPOSE_/);
});

test('tokens never block teardown commands', () => {
  const compose = read('../docker-compose.yml');
  assert.doesNotMatch(compose, /\$\{(ADMIN|WORKER)_TOKEN:\?/);
  const entry = read('../docker/worker-entrypoint.sh');
  assert.match(entry, /WORKER_TOKEN/);
  assert.match(entry, /exit 1/);
});

test('only loopback ports are published, including the opt-in webhook override', () => {
  for (const file of ['../docker-compose.yml', '../docker/compose.webhook.yml']) {
    const text = read(file);
    for (const m of text.matchAll(/^\s+- "([^"]*:\d+)"/gm)) assert.match(m[1], /^(127\.0\.0\.1|\$\{WEBHOOK_PUBLISH:-127\.0\.0\.1\}):/, `${file}: ${m[1]}`);
  }
  assert.doesNotMatch(read('../docker-compose.yml'), /3211/);
});

test('ollama is hardened without losing the GPU reservation', () => {
  assert.match(serviceBlock(read('../docker-compose.yml'), 'ollama'), /no-new-privileges/);
  assert.match(read('../docker-compose.gpu.yml'), /driver: nvidia/);
});

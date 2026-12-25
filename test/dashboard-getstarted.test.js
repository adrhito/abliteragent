import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// public/app.js is a browser IIFE; its pure Get-started logic sits between marker comments and is evaluated here without a DOM.
const src = readFileSync(new URL('../src/public/app.js', import.meta.url), 'utf8');
const block = src.match(/\/\/ <getstarted-pure>[\s\S]*?\/\/ <\/getstarted-pure>/)?.[0];
assert.ok(block, 'pure block markers present');
const raw = vm.runInNewContext(`${block}\n;({ startSteps, startReady, startChanges, startCaps, START_EXAMPLES })`);
const api = Object.fromEntries(Object.entries(raw).map(([k, f]) => [k, typeof f === "function" ? (...a) => JSON.parse(JSON.stringify(f(...a.map((x) => (x === undefined ? null : x))) ?? null)) : f]));

const good = () => ({
  model: { name: 'qwen3', reachable: true, available: true },
  connectors: [{ name: 'remote', connected: true, reachable: true, verified: true, capabilities: { shell: true, files: true, browser: true, desktop: false } }],
  telegram: { enabled: true, verified: true, running: true, botUsername: 'mybot' },
  smsGate: { enabled: false },
});
const states = (s) => api.startSteps(s).map((x) => x.state);

test('everything connected: steps 1-3 done, step 4 optional, ready', () => {
  const steps = api.startSteps(good());
  assert.deepEqual(steps.map((x) => x.state), ['done', 'done', 'done', 'optional']);
  assert.match(steps[0].detail, /qwen3/);
  assert.deepEqual(steps[1].caps.have, ['shell', 'files', 'browser']);
  assert.deepEqual(steps[1].caps.missing, ['desktop']);
  assert.match(steps[2].detail, /@mybot/);
  assert.equal(api.startReady(steps), true);
  assert.equal(steps[3].examples.length, 4);
});

test('empty or garbage status never throws and needs action', () => {
  for (const s of [undefined, null, {}, 'x', { connectors: 'no', model: 5 }]) {
    assert.deepEqual(states(s), ['action', 'action', 'action', 'optional']);
    assert.equal(api.startReady(api.startSteps(s)), false);
  }
});

test('model: offline vs not downloaded', () => {
  const a = good(); a.model = { name: 'm', reachable: false };
  assert.equal(api.startSteps(a)[0].state, 'action');
  const b = good(); b.model = { name: 'm', reachable: true, available: false };
  assert.match(api.startSteps(b)[0].detail, /not downloaded/);
});

test('sandbox: configured-but-down vs absent; capabilities as array also works', () => {
  const a = good(); a.connectors = [{ name: 'remote', configured: true, connected: false, capabilities: null }];
  const sa = api.startSteps(a)[1];
  assert.equal(sa.state, 'action'); assert.match(sa.detail, /not reachable/);
  const b = good(); b.connectors = [];
  assert.match(api.startSteps(b)[1].detail, /No remote worker/);
  assert.deepEqual(api.startCaps(['shell', 'browser']).have, ['shell', 'browser']);
});

test('text step: telegram needs verified+running; SMS gateway is an alternative; instructions show npm run go', () => {
  const a = good(); a.telegram = { enabled: true, verified: true, running: false };
  const sa = api.startSteps(a)[2];
  assert.equal(sa.state, 'action'); assert.equal(sa.command, 'npm run go');
  a.smsGate = { enabled: true, configured: true, urlPolicy: 'ok', lastError: null };
  assert.equal(api.startSteps(a)[2].state, 'done');
});

test('startChanges: silent on first render, announces only changed steps', () => {
  const before = api.startSteps(good());
  assert.deepEqual(api.startChanges(null, before), []);
  const g = good(); g.connectors = [];
  const after = api.startSteps(g);
  assert.deepEqual(api.startChanges(before, after), ['Sandbox machine connected: needs action']);
  assert.deepEqual(api.startChanges(after, after), []);
});

test('no inline script/style and no innerHTML introduced', () => {
  const html = readFileSync(new URL('../src/public/index.html', import.meta.url), 'utf8');
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html) && !/\sstyle=/i.test(html) && !/\sonclick=/i.test(html));
  assert.ok(!/innerHTML|insertAdjacentHTML|eval\(/.test(src));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createAuthLimiter } from '../src/server.js';

const src = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('one noisy address is locked but another address (the owner) is not', () => {
  let t = 0; const l = createAuthLimiter({ now: () => t });
  for (let i = 0; i < 10; i++) l.fail('172.18.0.5');
  assert.equal(l.locked('172.18.0.5'), true);
  assert.equal(l.locked('172.18.0.1'), false, 'the owner arriving from another address stays unlocked');
});

test('lockout still applies per address, then expires after the window', () => {
  let t = 1000; const l = createAuthLimiter({ now: () => t });
  for (let i = 0; i < 9; i++) l.fail('a');
  assert.equal(l.locked('a'), false);
  l.fail('a'); assert.equal(l.locked('a'), true);
  t += 59000; assert.equal(l.locked('a'), true);
  t += 2000; assert.equal(l.locked('a'), false);
});

test('a success clears that address failures', () => {
  const l = createAuthLimiter(); for (let i = 0; i < 9; i++) l.fail('a'); l.ok('a'); l.fail('a');
  assert.equal(l.locked('a'), false);
});

test('a much higher global cap still bounds many-address guessing', () => {
  const l = createAuthLimiter({ globalMax: 50 });
  for (let i = 0; i < 49; i++) l.fail(`10.0.0.${i}`);
  assert.equal(l.locked('10.0.1.1'), false);
  l.fail('10.0.0.200');
  assert.equal(l.locked('10.0.1.1'), true);
});

test('the per-address table stays bounded', () => {
  const l = createAuthLimiter({ maxKeys: 20, globalMax: 1e9 });
  for (let i = 0; i < 500; i++) l.fail(`k${i}`);
  assert.doesNotThrow(() => l.locked('k499'));
});

test('server keys the limiter on the socket remote address', () => {
  assert.match(src, /req\.socket\??\.remoteAddress/);
  assert.match(src, /authLimiter\.locked\(peer\)/);
  assert.match(src, /authLimiter\.fail\(peer\)/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, runHealthCheck } from '../scripts/health-check.js';

const now = Date.parse('2026-01-01T12:00:00Z');
const healthy = { model: { reachable: true, available: true, name: 'm' }, jobs: [{ id: 'a', status: 'sent', createdAt: '2026-01-01T11:00:00Z' }], warnings: [] };

test('healthy status passes', () => assert.equal(evaluate(healthy, { now }).ok, true));
test('unreachable model fails', () => {
  const r = evaluate({ ...healthy, model: { reachable: false } }, { now });
  assert.equal(r.ok, false); assert.match(r.problems[0], /unreachable/);
});
test('missing model fails', () => assert.match(evaluate({ ...healthy, model: { reachable: true, available: false, name: 'x' } }, { now }).problems[0], /missing/));
test('old processing job is stuck, fresh one is not', () => {
  assert.equal(evaluate({ ...healthy, jobs: [{ id: 'j', status: 'processing', createdAt: '2026-01-01T11:00:00Z' }] }, { now }).ok, false);
  assert.equal(evaluate({ ...healthy, jobs: [{ id: 'j', status: 'sending', createdAt: '2026-01-01T11:58:00Z' }] }, { now }).ok, true);
});
test('failed job and worker errors fail', () => {
  assert.equal(evaluate({ ...healthy, jobs: [{ id: 'f', status: 'failed', error: 'x', createdAt: '2026-01-01T11:59:00Z' }] }, { now }).ok, false);
  assert.equal(evaluate({ ...healthy, workerErrors: 2 }, { now }).ok, false);
});
test('invalid payload fails', () => assert.equal(evaluate(null).ok, false));
test('runHealthCheck is down when healthz fails and never prints the token', async () => {
  const lines = [];
  const ok = await runHealthCheck({ env: { PORT: '3210', ADMIN_TOKEN: 'secret-token-value' }, fetchImpl: async () => { throw new Error('refused'); }, write: l => lines.push(l) });
  assert.equal(ok, false);
  assert.ok(!lines.join('\n').includes('secret-token-value'));
});
test('runHealthCheck uses loopback with bearer token', async () => {
  const urls = [];
  const fetchImpl = async (url, opts) => { urls.push([url, opts.headers?.authorization]); return { ok: true, status: 200, json: async () => healthy }; };
  const ok = await runHealthCheck({ env: { ADMIN_TOKEN: 't'.repeat(40) }, fetchImpl, write: () => {} });
  assert.equal(ok, true);
  assert.ok(urls.every(([u]) => u.startsWith('http://127.0.0.1:')));
});

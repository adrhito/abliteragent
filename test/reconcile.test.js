import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../src/store.js';
import { run, main } from '../scripts/reconcile.js';

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'reconcile-'));
  const store = await createStore({ dataDir: dir });
  const mk = (id, status, extra = {}) => store.enqueueSms({ id, status: 'queued', createdAt: `2026-12-18T00:00:0${id.length}Z`, from: '+15550001111', to: '+15550002222', body: 'secret body', ...extra }).then(() => status === 'queued' ? 0 : store.updateSms(id, { status }));
  await mk('p', 'processing');
  await mk('ss', 'sending', { reservedDate: '2026-12-18', reservedSegments: 2, segments: 2 });
  await mk('sent', 'sent');
  await mk('pre', 'prepared');
  await mk('pre-e', 'prepared', { error: 'boom' });
  await store.reserveSmsBudget({ segments: 3, limit: 10, date: '2026-12-18' });
  const lines = [];
  return { dir, store, lines, out: l => lines.push(l), cleanup: async () => { await store.close().catch(() => {}); await rm(dir, { recursive: true, force: true }); } };
}

// Test double adding the store primitive the lead must supply.
function withRelease(store) {
  return Object.assign(Object.create(store), {
    async releaseSmsReservation({ jobId }) {
      const job = (await store.recentJobs(100)).find(j => j.id === jobId);
      if (!job?.reservedDate || !(job.reservedSegments > 0)) return 'no_reservation';
      if (job.reservationReleased) return 'already_released';
      this.released = (this.released ?? 0) + job.reservedSegments;
      await store.updateSms(jobId, { reservationReleased: true });
      return 'released';
    },
  });
}

test('list redacts phone numbers and bodies unless --show-text', async () => {
  const f = await fixture();
  try {
    assert.equal(await run(['list'], f), 0);
    const text = f.lines.join('\n');
    assert.match(text, /ss\tsending/);
    assert.doesNotMatch(text, /5550001111|secret body|\t(sent)\t/);
    f.lines.length = 0;
    await run(['list', '--show-text'], f);
    assert.match(f.lines.join('\n'), /secret body/);
  } finally { await f.cleanup(); }
});

test('resolve is a dry run without --yes', async () => {
  const f = await fixture();
  try {
    assert.equal(await run(['resolve', 'p', '--as', 'sent', '--note', 'checked twilio'], f), 0);
    assert.match(f.lines.join('\n'), /Dry run/);
    assert.equal((await f.store.recentJobs(100)).find(j => j.id === 'p').status, 'processing');
    assert.equal((await f.store.recentAudit()).length, 0);
  } finally { await f.cleanup(); }
});

test('resolve transitions, records audit, never changes usage', async () => {
  const f = await fixture();
  try {
    assert.equal(await run(['resolve', 'p', '--as', 'sent', '--note', 'in twilio log', '--yes'], f), 0);
    assert.equal(await run(['resolve', 'ss', '--as', 'abandoned', '--note', 'gave up', '--yes'], f), 0);
    assert.equal(await run(['resolve', 'pre-e', '--as', 'not-sent', '--note', 'never left', '--yes'], f), 0);
    const jobs = Object.fromEntries((await f.store.recentJobs(100)).map(j => [j.id, j]));
    assert.equal(jobs.p.status, 'sent'); assert.equal(jobs.ss.status, 'failed'); assert.equal(jobs['pre-e'].status, 'failed');
    assert.equal(jobs.p.reconcileNote, 'in twilio log');
    const audit = await f.store.recentAudit();
    assert.equal(audit.length, 3);
    assert.ok(audit.every(a => a.type === 'sms_reconciled' && a.reason));
    assert.equal((await f.store.getUsage('2026-12-18')).segments, 3);
  } finally { await f.cleanup(); }
});

test('refuses wrong states, missing job, missing note and bad flags', async () => {
  const f = await fixture();
  try {
    for (const id of ['sent', 'pre']) assert.equal(await run(['resolve', id, '--as', 'sent', '--note', 'x', '--yes'], f), 1);
    assert.equal(await run(['resolve', 'nope', '--as', 'sent', '--note', 'x', '--yes'], f), 1);
    assert.equal(await run(['resolve', 'p', '--as', 'sent', '--yes'], f), 2);
    assert.equal(await run(['resolve', 'p', '--as', 'maybe', '--note', 'x', '--yes'], f), 2);
    assert.equal(await run(['resolve', 'ss', '--as', 'sent', '--note', 'x', '--release-budget', '--yes'], f), 2);
    assert.equal((await f.store.recentJobs(100)).find(j => j.id === 'sent').status, 'sent');
  } finally { await f.cleanup(); }
});

test('lock conflict fails clearly while a store is open', async () => {
  const f = await fixture();
  try {
    const lines = [];
    assert.equal(await main(['--data-dir', f.dir, 'list'], l => lines.push(l)), 4);
    assert.match(lines.join('\n'), /locked|lock/i);
    await f.store.close();
    const ok = [];
    assert.equal(await main(['--data-dir', f.dir, 'list'], l => ok.push(l)), 0);
  } finally { await f.cleanup(); }
});

test('--release-budget fails clearly when the store lacks the primitive', async () => {
  const f = await fixture();
  try {
    const bare = { ...f.store }; delete bare.releaseSmsReservation;
    assert.equal(await run(['resolve', 'ss', '--as', 'not-sent', '--note', 'x', '--release-budget', '--yes'], { store: bare, out: f.out }), 3);
    assert.match(f.lines.join('\n'), /releaseSmsReservation/);
    assert.equal((await f.store.recentJobs(100)).find(j => j.id === 'ss').status, 'sending');
  } finally { await f.cleanup(); }
});

test('--release-budget releases once, only with a reservation', async () => {
  const f = await fixture();
  try {
    const store = withRelease(f.store);
    assert.equal(await run(['resolve', 'ss', '--as', 'not-sent', '--note', 'x', '--release-budget', '--yes'], { store, out: f.out }), 0);
    assert.equal(store.released, 2);
    // Second call: job is now failed, so refused; direct primitive stays idempotent.
    assert.equal(await run(['resolve', 'ss', '--as', 'not-sent', '--note', 'x', '--release-budget', '--yes'], { store, out: f.out }), 1);
    assert.equal(await store.releaseSmsReservation({ jobId: 'ss' }), 'already_released');
    assert.equal(store.released, 2);
    // No reservation: nothing released, still resolves.
    assert.equal(await run(['resolve', 'p', '--as', 'not-sent', '--note', 'x', '--release-budget', '--yes'], { store, out: f.out }), 0);
    assert.equal(store.released, 2);
  } finally { await f.cleanup(); }
});

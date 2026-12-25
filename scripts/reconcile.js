#!/usr/bin/env node
// Operator reconciliation for SMS jobs interrupted in processing/sending.
// Never contacts a provider, never reserves budget. Run only with the server stopped.
import { pathToFileURL } from 'node:url';
import { createStore } from '../src/store.js';

const RESOLUTIONS = { sent: 'sent', 'not-sent': 'failed', abandoned: 'failed' };
const USAGE = `Usage:
  node scripts/reconcile.js --data-dir <dir> list [--show-text]
  node scripts/reconcile.js --data-dir <dir> resolve <jobId> --as sent|not-sent|abandoned --note "..." [--release-budget] [--yes]
Without --yes, resolve is a dry run and changes nothing.`;

export function parseArgs(argv) {
  const opts = { positional: [], flags: new Set() };
  const valued = new Set(['data-dir', 'as', 'note']);
  const boolean = new Set(['show-text', 'yes', 'dry-run', 'release-budget', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { opts.positional.push(arg); continue; }
    const name = arg.slice(2);
    if (valued.has(name)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value.`);
      opts[name] = value;
    } else if (boolean.has(name)) opts.flags.add(name);
    else throw new Error(`Unknown option --${name}.`);
  }
  return opts;
}

export function eligible(job) {
  return ['processing', 'sending', 'budget_exceeded'].includes(job.status) || (job.status === 'prepared' && Boolean(job.error));
}

async function findJob(store, id) {
  if (typeof store.getSmsJob === 'function') return (await store.getSmsJob(id)) ?? null;
  // Fallback through the public API: recentJobs is capped at 100 newest jobs.
  return (await store.recentJobs(100)).find(job => job.id === id) ?? null;
}

const clip = (value, n = 120) => String(value ?? '').replace(/\s+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, n);

export async function run(argv, { store, out = console.log } = {}) {
  let opts;
  try { opts = parseArgs(argv); } catch (error) { out(`Error: ${error.message}\n${USAGE}`); return 2; }
  const [command, jobId] = opts.positional;
  if (opts.flags.has('help') || !command) { out(USAGE); return command || opts.flags.has('help') ? 0 : 2; }

  if (command === 'list') {
    const showText = opts.flags.has('show-text');
    const jobs = (await store.recentJobs(100)).filter(job => ['processing', 'sending', 'prepared', 'budget_exceeded'].includes(job.status));
    if (!jobs.length) { out('No interrupted or held SMS jobs.'); return 0; }
    for (const job of jobs) {
      let line = `${job.id}\t${job.status}\t${job.createdAt ?? ''}\tsegments=${job.segments ?? job.reservedSegments ?? '-'}\terror=${clip(job.error) || '-'}${eligible(job) ? '' : '\t(not resolvable)'}`;
      if (showText) line += `\tfrom=${clip(job.from, 40)}\tto=${clip(job.to, 40)}\tbody=${clip(job.body)}\tresponse=${clip(job.response)}`;
      out(line);
    }
    return 0;
  }

  if (command === 'resolve') {
    if (!jobId) { out(`Error: job ID required.\n${USAGE}`); return 2; }
    const as = opts.as;
    if (!Object.hasOwn(RESOLUTIONS, as ?? '')) { out('Error: --as must be sent, not-sent or abandoned.'); return 2; }
    const note = (opts.note ?? '').trim();
    if (!note) { out('Error: --note is required.'); return 2; }
    const release = opts.flags.has('release-budget');
    if (release && as !== 'not-sent') { out('Error: --release-budget is only valid with --as not-sent.'); return 2; }
    if (release && typeof store.releaseSmsReservation !== 'function') {
      out('Error: this store has no releaseSmsReservation({ jobId }) method; --release-budget is unavailable. See docs/RECONCILIATION.md.');
      return 3;
    }
    const job = await findJob(store, jobId);
    if (!job) { out(`Error: job ${jobId} not found.`); return 1; }
    if (!eligible(job)) { out(`Refused: job ${jobId} is in state "${job.status}"${job.status === 'prepared' ? ' without an error' : ''}; only processing, sending, prepared-with-error and budget_exceeded can be reconciled.`); return 1; }
    const target = RESOLUTIONS[as];
    const holds = Boolean(job.reservedDate) && Number(job.reservedSegments) > 0 && !job.reservationReleased;
    out(`Job ${jobId}: ${job.status} -> ${target} (marked ${as}).`);
    if (release) out(holds ? `Would release ${job.reservedSegments} reserved segment(s) for ${job.reservedDate}.` : 'No outstanding reservation to release.');
    if (!opts.flags.has('yes')) { out('Dry run: nothing changed. Re-run with --yes to apply.'); return 0; }
    if (release) {
      const result = await store.releaseSmsReservation({ jobId });
      out(`Budget release: ${result}.`);
    }
    await store.updateSms(jobId, { status: target, reconciledAs: as, reconciledAt: new Date().toISOString(), reconcileNote: note.slice(0, 512) });
    await store.audit({ type: 'sms_reconciled', jobId, status: target, reason: `${as}: ${note}`, segments: Number(job.reservedSegments) || 0 });
    out('Applied.');
    return 0;
  }

  out(`Error: unknown command "${command}".\n${USAGE}`);
  return 2;
}

export async function main(argv, out = console.log) {
  let dataDir;
  try { dataDir = parseArgs(argv)['data-dir']; } catch (error) { out(`Error: ${error.message}`); return 2; }
  if (!dataDir) { out(`Error: --data-dir is required.\n${USAGE}`); return 2; }
  let store;
  try { store = await createStore({ dataDir }); }
  catch (error) { out(`Cannot open the data directory (is the server running?): ${error.message}`); return 4; }
  try { return await run(argv, { store, out }); }
  finally { await store.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });
}

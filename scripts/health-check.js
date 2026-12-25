import path from 'node:path';
import { pathToFileURL } from 'node:url';

const STUCK_MS = 10 * 60 * 1000;

// Pure evaluation of a /api/status payload. Returns { ok, problems, notes }.
export function evaluate(status, { now = Date.now(), stuckMs = STUCK_MS } = {}) {
  const problems = [];
  const notes = [];
  if (!status || typeof status !== 'object') return { ok: false, problems: ['Status payload missing or invalid'], notes };
  const model = status.model ?? {};
  if (!model.reachable) problems.push('Model server unreachable');
  else if (!model.available) problems.push(`Model missing: ${model.name ?? 'unknown'} is not installed`);
  const jobs = Array.isArray(status.jobs) ? status.jobs : [];
  for (const job of jobs) {
    const started = Date.parse(job.createdAt);
    const age = Number.isFinite(started) ? now - started : 0;
    if (['processing', 'sending'].includes(job.status) && age > stuckMs) {
      problems.push(`Job ${job.id} stuck in ${job.status} for ${Math.round(age / 60000)} min`);
    }
    if (job.status === 'failed') problems.push(`Job ${job.id} failed${job.error ? `: ${String(job.error).slice(0, 120)}` : ''}`);
  }
  const workerErrors = Number(status.workerErrors ?? 0);
  if (workerErrors > 0) problems.push(`${workerErrors} worker error(s) reported`);
  if (status.googleAuth?.lastError) notes.push('Google authorization reports an error');
  for (const warning of Array.isArray(status.warnings) ? status.warnings : []) notes.push(String(warning));
  return { ok: problems.length === 0, problems, notes };
}

export async function runHealthCheck({ env = process.env, fetchImpl = fetch, write = console.log } = {}) {
  const port = Number(env.PORT ?? 3210);
  const base = `http://127.0.0.1:${Number.isInteger(port) && port > 0 && port < 65536 ? port : 3210}`;
  const timeout = () => AbortSignal.timeout(5000);
  let alive = false;
  try { alive = (await fetchImpl(`${base}/healthz`, { signal: timeout(), redirect: 'error' })).ok; } catch { /* reported below */ }
  write(`Server (${base}): ${alive ? 'up' : 'DOWN'}`);
  if (!alive) { write('Result: UNHEALTHY'); return false; }
  const token = env.ADMIN_TOKEN;
  if (!token) {
    write('Detail: skipped. Set ADMIN_TOKEN in this shell session for model and job checks.');
    write('Result: server up (limited check)');
    return true;
  }
  let status;
  try {
    const response = await fetchImpl(`${base}/api/status`, { headers: { authorization: `Bearer ${token}` }, signal: timeout(), redirect: 'error' });
    if (!response.ok) { write(`Status endpoint: HTTP ${response.status}`); write('Result: UNHEALTHY'); return false; }
    status = await response.json();
  } catch { write('Status endpoint: unreachable'); write('Result: UNHEALTHY'); return false; }
  const model = status.model ?? {};
  write(`Model: ${model.reachable ? (model.available ? 'ready' : 'NOT INSTALLED') : 'UNREACHABLE'} (${model.name ?? 'n/a'})`);
  const counts = {};
  for (const job of status.jobs ?? []) counts[job.status] = (counts[job.status] ?? 0) + 1;
  write(`Recent jobs: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ') || 'none'}`);
  const result = evaluate(status);
  for (const problem of result.problems) write(`PROBLEM: ${problem}`);
  for (const note of result.notes) write(`Note: ${note}`);
  write(`Result: ${result.ok ? 'HEALTHY' : 'UNHEALTHY'}`);
  return result.ok;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runHealthCheck().then(ok => { if (!ok) process.exitCode = 1; }).catch(() => { console.error('Health check failed.'); process.exitCode = 1; });
}

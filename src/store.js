import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const SECRET_KEY = /password|secret|token|authorization|cookie|api[_-]?key|private[_-]?key/i;
const AUDIT_FIELDS = new Set(['type', 'at', 'tool', 'name', 'status', 'error', 'reason', 'durationMs', 'conversationId', 'jobId', 'segments', 'outboundSid', 'commandHash', 'summary', 'channel', 'kind', 'urgent']);
const JOB_STATUSES = new Set(['queued', 'processing', 'prepared', 'sending', 'sent', 'failed', 'budget_exceeded']);
const MAX_FILE_BYTES = 64 * 1024 * 1024;

function cleanText(value) {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/((?:(?<![A-Z_])[A-Z_]{0,60}(?:TOKEN|SECRET|PASSWORD|API_KEY)|authorization|api[_-]?key)\s*[=:]\s*["']?)[^\s,"'}]+/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{15,})\b/g, '[REDACTED]');
}

function sanitize(value, depth = 0) {
  if (depth > 30) throw new Error('Stored value is nested too deeply.');
  if (typeof value === 'string') return cleanText(value);
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (Array.isArray(value)) return value.map(item => sanitize(item, depth + 1));
  if (value && typeof value === 'object') {
    const result = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      result[key] = SECRET_KEY.test(key) ? '[REDACTED]' : sanitize(item, depth + 1);
    }
    return result;
  }
  throw new Error('Stored values must be JSON serializable.');
}

function key(value, label = 'key') {
  if (typeof value !== 'string' || !value || value.length > 256 || ['__proto__', 'prototype', 'constructor'].includes(value)) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function validateState(state) {
  if (!record(state) || state.version !== 1 || !record(state.messages) || !record(state.memory) || !record(state.smsJobs) || !record(state.usage) || !Array.isArray(state.audit)) {
    throw new Error('Invalid state schema.');
  }
  if (Object.values(state.messages).some(messages => !Array.isArray(messages))) throw new Error('Invalid message history.');
  for (const [id, job] of Object.entries(state.smsJobs)) {
    if (!record(job) || job.id !== id || !JOB_STATUSES.has(job.status)) throw new Error('Invalid SMS job.');
  }
  if (Object.values(state.usage).some(value => !Number.isSafeInteger(value) || value < 0)) throw new Error('Invalid SMS usage.');
  return state;
}

async function atomicWrite(filename, content) {
  const temp = `${filename}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close(); handle = undefined;
    await rename(temp, filename);
  } finally {
    await handle?.close().catch(() => {});
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function createStore({ dataDir }) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir is required.');
  const directory = resolve(dataDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filename = join(directory, 'state.json');
  const backupFilename = join(directory, 'state.backup.json');
  const lockFilename = join(directory, 'store.lock');
  let lock;
  try { lock = await open(lockFilename, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let details = 'An existing or incomplete store lock was found.';
    try {
      const previous = JSON.parse(await readFile(lockFilename, 'utf8'));
      if (Number.isSafeInteger(previous.pid) && previous.pid > 0) {
        try { process.kill(previous.pid, 0); details = `Store is already locked by process ${previous.pid}.`; }
        catch (pidError) { details = pidError.code === 'ESRCH' ? `Stale lock from stopped process ${previous.pid}.` : 'Store lock owner cannot be safely checked.'; }
      }
    } catch { /* Preserve unknown locks instead of stealing them. */ }
    throw new Error(`${details} Stop other app processes; remove store.lock only after verifying no app process uses this data directory.`);
  }
  let state;
  let currentText;
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), nonce: randomUUID() }));
    await lock.sync();
    try {
      currentText = await readFile(filename, 'utf8');
      if (Buffer.byteLength(currentText) > MAX_FILE_BYTES) throw new Error('State file exceeds 64 MiB.');
      state = validateState(JSON.parse(currentText));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Cannot load state.json; file preserved. Inspect it or restore state.backup.json explicitly.', { cause: error });
      // A backup with missing primary indicates interrupted/manual state changes; never reset silently.
      try {
        await readFile(backupFilename, 'utf8');
        throw new Error('state.json is missing while state.backup.json exists. Restore explicitly; refusing to reset data.');
      } catch (backupError) { if (backupError.code !== 'ENOENT') throw backupError; }
      state = { version: 1, messages: {}, memory: {}, audit: [], smsJobs: {}, usage: {} };
      currentText = JSON.stringify(state);
      await atomicWrite(filename, currentText);
    }
  } catch (error) {
    await lock.close();
    await unlink(lockFilename);
    throw error;
  }
  let tail = Promise.resolve();
  let closed = false;
  let closePromise;
  const copy = value => value === undefined ? undefined : structuredClone(value);
  function mutate(fn) {
    if (closed) return Promise.reject(new Error('Store is closed.'));
    const operation = tail.then(async () => {
      const next = structuredClone(state);
      const result = fn(next);
      const text = JSON.stringify(next);
      if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error('State exceeds 64 MiB; archive local history before adding more data.');
      // Preserve the old valid file first; memory advances only after durable replacement.
      await atomicWrite(backupFilename, currentText);
      await atomicWrite(filename, text);
      state = next; currentText = text;
      return copy(result);
    });
    tail = operation.catch(() => {});
    return operation;
  }
  async function read(fn) {
    if (closed) throw new Error('Store is closed.');
    await tail;
    return copy(fn(state));
  }
  const own = (object, id) => Object.hasOwn(object, id) ? object[id] : undefined;
  return {
    getMessages(id) { key(id, 'conversation ID'); return read(s => own(s.messages, id) ?? []); },
    appendMessage(id, message) {
      key(id, 'conversation ID'); const safe = sanitize(message);
      return mutate(s => { (s.messages[id] ??= []).push(safe); });
    },
    clearMessages(id) { key(id, 'conversation ID'); return mutate(s => { if (Object.hasOwn(s.messages, id)) s.messages[id] = []; }); },
    getTelegramOffset() { return read(s => (Number.isSafeInteger(s.telegram?.offset) && s.telegram.offset >= 0 ? s.telegram.offset : 0)); },
    setTelegramOffset(n) {
      if (!Number.isSafeInteger(n) || n < 0) return Promise.reject(new Error('Invalid Telegram offset.'));
      return mutate(s => { s.telegram = { ...(record(s.telegram) ? s.telegram : {}), offset: n }; });
    },
    listMemory() { return read(s => Object.entries(s.memory).map(([key, value]) => ({ key, value }))); },
    getMemory(id) { key(id); return read(s => own(s.memory, id)); },
    // Returns true when something was removed.
    deleteMemory(id) { key(id); let existed = false; return mutate(s => { existed = Object.hasOwn(s.memory, id); if (existed) delete s.memory[id]; }).then(() => existed); },
    setMemory(id, value) {
      key(id); const safe = SECRET_KEY.test(id) ? '[REDACTED]' : sanitize(value);
      return mutate(s => { delete s.memory[id]; s.memory[id] = safe; }); // re-adding keeps the newest last
    },
    audit(event) {
      if (!record(event)) return Promise.reject(new Error('Audit event must be an object.'));
      const allowed = {};
      for (const [field, value] of Object.entries(event)) {
        if (AUDIT_FIELDS.has(field) && ['string', 'number', 'boolean'].includes(typeof value)) allowed[field] = typeof value === 'string' ? cleanText(value).slice(0, 512) : value;
      }
      allowed.at ??= new Date().toISOString();
      return mutate(s => { s.audit.push(allowed); if (s.audit.length > 1000) s.audit.splice(0, s.audit.length - 1000); });
    },
    recentAudit(limit = 50) { return read(s => s.audit.slice(-Math.max(0, Math.min(1000, limit))).reverse()); },
    enqueueSms(job) {
      key(job?.id, 'job ID');
      if (job.status !== 'queued') return Promise.reject(new Error('New SMS job must be queued.'));
      const safe = sanitize(job);
      return mutate(s => { if (Object.hasOwn(s.smsJobs, safe.id)) return false; s.smsJobs[safe.id] = safe; return true; });
    },
    // A locally generated outgoing message (for example a reminder) that skips the agent but still passes budget checks.
    createPreparedSms(job) {
      key(job?.id, 'job ID');
      if (job.status !== 'prepared' || typeof job.response !== 'string' || !job.response) return Promise.reject(new Error('Prepared SMS job needs status prepared and a response.'));
      const safe = sanitize(job);
      return mutate(s => { if (Object.hasOwn(s.smsJobs, safe.id)) return false; s.smsJobs[safe.id] = safe; return true; });
    },
    pendingSms() { return read(s => Object.values(s.smsJobs).filter(job => ['queued', 'prepared'].includes(job.status))); },
    updateSms(id, patch) {
      key(id, 'job ID');
      if (!record(patch) || Object.hasOwn(patch, 'id') || (patch.status && !JOB_STATUSES.has(patch.status))) return Promise.reject(new Error('Invalid SMS update.'));
      const safe = sanitize(patch);
      return mutate(s => { if (!Object.hasOwn(s.smsJobs, id)) throw new Error('SMS job not found.'); Object.assign(s.smsJobs[id], safe); });
    },
    reserveSmsBudget({ segments, limit, date }) {
      if (!Number.isSafeInteger(segments) || segments < 1 || !Number.isSafeInteger(limit) || limit < 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return Promise.reject(new Error('Invalid SMS budget reservation.'));
      return mutate(s => { const used = own(s.usage, date) ?? 0; if (segments > limit - used) return false; s.usage[date] = used + segments; return true; });
    },
    // Atomic: reserve the daily budget and move prepared -> sending in ONE mutation/write.
    // Idempotent per job: a job that already holds a reservation or is sending/sent never reserves again.
    reserveAndMarkSending({ jobId, segments, limit, date, patch = {} }) {
      key(jobId, 'job ID');
      if (!Number.isSafeInteger(segments) || segments < 1 || !Number.isSafeInteger(limit) || limit < 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return Promise.reject(new Error('Invalid SMS budget reservation.'));
      if (!record(patch) || ['id', 'status', 'reservedDate', 'reservedSegments'].some(field => Object.hasOwn(patch, field))) return Promise.reject(new Error('Invalid SMS update.'));
      const safe = sanitize(patch);
      return mutate(s => {
        if (!Object.hasOwn(s.smsJobs, jobId)) throw new Error('SMS job not found.');
        const job = s.smsJobs[jobId];
        if (job.reservedDate || ['sending', 'sent'].includes(job.status)) return 'already_in_flight';
        if (job.status !== 'prepared') return 'not_prepared';
        const used = own(s.usage, date) ?? 0;
        if (segments > limit - used) return 'over_budget';
        s.usage[date] = used + segments;
        Object.assign(job, safe, { status: 'sending', segments, reservedDate: date, reservedSegments: segments });
        return 'reserved';
      });
    },
    getSmsJob(id) { key(id, 'job ID'); return read(s => { const job = own(s.smsJobs, id); return job ? { ...job } : null; }); },
    countSmsJobs() { return read(s => Object.keys(s.smsJobs).length); },
    // Operator reconciliation: give back a reservation exactly once (never below zero).
    releaseSmsReservation({ jobId }) {
      key(jobId, 'job ID');
      return mutate(s => {
        const job = own(s.smsJobs, jobId);
        if (!job) throw new Error('SMS job not found.');
        if (job.reservationReleased) return 'already_released';
        if (!job.reservedDate || !(job.reservedSegments > 0)) return 'no_reservation';
        const used = own(s.usage, job.reservedDate) ?? 0;
        s.usage[job.reservedDate] = Math.max(0, used - job.reservedSegments);
        job.reservationReleased = true;
        job.releasedSegments = job.reservedSegments;
        return 'released';
      });
    },
    getUsage(date) { key(date, 'date'); return read(s => ({ date, segments: own(s.usage, date) ?? 0 })); },
    recentJobs(limit = 20) { return read(s => Object.values(s.smsJobs).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, Math.max(0, Math.min(100, limit)))); },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => { await tail; await lock.close(); await unlink(lockFilename); })();
      return closePromise;
    },
  };
}

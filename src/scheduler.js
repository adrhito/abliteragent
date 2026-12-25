import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';

export const LIMITS = Object.freeze({ maxPending: 200, maxText: 500, maxDays: 366, pastGraceMs: 60_000 });
const DAY = 86_400_000;
const CHANNELS = new Set(['console', 'sms', 'telegram']);
const STATUSES = new Set(['pending', 'delivering', 'delivered', 'failed', 'cancelled']);
const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const OFFSET_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const record = v => v && typeof v === 'object' && !Array.isArray(v);

const formatters = new Map();
function formatter(timezone) {
  if (!formatters.has(timezone)) formatters.set(timezone, new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  return formatters.get(timezone);
}
export function validTimezone(timezone) {
  if (typeof timezone !== 'string' || !timezone) return false;
  try { formatter(timezone); return true; } catch { return false; }
}
function wallClock(timezone, ms) {
  const p = Object.fromEntries(formatter(timezone).formatToParts(new Date(ms)).map(x => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}
/** Convert a wall-clock string in an IANA timezone to epoch ms. Rejects nonexistent (DST gap) and ambiguous (DST overlap) times. */
export function localToEpoch(local, timezone) {
  if (!validTimezone(timezone)) throw new Error('Invalid timezone');
  const m = LOCAL_RE.exec(typeof local === 'string' ? local.trim() : '');
  if (!m) throw new Error('Invalid local datetime; use YYYY-MM-DDTHH:mm[:ss] without an offset');
  const [y, mo, d, h, mi, s] = m.slice(1).map(x => Number(x ?? 0));
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(wall);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) throw new Error('Invalid local datetime');
  const offsets = new Set([wallClock(timezone, wall - DAY) - (wall - DAY), wallClock(timezone, wall + DAY) - (wall + DAY)]);
  const hits = new Set();
  for (const offset of offsets) { const t = wall - offset; if (wallClock(timezone, t) === wall) hits.add(t); }
  if (hits.size === 0) throw new Error('Local time does not exist in that timezone (daylight-saving gap)');
  if (hits.size > 1) throw new Error('Local time is ambiguous in that timezone (daylight-saving overlap); give an explicit offset');
  return [...hits][0];
}

const REPEATS = new Set(['daily', 'weekdays', 'weekly', 'monthly']);
/** The next time of a repeating reminder: the same wall-clock time, so a clock change does not shift it. */
function nextDue(r, after) {
  const tz = r.timezone, anchor = new Date(wallClock(tz, r.dueAt));
  const [h, mi] = r.at ?? [anchor.getUTCHours(), anchor.getUTCMinutes()];
  for (let n = 1; n <= 800; n++) {
    const d = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate() + n, h, mi));
    if (r.repeat === 'weekdays' && (d.getUTCDay() === 0 || d.getUTCDay() === 6)) continue;
    if (r.repeat === 'weekly' && n % 7) continue;
    // Monthly keeps its day of the month, or the last day of a shorter month.
    if (r.repeat === 'monthly' && d.getUTCDate() !== Math.min(r.monthDay, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate())) continue;
    let t; try { t = localToEpoch(d.toISOString().slice(0, 16), tz); } catch { t = d.getTime() - (wallClock(tz, d.getTime()) - d.getTime()); }
    if (t > after) return t;
  }
  return null;
}

const publicView = r => ({ ...(r.repeat ? { repeat: r.repeat } : {}), id: r.id, text: r.text, dueAt: new Date(r.dueAt).toISOString(), channel: r.channel, conversationId: r.conversationId ?? null, status: r.status, createdAt: new Date(r.createdAt).toISOString(), updatedAt: new Date(r.updatedAt).toISOString(), error: r.error ?? null });

function validateState(state) {
  if (!record(state) || state.version !== 1 || !Array.isArray(state.reminders)) throw new Error('Invalid reminders file');
  const seen = new Set();
  for (const r of state.reminders) {
    if (!record(r) || typeof r.id !== 'string' || seen.has(r.id) || !STATUSES.has(r.status) || typeof r.text !== 'string' || !Number.isFinite(r.dueAt) || !CHANNELS.has(r.channel) || !Number.isFinite(r.createdAt) || !Number.isFinite(r.updatedAt)) throw new Error('Invalid reminder record');
    seen.add(r.id);
  }
  return state;
}

async function atomicWrite(filename, content) {
  const temp = `${filename}.${randomBytes(8).toString('hex')}.tmp`;
  let handle;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close(); handle = undefined;
    await rename(temp, filename);
  } finally {
    await handle?.close().catch(() => {});
    await unlink(temp).catch(() => {});
  }
}

export async function createScheduler({ dataDir, now = Date.now, timezone = 'UTC' } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir is required.');
  if (!validTimezone(timezone)) throw new Error('Invalid default timezone');
  const directory = resolve(dataDir);
  const file = join(directory, 'reminders.json');
  await mkdir(directory, { recursive: true });
  let state = { version: 1, reminders: [] };
  let loadError = null;
  try {
    state = validateState(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      const quarantine = `${file}.corrupt-${now()}`;
      try { await rename(file, quarantine); } catch { /* best effort */ }
      loadError = `Reminders file was unreadable (${error.message}); quarantined as ${quarantine} and started empty`;
    }
  }
  let chain = Promise.resolve();
  const save = () => (chain = chain.catch(() => {}).then(() => atomicWrite(file, JSON.stringify(state))));
  const find = id => state.reminders.find(r => r.id === id);
  const touch = (r, patch) => { Object.assign(r, patch, { updatedAt: now() }); return save(); };
  let ticking = false;

  function resolveDue(input) {
    const given = ['dueAt', 'inMinutes', 'local'].filter(k => input[k] !== undefined && input[k] !== null);
    if (given.length !== 1) throw new Error('Provide exactly one of dueAt, inMinutes, or local');
    if (given[0] === 'inMinutes') {
      if (typeof input.inMinutes !== 'number' || !Number.isFinite(input.inMinutes) || input.inMinutes < 0) throw new Error('Invalid inMinutes');
      return now() + Math.round(input.inMinutes * 60_000);
    }
    if (given[0] === 'local') return localToEpoch(input.local, input.timezone ?? timezone);
    const v = input.dueAt;
    if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('Invalid dueAt'); return Math.trunc(v); }
    if (typeof v !== 'string' || !OFFSET_RE.test(v.trim())) throw new Error('dueAt must be epoch ms or an ISO string with an explicit offset; use local for wall-clock times');
    const t = Date.parse(v);
    if (!Number.isFinite(t)) throw new Error('Invalid dueAt');
    return t;
  }

  const api = {
    get loadError() { return loadError; },
    file,
    async create(input = {}) {
      if (!record(input)) throw new Error('Invalid reminder input');
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      if (!text) throw new Error('Reminder text is required');
      if (text.length > LIMITS.maxText) throw new Error(`Reminder text exceeds ${LIMITS.maxText} characters`);
      const channel = input.channel ?? 'console';
      if (!CHANNELS.has(channel)) throw new Error('Invalid channel');
      if (input.conversationId != null && (typeof input.conversationId !== 'string' || input.conversationId.length > 200)) throw new Error('Invalid conversationId');
      const t = now();
      const dueAt = resolveDue(input);
      if (dueAt < t - LIMITS.pastGraceMs) throw new Error('Reminder time is in the past');
      if (dueAt > t + LIMITS.maxDays * DAY) throw new Error(`Reminder time is more than ${LIMITS.maxDays} days away`);
      if (state.reminders.filter(r => r.status === 'pending').length >= LIMITS.maxPending) throw new Error(`Too many pending reminders (max ${LIMITS.maxPending})`);
      if (input.repeat != null && !REPEATS.has(input.repeat)) throw new Error('Invalid repeat');
      const tz = input.timezone ?? timezone, wall = new Date(wallClock(tz, dueAt));
      const series = input.repeat ? { repeat: input.repeat, timezone: tz, at: [wall.getUTCHours(), wall.getUTCMinutes()], monthDay: wall.getUTCDate() } : {};
      const reminder = { ...series, id: `rem_${randomBytes(8).toString('hex')}`, text, dueAt, channel, conversationId: input.conversationId ?? null, status: 'pending', createdAt: t, updatedAt: t, error: null };
      state.reminders.push(reminder);
      try { await save(); } catch (error) { state.reminders.pop(); throw error; }
      return publicView(reminder);
    },
    list({ status } = {}) {
      if (status !== undefined && status !== 'all' && !STATUSES.has(status)) throw new Error('Invalid status');
      return state.reminders.filter(r => status === undefined || status === 'all' || r.status === status).sort((a, b) => a.dueAt - b.dueAt).map(publicView);
    },
    async cancel(id) {
      const r = find(id);
      if (!r) throw new Error('Reminder not found');
      if (r.status !== 'pending') throw new Error(`Cannot cancel a ${r.status} reminder`);
      await touch(r, { status: 'cancelled' });
      return publicView(r);
    },
    /** Pending reminders whose time has passed. Never includes 'delivering' ones. */
    due() { const t = now(); return state.reminders.filter(r => r.status === 'pending' && r.dueAt <= t).sort((a, b) => a.dueAt - b.dueAt).map(publicView); },
    /** Reminders left in 'delivering' (crash or hung delivery): need operator reconciliation, never retried automatically. */
    stuck() { return state.reminders.filter(r => r.status === 'delivering').map(publicView); },
    /** Persist 'delivering' before any delivery attempt (at-most-once). Throws unless the reminder is pending. */
    async markDelivering(id) {
      const r = find(id);
      if (!r || r.status !== 'pending') throw new Error('Reminder is not pending');
      await touch(r, { status: 'delivering' });
      return publicView(r);
    },
    async markDelivered(id) {
      const r = find(id);
      if (!r || r.status !== 'delivering') throw new Error('Reminder is not delivering');
      await touch(r, { status: 'delivered', error: null });
      return publicView(r);
    },
    async markFailed(id, error) {
      const r = find(id);
      if (!r || r.status !== 'delivering') throw new Error('Reminder is not delivering');
      await touch(r, { status: 'failed', error: String(error?.message ?? error ?? 'Delivery failed').slice(0, 300) });
      return publicView(r);
    },
    /** Process due reminders one at a time. deliver(reminder) is async; a throw marks the reminder failed (no retry). */
    async tick({ deliver } = {}) {
      if (typeof deliver !== 'function') throw new Error('deliver is required');
      const result = { delivered: [], failed: [], stuck: api.stuck().map(r => r.id), skipped: false };
      if (ticking) return { ...result, skipped: true };
      ticking = true;
      try {
        for (const reminder of api.due()) {
          const current = find(reminder.id);
          if (!current || current.status !== 'pending') continue;
          await api.markDelivering(reminder.id);
          // The next one is written down before this one is sent, so a crash cannot end the series.
          if (current.repeat) {
            const dueAt = nextDue(current, Math.max(now(), current.dueAt));
            if (dueAt) { state.reminders.push({ ...current, id: `rem_${randomBytes(8).toString('hex')}`, dueAt, status: 'pending', createdAt: now(), updatedAt: now(), error: null }); await save(); }
          }
          try { await deliver(publicView(current)); } catch (error) { await api.markFailed(reminder.id, error); result.failed.push(reminder.id); continue; }
          await api.markDelivered(reminder.id);
          result.delivered.push(reminder.id);
        }
      } finally { ticking = false; }
      return result;
    },
    async flush() { await chain; },
  };

  const str = description => ({ type: 'string', description });
  const define = (name, description, properties, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });
  const definitions = [
    define('reminder_create', 'Schedule a reminder. Give exactly one of in_minutes, due_at, or local_datetime. SMS reminders consume the outgoing SMS budget.', {
      text: str('Reminder text, at most 500 characters'),
      in_minutes: { type: 'number', description: 'Minutes from now' },
      due_at: str('ISO 8601 datetime with explicit offset or Z'),
      local_datetime: str('Wall-clock time YYYY-MM-DDTHH:mm in the timezone below, no offset'),
      timezone: str('IANA timezone for local_datetime; defaults to the configured timezone'),
      channel: { type: 'string', enum: ['console', 'sms', 'telegram'], description: 'Delivery channel, default console' },
      repeat: { type: 'string', enum: [...REPEATS], description: 'Repeat from the first time; omit for once' },
    }, ['text']),
    define('reminder_list', 'List reminders, soonest first.', { status: { type: 'string', enum: ['all', ...STATUSES], description: 'Filter, default pending' } }),
    define('reminder_cancel', 'Cancel a pending reminder by id.', { id: str('Reminder id') }, ['id']),
  ];
  function validateArgs(name, args) {
    if (!record(args) || ![Object.prototype, null].includes(Object.getPrototypeOf(args))) throw new Error('Tool arguments must be a plain object');
    const schema = definitions.find(d => d.function.name === name)?.function.parameters;
    if (!schema) throw new Error('Unknown tool');
    for (const [key, value] of Object.entries(args)) {
      const spec = schema.properties[key];
      if (!spec) throw new Error(`Unknown tool argument: ${key}`);
      if (typeof value !== spec.type || (spec.type === 'number' && !Number.isFinite(value))) throw new Error(`Invalid ${key}: expected ${spec.type}`);
      if (spec.enum && !spec.enum.includes(value)) throw new Error(`Invalid ${key}`);
    }
    for (const key of schema.required) if (!Object.hasOwn(args, key)) throw new Error(`Missing required tool argument: ${key}`);
  }
  const handlers = {
    reminder_create: (a, ctx) => api.create({ text: a.text, inMinutes: a.in_minutes, dueAt: a.due_at, local: a.local_datetime, timezone: a.timezone, channel: a.channel, repeat: a.repeat, conversationId: ctx?.conversationId }).then(reminder => ({ reminder })),
    reminder_list: async a => ({ reminders: api.list({ status: a.status ?? 'pending' }) }),
    reminder_cancel: a => api.cancel(a.id).then(reminder => ({ reminder })),
  };
  api.tools = () => ({
    definitions,
    handlers,
    /** execute(name, args, {conversationId}) -> plain object; throws on invalid input. */
    execute: async (name, args = {}, context = {}) => { validateArgs(name, args); return handlers[name](args, context); },
  });
  return api;
}

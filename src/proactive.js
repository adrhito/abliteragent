// Proactive engine: messages the owner first (calendar heads-ups, inbox triage, daily briefing,
// follow-ups). All I/O is injected; time comes from `now()`. Mail and calendar text is untrusted:
// notifications only ever carry sender, subject and a short sanitized snippet (mail) or a sanitized
// title/location (calendar).

import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { triageMessage, safeSummary, safeText, evaluateTrust, senderAddress, clean } from './triage.js';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
export const MODES = ['off', 'minimal', 'balanced', 'chatty'];
export const IMPORTANT_EVENT = /interview|flight|boarding|exam|deadline|appointment|doctor|dentist|court|surgery|presentation|demo/i;
const LIMITS = { maxHeld: 50, maxTracked: 300, classifyPerTick: 10, mailWindowMs: DAY, followUpAfterMs: 2 * DAY, briefingWindowMs: 4 * HOUR, maxFails: 3, perSenderPerDay: 2, urgentPerHour: 3, maxContacts: 500, contactsEveryMs: 10 * MIN, contactWindowMs: 90 * DAY };

// ---------- time helpers ----------
const fmts = new Map();
function formatter(tz) {
  if (!fmts.has(tz)) {
    const make = zone => new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    try { fmts.set(tz, make(tz)); } catch { fmts.set(tz, make('UTC')); }
  }
  return fmts.get(tz);
}
function parts(ms, tz) {
  const p = Object.fromEntries(formatter(tz).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  const h = Number(p.hour) % 24, m = Number(p.minute), s = Number(p.second);
  return { date: `${p.year}-${p.month}-${p.day}`, h, m, s, minutes: h * 60 + m };
}
function dayStart(ms, tz) {
  const p = parts(ms, tz);
  return ms - (((p.h * 60 + p.m) * 60 + p.s) * 1000 + (((ms % 1000) + 1000) % 1000));
}
const pad = n => String(n).padStart(2, '0');
const hhmm = (ms, tz) => { const p = parts(ms, tz); return `${pad(p.h)}:${pad(p.m)}`; };
function dayLabel(ms, tz) {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(ms)); }
  catch { return new Date(ms).toISOString().slice(0, 10); }
}
function toMinutes(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  return h > 23 || mi > 59 ? null : h * 60 + mi;
}
export function parseQuietHours(text) {
  if (typeof text !== 'string') return null;
  const m = /^\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/.exec(text);
  if (!m) return null;
  const start = toMinutes(m[1]), end = toMinutes(m[2]);
  return start == null || end == null || start === end ? null : { start, end };
}
export function inQuietHours(quiet, minutes) {
  const q = typeof quiet === 'string' ? parseQuietHours(quiet) : quiet;
  if (!q) return false;
  return q.start < q.end ? minutes >= q.start && minutes < q.end : minutes >= q.start || minutes < q.end;
}

// ---------- state ----------
const record = v => v && typeof v === 'object' && !Array.isArray(v);
const numMap = v => {
  const out = {};
  if (record(v)) for (const [k, x] of Object.entries(v)) if (Number.isFinite(x) && typeof k === 'string' && k.length < 300) out[k] = x;
  return out;
};
function emptyState(t) {
  return { version: 1, createdAt: t, seenMail: {}, seenCal: {}, mail: {}, held: [], sent: [], lastBriefingDate: null, lastWrapupDate: null, lastGoalDate: null, contacts: {}, senderLog: {}, urgent: [], counts: { sent: 0, urgent: 0, held: 0, dropped: 0, mailSeen: 0, backlogSuppressed: 0, senderCapped: 0, untrustedCapped: 0, urgentCapped: 0 } };
}
function sanitizeState(raw, t) {
  if (!record(raw)) throw new Error('not an object');
  const s = emptyState(Number.isFinite(raw.createdAt) ? raw.createdAt : t);
  s.seenMail = numMap(raw.seenMail);
  s.seenCal = numMap(raw.seenCal);
  if (record(raw.mail)) {
    for (const [k, e] of Object.entries(raw.mail).slice(0, LIMITS.maxTracked)) {
      if (!record(e) || !Number.isFinite(e.at)) continue;
      s.mail[k.slice(0, 300)] = { at: e.at, from: clean(e.from, 140), subject: clean(e.subject, 120), snippet: clean(e.snippet, 160), urgency: Math.min(3, Math.max(0, Number(e.urgency) || 0)), human: !!e.human, unread: e.unread !== false, nudged: !!e.nudged };
    }
  }
  if (Array.isArray(raw.held)) {
    s.held = raw.held.filter(h => record(h) && typeof h.text === 'string' && h.text).slice(-LIMITS.maxHeld)
      .map(h => ({ text: clean(h.text, 1500), kind: clean(h.kind, 24) || 'info', at: Number.isFinite(h.at) ? h.at : t, expiresAt: Number.isFinite(h.expiresAt) ? h.expiresAt : null }));
  }
  const contacts = Object.entries(numMap(raw.contacts)).filter(([, at]) => at > t - LIMITS.contactWindowMs).sort((a, b) => b[1] - a[1]).slice(0, LIMITS.maxContacts);
  s.contacts = Object.fromEntries(contacts);
  if (record(raw.senderLog)) for (const [k, v] of Object.entries(raw.senderLog).slice(0, 500)) if (Array.isArray(v) && k.length < 200) s.senderLog[k] = v.filter(Number.isFinite).slice(-10);
  if (Array.isArray(raw.urgent)) s.urgent = raw.urgent.filter(Number.isFinite).slice(-20);
  if (Array.isArray(raw.sent)) s.sent = raw.sent.filter(Number.isFinite).slice(-200);
  for (const k of ['lastBriefingDate', 'lastWrapupDate', 'lastGoalDate']) s[k] = typeof raw[k] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw[k]) ? raw[k] : null;
  if (record(raw.counts)) for (const k of Object.keys(s.counts)) if (Number.isFinite(raw.counts[k])) s.counts[k] = raw.counts[k];
  return s;
}

export function redactError(error, config = {}) {
  let text = typeof error === 'string' ? error : error?.message || String(error ?? '');
  for (const secret of [config.mailAppPassword, config.mailPassword, config.mailUser, ...(config.calendarIcsUrls || [])]) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('[redacted]');
  }
  text = text
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]')
    .replace(/\b[A-Za-z0-9_\-+/=]{24,}\b/g, '[redacted]');
  return clean(text, 200);
}

export function createProactive({ config = {}, store, mail: mailDep, calendar: calendarDep, notify, classify, goals, now = Date.now, intervalMs = 60_000 } = {}) {
  const dataDir = resolve(config.dataDir || './data');
  const file = join(dataDir, 'proactive-state.json');
  // mail/calendar may be late-bound proxies (or getters): resolve them and re-check `configured` on every use, never once.
  const mailNow = () => (typeof mailDep === 'function' ? mailDep() : mailDep);
  const calNow = () => (typeof calendarDep === 'function' ? calendarDep() : calendarDep);
  const tz = () => config.timezone || 'UTC';
  let stateNote = null;
  let lastError = null;
  let timer = null;
  let running = null;
  let lastTickAt = null;
  const lastRuns = {};
  const fails = new Map();

  try { mkdirSync(dataDir, { recursive: true, mode: 0o700 }); } catch { /* surfaces on save */ }
  let state;
  try {
    state = sanitizeState(JSON.parse(readFileSync(file, 'utf8')), now());
  } catch (error) {
    state = emptyState(now());
    if (error.code !== 'ENOENT') {
      stateNote = 'proactive state was unreadable; started fresh';
      try { renameSync(file, `${file}.corrupt-${now()}`); } catch { /* best effort */ }
    }
  }

  function save() {
    const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
      renameSync(temp, file);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* ignore */ }
      lastError = { at: now(), message: redactError(error, config) };
    }
  }
  const noteError = (where, error) => { lastError = { at: now(), where, message: redactError(error, config) }; };

  const mode = () => (MODES.includes(config.proactiveMode) ? config.proactiveMode : 'balanced');
  const quiet = () => parseQuietHours(config.quietHours ?? '23:00-07:00');
  const rateLimit = () => (Number.isFinite(config.proactiveRateLimit) && config.proactiveRateLimit > 0 ? config.proactiveRateLimit : 6);
  const isQuiet = t => inQuietHours(quiet(), parts(t, tz()).minutes);
  const sentLastHour = t => { state.sent = state.sent.filter(x => x > t - HOUR); return state.sent.length; };
  const rateOk = t => sentLastHour(t) < rateLimit();
  const available = (dep, method) => { try { return !!dep && dep.configured !== false && typeof dep[method] === 'function'; } catch { return false; } };
  const urgentLastHour = t => { state.urgent = state.urgent.filter(x => x > t - HOUR); return state.urgent.length; };
  const senderToday = (addr, t) => { const l = (state.senderLog[addr] || []).filter(x => x > t - DAY); if (l.length) state.senderLog[addr] = l; else delete state.senderLog[addr]; return l.length; };

  // ---------- delivery ----------
  async function sendNow(item, countRate) {
    let ok = false;
    try { ok = typeof notify === 'function' && (await notify(item.text, { urgent: !!item.urgent, kind: item.kind, plain: true })) !== false; }
    catch (error) { noteError('notify', error); }
    if (ok) {
      if (countRate) state.sent.push(now());
      state.counts.sent++;
      if (item.urgent) { state.counts.urgent++; state.urgent.push(now()); }
    }
    return ok;
  }
  function hold(item) {
    if (state.held.some(h => h.text === item.text)) return;
    state.held.push({ text: item.text, kind: item.kind, at: now(), expiresAt: item.expiresAt ?? null });
    state.counts.held++;
    while (state.held.length > LIMITS.maxHeld) { state.held.shift(); state.counts.dropped++; }
  }
  /** -> 'sent' | 'held' | 'failed'. urgent and bypass items skip quiet hours and the rate limit. */
  async function deliver(item) {
    const t = now();
    // Urgent mail skips quiet hours, but only within a hard global cap; beyond it the item is queued like any other.
    if (item.urgent && urgentLastHour(t) >= LIMITS.urgentPerHour) { state.counts.urgentCapped++; item = { ...item, urgent: false }; }
    if (item.urgent || item.bypass) return (await sendNow(item, false)) ? 'sent' : 'failed';
    if (isQuiet(t) || !rateOk(t)) { hold(item); return 'held'; }
    return (await sendNow(item, true)) ? 'sent' : 'failed';
  }
  async function flush() {
    const t = now();
    state.held = state.held.filter(h => !h.expiresAt || h.expiresAt > t);
    if (!state.held.length || isQuiet(t) || !rateOk(t)) return;
    const items = state.held;
    let item;
    if (items.length === 1) item = { text: items[0].text, kind: items[0].kind };
    else {
      const lines = items.slice(0, 12).map(h => `• ${clean(h.text.split('\n').filter(Boolean).join(' — '), 160)}`);
      if (items.length > 12) lines.push(`• …and ${items.length - 12} more`);
      item = { text: `While things were quiet (${items.length} updates):\n${lines.join('\n')}`, kind: 'digest' };
    }
    if (await sendNow(item, true)) { state.held = []; save(); }
  }
  /** Run delivery for a deduped key; returns true when the key should be marked done. */
  async function deliverOnce(key, item) {
    const result = await deliver(item);
    if (result === 'failed') {
      const n = (fails.get(key) || 0) + 1;
      fails.set(key, n);
      if (n < LIMITS.maxFails) return false;
    }
    fails.delete(key);
    return true;
  }

  // ---------- watchers ----------
  async function watchCalendar(t, m) {
    const calendar = calNow();
    const events = await calendar.upcoming({ fromMs: t, toMs: t + 50 * HOUR, limit: 100 });
    let fired = 0;
    const leadMs = (Number.isFinite(config.calendarLeadMinutes) && config.calendarLeadMinutes > 0 ? config.calendarLeadMinutes : 30) * MIN;
    for (const ev of Array.isArray(events) ? events.slice(0, 100) : []) {
      if (!ev || ev.allDay || !Number.isFinite(ev.start) || ev.start <= t) continue;
      const title = safeText(ev.title, 100) || '(untitled)';
      const stages = [{ k: 'lead', lead: leadMs, grace: Infinity }];
      if (m !== 'minimal' && IMPORTANT_EVENT.test(String(ev.title || ''))) stages.push({ k: 'day', lead: DAY, grace: 20 * MIN }, { k: 'hours', lead: 2 * HOUR, grace: 20 * MIN });
      const id = clean(ev.id ?? ev.title, 120);
      for (const stage of stages) {
        const key = `${id}|${ev.start}|${stage.k}`;
        if (state.seenCal[key]) continue;
        const fireAt = ev.start - stage.lead;
        if (t < fireAt) continue;
        if (t - fireAt > stage.grace) { state.seenCal[key] = t; continue; }
        const loc = safeText(ev.location, 60);
        const when = `${hhmm(ev.start, tz())}${loc ? `, ${loc}` : ''}`;
        const mins = Math.max(1, Math.ceil((ev.start - t) / MIN));
        const text = stage.k === 'lead' ? `⏰ "${title}" starts in ${mins} min (${when})`
          : stage.k === 'hours' ? `⏰ "${title}" is in about 2 hours (${when})`
            : `📅 Coming up: "${title}" ${dayLabel(ev.start, tz())} at ${when}`;
        // A flight or interview about to start is worth breaking quiet hours for; held, the alert would arrive too late.
        if (await deliverOnce(key, { text, kind: 'calendar', expiresAt: ev.start, bypass: stage.k === 'lead' && isQuiet(t) && IMPORTANT_EVENT.test(String(ev.title || '')) })) { state.seenCal[key] = now(); fired++; save(); }
      }
    }
    return fired;
  }

  let lastContactsAt = 0;
  /** Addresses the owner has written to (sent folder) or replied to (\Answered): the only "known sender" history we trust. */
  async function refreshContacts(mail, t) {
    if (t - lastContactsAt < LIMITS.contactsEveryMs) return;
    lastContactsAt = t;
    try {
      const sentList = await mail.listRecent({ folder: 'sent', limit: 50 });
      for (const msg of (Array.isArray(sentList) ? sentList : []).slice(0, 50)) {
        if (!msg || typeof msg.to !== 'string') continue;
        const at = Number.isFinite(msg.date) ? Math.min(msg.date, t) : t;
        for (const piece of msg.to.split(/[,;\s]+/).slice(0, 20)) {
          const a = senderAddress({ from: piece });
          if (a && at > (state.contacts[a] || 0)) state.contacts[a] = at;
        }
      }
    } catch (error) { noteError('contacts', error); }
    const keys = Object.keys(state.contacts);
    for (const k of keys) if (state.contacts[k] < t - LIMITS.contactWindowMs) delete state.contacts[k];
    const left = Object.keys(state.contacts);
    if (left.length > LIMITS.maxContacts) for (const k of left.sort((a, b) => state.contacts[a] - state.contacts[b]).slice(0, left.length - LIMITS.maxContacts)) delete state.contacts[k];
  }
  const trustOf = (msg, t) => evaluateTrust(msg, { contacts: state.contacts, trustedSenders: config.trustedSenders, trustedDomains: config.trustedDomains, now: t });

  async function watchMail(t, m) {
    const mail = mailNow();
    await refreshContacts(mail, t);
    const list = await mail.listRecent({ limit: 100 });
    const msgs = (Array.isArray(list) ? list : []).filter(x => x && typeof x === 'object').slice(0, 100)
      .sort((a, b) => (Number(a.date) || 0) - (Number(b.date) || 0));
    const unreadNow = new Set();
    let notified = 0, modelCalls = 0;
    for (const msg of msgs) {
      const key = clean(msg.messageId || (msg.uid != null ? `uid:${msg.uid}` : `${msg.from}|${msg.subject}|${msg.date}`), 250);
      const date = Number.isFinite(msg.date) ? msg.date : t;
      const tracked = state.mail[key];
      if (msg.unread !== false) unreadNow.add(key);
      if (tracked && msg.unread === false) tracked.unread = false;
      if (state.seenMail[key]) continue;
      if (msg.unread === false || date < t - LIMITS.mailWindowMs) {
        state.seenMail[key] = t;
        if (date < t - LIMITS.mailWindowMs) state.counts.backlogSuppressed++;
        continue;
      }
      let useClassify = classify;
      if (typeof classify === 'function') { if (modelCalls >= LIMITS.classifyPerTick) useClassify = undefined; else modelCalls++; }
      if (Array.isArray(msg.flags) && msg.flags.some(f => String(f).toLowerCase() === '\\answered')) { const a = senderAddress(msg); if (a) state.contacts[a] = Math.max(state.contacts[a] || 0, date); }
      const trust = trustOf(msg, t);
      let tri;
      try { tri = await triageMessage(msg, { classify: useClassify, trusted: trust.trusted }); }
      catch (error) { noteError('triage', error); continue; }
      const s = safeSummary(msg);
      if (tri.urgency >= 1 || tri.human) {
        state.mail[key] = { at: date, from: s.from, subject: s.subject, snippet: s.snippet, urgency: tri.urgency, human: !!tri.human, unread: true, nudged: false };
      }
      if (tri.capped) state.counts.untrustedCapped++;
      const wants = tri.urgency >= 3 || (tri.urgency === 2 && m !== 'minimal');
      if (wants) {
        const addr = s.address || `unknown:${s.from}`;
        if (senderToday(addr, now()) >= LIMITS.perSenderPerDay) state.counts.senderCapped++; // flood from one sender: tracked for the briefing, not notified
        else {
          const urgent = tri.urgency >= 3 && trust.trusted;
          const head = urgent ? '🚨 Urgent mail' : '📬 Mail that needs attention';
          const text = `${head}\nFrom: ${s.from}${trust.trusted ? '' : ' (unverified sender)'}\nSubject: ${s.subject}${s.snippet ? `\n${s.snippet}` : ''}`;
          if (!(await deliverOnce(key, { text, kind: 'mail', urgent }))) { delete state.mail[key]; continue; }
          (state.senderLog[addr] ||= []).push(now());
          notified++;
        }
      }
      state.seenMail[key] = now();
      state.counts.mailSeen++;
      save();
    }
    for (const [k, e] of Object.entries(state.mail)) if (e.unread && !unreadNow.has(k) && msgs.length) e.unread = false;
    return notified;
  }

  async function watchFollowUps(t) {
    const due = Object.entries(state.mail).filter(([, e]) => e.human && e.unread && !e.nudged && t - e.at >= LIMITS.followUpAfterMs);
    if (!due.length) return 0;
    const lines = due.slice(0, 5).map(([, e]) => `• ${e.from} — ${e.subject}`);
    const text = `Still unread after 2+ days:\n${lines.join('\n')}${due.length > 5 ? `\n…and ${due.length - 5} more` : ''}`;
    const key = `followup:${due.map(([k]) => k).join(',')}`.slice(0, 250);
    if (!(await deliverOnce(key, { text, kind: 'followup' }))) return 0;
    for (const [, e] of due) e.nudged = true;
    save();
    return due.length;
  }

  async function activeGoals() {
    if (!goals || typeof goals.list !== 'function') return [];
    try {
      const list = await goals.list();
      return (Array.isArray(list) ? list : []).filter(g => g && g.status === 'active');
    } catch (error) { noteError('goals', error); return []; }
  }
  async function eventsBetween(from, to) {
    const calendar = calNow();
    if (!available(calendar, 'upcoming')) return [];
    const list = await calendar.upcoming({ fromMs: from, toMs: to, limit: 100 });
    return (Array.isArray(list) ? list : []).filter(e => e && Number.isFinite(e.start)).sort((a, b) => a.start - b.start);
  }
  const firstTimed = list => list.find(e => !e.allDay) || list[0];
  const evLine = (e, z) => `• ${e.allDay ? 'All day' : hhmm(e.start, z)} ${safeText(e.title, 100) || '(untitled)'}`;
  const mailLine = e => `• ${e.from} — ${e.subject}`;

  async function buildBriefing(t) {
    const z = tz();
    const ds = dayStart(t, z);
    const tomorrow = dayStart(ds + 30 * HOUR, z);
    let today = [], next;
    try {
      const all = await eventsBetween(ds, tomorrow + DAY);
      today = all.filter(e => e.start < tomorrow && (e.allDay || (Number.isFinite(e.end) ? e.end : e.start) > t));
      next = firstTimed(all.filter(e => e.start >= tomorrow && e.start < tomorrow + DAY));
    } catch (error) { noteError('calendar', error); }
    const important = Object.values(state.mail).filter(e => e.unread && e.urgency >= 1).sort((a, b) => b.urgency - a.urgency || b.at - a.at);
    const followUps = Object.values(state.mail).filter(e => e.human && e.unread && t - e.at >= LIMITS.followUpAfterMs);
    const dueGoals = (await activeGoals()).filter(g => [g.dueAt, g.nextCheckAt].some(x => Number.isFinite(x) && x < tomorrow));
    const sections = [];
    if (today.length) sections.push(`Today (${dayLabel(t, z)}):\n${today.slice(0, 10).map(e => evLine(e, z)).join('\n')}`);
    if (next) sections.push(`Tomorrow starts with:\n${evLine(next, z)}`);
    if (important.length) sections.push(`Important unread:\n${important.slice(0, 8).map(mailLine).join('\n')}`);
    if (followUps.length) sections.push(`Follow-ups (unread 2+ days):\n${followUps.slice(0, 5).map(mailLine).join('\n')}`);
    if (dueGoals.length) sections.push(`Goals due:\n${dueGoals.slice(0, 5).map(g => `• ${safeText(g.title, 100)}`).join('\n')}`);
    return sections.length ? `Good morning.\n\n${sections.join('\n\n')}` : null;
  }

  async function watchBriefing(t, m) {
    const target = toMinutes(config.briefingTime ?? '07:30');
    if (target == null || m === 'off' || m === 'minimal') return 0;
    const p = parts(t, tz());
    if (state.lastBriefingDate === p.date || p.minutes < target || p.minutes >= target + LIMITS.briefingWindowMs / MIN) return 0;
    const text = await buildBriefing(t);
    if (text == null && m !== 'chatty') { state.lastBriefingDate = p.date; save(); return 0; }
    const body = text ?? 'Good morning. Nothing on your agenda or in your inbox needs attention today.';
    if (!(await deliverOnce(`briefing:${p.date}`, { text: body, kind: 'briefing', bypass: true }))) return 0;
    state.lastBriefingDate = p.date; save();
    return 1;
  }

  async function watchChatty(t) {
    const p = parts(t, tz());
    let n = 0;
    const wrap = toMinutes(config.wrapupTime ?? '20:00');
    if (wrap != null && state.lastWrapupDate !== p.date && p.minutes >= wrap && p.minutes < wrap + 120) {
      const z = tz();
      const ds = dayStart(t, z);
      const tomorrow = dayStart(ds + 30 * HOUR, z);
      let next;
      try { next = firstTimed(await eventsBetween(tomorrow, tomorrow + DAY)); } catch (error) { noteError('calendar', error); }
      const unread = Object.values(state.mail).filter(e => e.unread && e.urgency >= 1);
      const g = await activeGoals();
      const lines = [];
      if (next) lines.push(`Tomorrow starts with: ${next.allDay ? 'all day' : hhmm(next.start, z)} ${safeText(next.title, 100)}`);
      if (unread.length) lines.push(`${unread.length} important message${unread.length > 1 ? 's' : ''} still unread.`);
      if (g.length) lines.push(`${g.length} active goal${g.length > 1 ? 's' : ''}.`);
      if (!lines.length) { state.lastWrapupDate = p.date; save(); }
      else if (await deliverOnce(`wrap:${p.date}`, { text: `Evening wrap-up:\n${lines.map(l => `• ${l}`).join('\n')}`, kind: 'wrapup' })) { state.lastWrapupDate = p.date; save(); n++; }
    }
    const check = toMinutes(config.goalCheckTime ?? '13:00');
    if (check != null && state.lastGoalDate !== p.date && p.minutes >= check && p.minutes < check + 120) {
      const g = await activeGoals();
      if (!g.length) { state.lastGoalDate = p.date; save(); }
      else {
        const titles = g.slice(0, 3).map(x => safeText(x.title, 80)).join('; ');
        if (await deliverOnce(`goal:${p.date}`, { text: `Goal check-in: ${titles}. Want me to work on any of these?`, kind: 'goal' })) { state.lastGoalDate = p.date; save(); n++; }
      }
    }
    return n;
  }

  function prune(t) {
    for (const k of Object.keys(state.seenMail)) if (state.seenMail[k] < t - 30 * DAY) delete state.seenMail[k];
    for (const k of Object.keys(state.seenCal)) if (state.seenCal[k] < t - 3 * DAY) delete state.seenCal[k];
    for (const [k, e] of Object.entries(state.mail)) if (e.at < t - 7 * DAY || (!e.unread && e.at < t - DAY)) delete state.mail[k];
    for (const k of Object.keys(state.senderLog)) senderToday(k, t);
    const keys = Object.keys(state.seenMail);
    if (keys.length > 3000) for (const k of keys.sort((a, b) => state.seenMail[a] - state.seenMail[b]).slice(0, keys.length - 3000)) delete state.seenMail[k];
    const mk = Object.keys(state.mail);
    if (mk.length > LIMITS.maxTracked) for (const k of mk.sort((a, b) => state.mail[a].at - state.mail[b].at).slice(0, mk.length - LIMITS.maxTracked)) delete state.mail[k];
  }

  async function run(name, fn) {
    if (!fn) { lastRuns[name] = { at: now(), skipped: true }; return; }
    try { const count = await fn(); lastRuns[name] = { at: now(), ok: true, count }; }
    catch (error) { lastRuns[name] = { at: now(), ok: false }; noteError(name, error); }
  }

  async function runTick() {
    const t = now();
    lastTickAt = t;
    const m = mode();
    if (m === 'off') return { mode: m, skipped: true };
    await flush();
    await run('calendar', available(calNow(), 'upcoming') ? () => watchCalendar(t, m) : null);
    await run('mail', available(mailNow(), 'listRecent') ? () => watchMail(t, m) : null);
    if (m !== 'minimal') await run('followups', () => watchFollowUps(t));
    await run('briefing', () => watchBriefing(t, m));
    if (m === 'chatty') await run('chatty', () => watchChatty(t));
    await flush();
    prune(t);
    save();
    return { mode: m, runs: { ...lastRuns } };
  }

  function tick() {
    if (!running) running = runTick().catch(error => { noteError('tick', error); return { mode: mode(), error: true }; }).finally(() => { running = null; });
    return running;
  }

  function nextBriefing() {
    const target = toMinutes(config.briefingTime ?? '07:30');
    if (target == null || mode() === 'off' || mode() === 'minimal') return null;
    const t = now();
    const p = parts(t, tz());
    const ds = dayStart(t, tz());
    const todayPending = state.lastBriefingDate !== p.date && p.minutes < target + LIMITS.briefingWindowMs / MIN;
    const base = todayPending ? ds : dayStart(ds + 30 * HOUR, tz());
    return new Date(base + target * MIN).toISOString();
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => { tick(); }, intervalMs);
      timer.unref?.();
      tick();
    },
    stop() { if (timer) { clearInterval(timer); timer = null; } },
    tick,
    async triggerBriefing() {
      const t = now();
      const text = (await buildBriefing(t)) ?? 'Good morning. Nothing on your agenda or in your inbox needs attention today.';
      const sent = (await deliver({ text, kind: 'briefing', bypass: true })) === 'sent';
      if (sent) { state.lastBriefingDate = parts(t, tz()).date; save(); }
      return { sent, text };
    },
    status() {
      const t = now();
      return {
        mode: mode(),
        running: !!timer,
        quietNow: isQuiet(t),
        quietHours: config.quietHours ?? '23:00-07:00',
        lastTickAt,
        lastRuns: { ...lastRuns },
        watchers: { calendar: available(calNow(), 'upcoming'), mail: available(mailNow(), 'listRecent'), goals: !!goals },
        counts: { ...state.counts, held: state.held.length, totalHeld: state.counts.held, sentLastHour: sentLastHour(t), tracked: Object.keys(state.mail).length, urgentLastHour: urgentLastHour(t), knownContacts: Object.keys(state.contacts).length },
        lastBriefingDate: state.lastBriefingDate,
        nextBriefing: nextBriefing(),
        lastError,
        note: stateNote,
      };
    },
  };
}

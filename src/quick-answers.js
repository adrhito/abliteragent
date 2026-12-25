import { zonedToEpoch } from './connectors/calendar-ics.js';
// Questions a small model gets wrong from memory, answered in code: the time, the date and the calendar.
const LEAD = /^(?:(?:hey|ok|okay|yo|so)[,\s]+)?/i;

export function parseClockQuestion(text) {
  const t = String(text ?? '').trim().replace(LEAD, '').replace(/[?.!\s]+$/, '');
  if (/^what(?:'s| is)? ?(?:the )?time(?: is it)?(?: now| right now)?$/i.test(t)) return 'time';
  if (/^what(?:'s| is)? ?(?:the |today'?s )?(?:date|day)(?: is it| today| is today)?(?: today)?$/i.test(t)) return 'date';
  return null;
}

export function answerClock(kind, { now = Date.now(), timezone = 'UTC' } = {}) {
  const format = options => new Intl.DateTimeFormat('en-US', { timeZone: timezone, ...options }).format(new Date(now));
  return kind === 'time' ? `It is ${format({ hour: 'numeric', minute: '2-digit' })}.` : `Today is ${format({ weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}.`;
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAY = /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i;
// Days from today to the named weekday; the same day of the week means today.
const daysUntil = (name, now, timezone) => (WEEKDAYS.indexOf(name) - WEEKDAYS.indexOf(new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'long' }).format(new Date(now)).toLowerCase()) + 7) % 7;
const titled = name => name[0].toUpperCase() + name.slice(1);

export function parseCalendarQuestion(text) {
  const t = String(text ?? '').trim().replace(LEAD, '').replace(/[?.!\s]+$/, '');
  if (t.length > 100 || /\b(?:add|create|schedule|move|cancel|delete|remove|invite|connect|set ?up|remind)\b/i.test(t)) return null;
  const asks = /^(?:what(?:'s| is| do i have)?|anything|do i have (?:anything|any (?:meetings|events|plans))|show(?: me)?|check)\b.*\b(?:calendar|schedule|agenda|meetings|events)\b/i.test(t)
    || /^(?:what do i have|am i (?:free|busy)|do i have anything)\b.*\b(?:today|tonight|tomorrow|this week|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.test(t);
  // "a good agenda for team meetings" and mail about events are other requests.
  if (!asks || /\b(?:e-?mails?|mail|inbox|gmail)\b/i.test(t) || !/\b(?:my|i|today|tonight|tomorrow|this week|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.test(t)) return null;
  const named = WEEKDAY.exec(t)?.[1].toLowerCase();
  if (named) return named;
  return /\btomorrow\b/i.test(t) ? 'tomorrow' : /\bweek\b/i.test(t) ? 'week' : /\btoday|tonight\b/i.test(t) ? 'today' : 'week';
}

const dayKey = (ms, timezone) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

export async function answerCalendar(range, { calendar, now = Date.now(), timezone = 'UTC' } = {}) {
  if (!calendar?.configured) return 'Your calendar is not connected, so I cannot see it. Send /connect calendar to set it up.';
  const events = await calendar.upcoming({ fromMs: now - 86400000, toMs: now + 8 * 86400000, limit: 50 });
  const first = range === 'tomorrow' ? 1 : WEEKDAYS.includes(range) ? daysUntil(range, now, timezone) : 0;
  const wanted = new Set(Array.from({ length: range === 'week' ? 7 : 1 }, (_, i) => dayKey(now + (first + i) * 86400000, timezone)));
  // An all-day event belongs to its calendar date, whatever the zone.
  const hits = events.filter(e => wanted.has(e.allDay ? dayKey(e.start + 43200000, timezone) : dayKey(e.start, timezone)));
  const label = range === 'week' ? 'in the next 7 days' : WEEKDAYS.includes(range) ? `on ${titled(range)}` : range;
  if (!hits.length) return `Nothing on your calendar ${label}.`;
  const show = e => {
    const when = e.allDay ? new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short' }).format(new Date(e.start + 43200000)) + ' all day'
      : new Intl.DateTimeFormat('en-US', { timeZone: timezone, ...(range === 'week' ? { weekday: 'short' } : {}), hour: 'numeric', minute: '2-digit' }).format(new Date(e.start));
    return `${when}: ${String(e.title).slice(0, 80)}`;
  };
  return `On your calendar ${label}: ${hits.slice(0, 12).map(show).join('; ')}${hits.length > 12 ? `; and ${hits.length - 12} more` : ''}.`;
}

// "find me a time to call mom", "when am I free tomorrow": answered from the calendar, never guessed.
export function parseFreeTime(text) {
  const t = String(text ?? '').trim().replace(LEAD, '').replace(/[?.!\s]+$/, '');
  if (t.length > 120) return null;
  const m = /^(?:find (?:me )?(?:a |some )?(?:free )?time|when am i (?:free|available|open)|when do i have (?:free )?time)\b(.*)$/i.exec(t);
  if (!m) return null;
  const day = /\b(today|tonight|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.exec(m[1])?.[1].toLowerCase();
  const what = /\b(?:to|for)\s+(.+?)(?:\s+(?:today|tonight|tomorrow|this week|(?:on |next )?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)))?$/i.exec(m[1])?.[1] ?? '';
  return { day: day === 'tonight' ? 'today' : day ?? 'soon', what };
}

export async function answerFreeTime({ day, what }, { calendar, now = Date.now(), timezone = 'UTC' } = {}) {
  if (!calendar?.configured) return 'Your calendar is not connected, so I cannot see when you are free. Send /connect calendar to set it up.';
  const events = await calendar.upcoming({ fromMs: now - 86400000, toMs: now + 8 * 86400000, limit: 50 });
  const offsets = day === 'today' ? [0] : day === 'tomorrow' ? [1] : WEEKDAYS.includes(day) ? [daysUntil(day, now, timezone)] : [0, 1, 2];
  const at = (key, hour) => zonedToEpoch(Date.parse(`${key}T00:00:00Z`) + hour * 3600000, timezone);
  const time = ms => new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
  const days = [];
  for (const offset of offsets) {
    const key = dayKey(now + offset * 86400000, timezone);
    // Daytime only, starting no earlier than the next quarter hour.
    let from = Math.max(at(key, 9), Math.ceil(now / 900000) * 900000);
    const until = at(key, 21), gaps = [];
    const busy = events.filter(e => !e.allDay).map(e => [e.start, e.end > e.start ? e.end : e.start + 3600000]).filter(([s, e]) => e > from && s < until).sort((a, b) => a[0] - b[0]);
    for (const [start, end] of [...busy, [until, until]]) {
      if (start - from >= 30 * 60000) gaps.push(`${time(from)} to ${time(start)}`);
      from = Math.max(from, end);
    }
    const name = offset === 0 ? 'today' : offset === 1 ? 'tomorrow' : new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'long' }).format(new Date(now + offset * 86400000));
    if (gaps.length) days.push(`${name}: ${gaps.slice(0, 3).join(', ')}`);
  }
  if (!days.length) return `I see no free half hour between 9 AM and 9 PM ${day === 'soon' ? 'in the next three days' : WEEKDAYS.includes(day) ? `on ${titled(day)}` : day}.`;
  return `You are free ${days.join('; ')}.${what ? ` When should I remind you to ${what}?` : ''}`;
}

// "what can you do": a small model invents abilities here, so the answer lists only what this install really has.
// "show me your screen" asks for a screenshot; a small model tends to say it has no screen.
export function parseScreenRequest(text) {
  const t = String(text ?? '').trim().toLowerCase().replace(/[?.!\s]+$/, '').replace(/^(?:(?:hey|ok|okay|yo|so)[,\s]+)?(?:(?:can|could|will|would) (?:you|u) |please |pls )?/, '').replace(/ (?:please|pls|right now|now)$/, '');
  return /^(?:(?:show|send)(?: me)?|take|grab|get|let me see)(?: a)?(?: (?:screenshot|picture|pic|photo) of)? (?:your|the sandbox(?:'s)?) (?:screen|desktop|browser)$/.test(t)
    || /^(?:what(?:'s| is) on your screen|screenshot (?:your|the) screen|(?:take|send me) a screenshot)$/.test(t);
}

export function parseHelpQuestion(text) {
  const t = String(text ?? '').trim().replace(LEAD, '').replace(/[?.!\s]+$/, '');
  return /^(?:what (?:can|do) you do(?: for me)?|what are you able to do|what can i (?:ask|tell) you(?: to do)?|how can you help(?: me)?)$/i.test(t);
}

export function answerHelp({ mail = false, calendar = false } = {}) {
  const have = ['look things up on the web and use websites', 'set one-off and repeating reminders', 'remember things you tell me', 'save and send you files'];
  const missing = [];
  if (mail) have.push('read and send your email'); else missing.push('email (/connect gmail)');
  if (calendar) have.push('check your calendar'); else missing.push('your calendar (/connect calendar)');
  return `I can ${have.slice(0, -1).join(', ')} and ${have.at(-1)}. Try "remind me tomorrow at 9 to call mom".${missing.length ? ` Not connected yet: ${missing.join(' and ')}.` : ''} Send /help for commands.`;
}

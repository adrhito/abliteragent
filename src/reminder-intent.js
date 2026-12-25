// "remind me to call mom at 6" is handled in code: small models tend to say they set a reminder without setting one.
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WHEN = [
  /\bin\s+(\d{1,4}|an?|half an)\s*(minutes?|mins?|hours?|hrs?|days?)\b(\s+and\s+a\s+half\b)?/i,
  /\b(?:(?:on\s+|next\s+)?(today|tonight|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+)?(?:at\s+)?\b(\d{1,2}):(\d{2})\s*(a\.?m\.?|p\.?m\.?)?(?:\s+(today|tonight|tomorrow))?/i,
  /\b(?:(?:on\s+|next\s+)?(today|tonight|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+)?(?:at\s+(\d{1,2})()\s*(a\.?m\.?|p\.?m\.?)?|(\d{1,2})()\s*(a\.?m\.?|p\.?m\.?))(?:\s+(today|tonight|tomorrow))?/i,
  /\b(?:at\s+)?()(noon|midnight)()()/i,
];

// The owner's wall clock as a UTC-based Date, so date arithmetic ignores the machine's own timezone.
function wallClock(now, timezone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(now).map(x => [x.type, x.value]));
  return new Date(Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute));
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const titled = word => word[0].toUpperCase() + word.slice(1);
const what = rest => rest.replace(/\s+/g, ' ').trim().replace(/^(?:to|that|about)\s+/i, '').replace(/\s+(?:to|at|on)$/i, '').replace(/^[,:-]\s*|[.!,]+$/g, '').trim();
const clock = d => `${((d.getUTCHours() + 11) % 12) + 1}:${String(d.getUTCMinutes()).padStart(2, '0')} ${d.getUTCHours() < 12 ? 'AM' : 'PM'}`;

// Returns { args, reply } to create a reminder, { ask } when something is missing, or null when it is not a reminder.
export function parseReminder(text, { now = Date.now(), timezone = 'UTC' } = {}) {
  const t = String(text ?? '').trim();
  if (!t || t.length > 400 || t.startsWith('/')) return null;
  const m = /^(.*?)\b(?:(?:can|could|will) you\s+|please\s+)?(?:remind me|set (?:a |an )?reminder)\b(.*)$/i.exec(t.replace(/[?]+$/, ''));
  // "don't remind me", "can you remind me what she said" and stories about reminders set nothing.
  if (!m || /\b(?:did|do|does|why|what|which|forgot)\b/i.test(m[1]) || /\b(?:don'?t|never|no need|stop|won'?t|didn'?t)(?:\s+(?:need|have|want|to|you|ever))*\s*$/i.test(m[1]) || /^\s*(?:what|who|where|when|why|how|if|whether)\b/i.test(m[2])) return null;
  let rest = `${m[1]} ${m[2]}`.replace(/^\s*(?:hey|ok|okay|also|and|please|pls)[,\s]+/i, ' ').replace(/^\s*for\s+/, ' ');
  // "every monday", "daily", "every month on the 1st".
  let repeat = '', weekday = '', fallback = '';
  rest = rest.replace(/\bevery\s+(day|weekday|week|month|morning|evening|night|(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?)\b|\b(daily|weekly|monthly)\b/i, (all, every, word) => {
    const w = (every ?? word).toLowerCase().replace(/days$/, 'day');
    if (DAYS.includes(w)) { repeat = 'weekly'; weekday = w; } else repeat = { day: 'daily', weekday: 'weekdays', week: 'weekly', month: 'monthly', morning: 'daily', evening: 'daily', night: 'daily' }[w] ?? w;
    fallback = { morning: 'at 9am', evening: 'at 6pm', night: 'at 9pm' }[w] ?? '';
    return ' ';
  });
  if (/\b(?:every|each)\b/i.test(rest)) return { ask: 'I can repeat daily, on weekdays, weekly or monthly. Which one, and at what time?' };

  // "on January 5", "on the 15th".
  let date = null;
  rest = rest.replace(/\bon\s+(?:(jan|feb|mar|apr|may|june?|july?|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?|the\s+(\d{1,2})(?:st|nd|rd|th))\b/i, (all, month, day, only) => {
    date = { month: month ? MONTHS.indexOf(month.slice(0, 3).toLowerCase()) : null, day: Number(day ?? only) };
    return ' ';
  });

  // "in the morning" settles am or pm; "1730" is a clock time.
  let part = '';
  rest = rest.replace(/\b(?:in the (morning)|in the (?:afternoon|evening)|at night)\b/i, (all, am) => { part = am ? 'a' : 'p'; return ' '; })
    .replace(/\bat\s+([01]?\d|2[0-3])([0-5]\d)\b/i, 'at $1:$2');

  // "monday morning" is a time; beside an exact time it only settles am or pm.
  rest = rest.replace(/\b(today|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+(morning|afternoon|evening)\b/i, (all, day, when) => {
    if (/\d|\b(?:noon|midnight)\b/i.test(rest)) { part = /^m/i.test(when) ? 'a' : 'p'; return day; }
    return `${day} at ${{ m: '9am', a: '2pm', e: '6pm' }[when[0].toLowerCase()]}`;
  });

  if (fallback && !WHEN.some(re => re.test(rest))) rest = `${rest} ${fallback}`;
  else if (/^at (?:6|9)pm$/.test(fallback)) part = 'p';

  const here = wallClock(now, timezone);
  // A date alone means that morning.
  if (date && !WHEN.some(re => re.test(rest))) rest = `${rest} at 9am`;
  let found = null, pattern = -1;
  for (let i = 0; i < WHEN.length && !found; i++) { found = WHEN[i].exec(rest); if (found) pattern = i; }
  let dayOnly = null;
  if (found) rest = rest.slice(0, found.index) + ' ' + rest.slice(found.index + found[0].length);
  // A day given apart from the time: "tomorrow remind me to ... at 9".
  const loose = /\b(?:on\s+|next\s+)?(today|tonight|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.exec(rest);
  if (loose) { dayOnly = loose[1].toLowerCase(); rest = rest.slice(0, loose.index) + ' ' + rest.slice(loose.index + loose[0].length); }
  const task = what(rest);
  if (/\b(?:next (?:week|month|year)|day after tomorrow|on the \d{1,2}(?:st|nd|rd|th)?\b|(?:on )?(?:jan|feb|mar|apr|may|june?|july?|aug|sept?|oct|nov|dec)[a-z]* \d{1,2}(?:st|nd|rd|th)?\b(?= |$)|\d{1,2}\/\d{1,2})/i.test(rest) && /\b(?:at|on|next|after)\b/i.test(rest)) return { ask: 'I can take today, tonight, tomorrow, a weekday, or "in N days". When exactly should I remind you?' };
  if (found && WHEN.some(re => re.test(rest))) return { ask: 'That has two times in it. Give me one reminder at a time.' };
  if (!task) return { ask: 'What should I remind you about?' };
  if (!found) return { ask: `When should I remind you to ${task}?` };

  if (pattern === 0) {
    const n = /half/i.test(found[1]) ? 0.5 : /^an?$/i.test(found[1]) ? 1 : Number(found[1]);
    const unit = found[2].toLowerCase()[0];
    const minutes = (n + (found[3] ? 0.5 : 0)) * (unit === 'm' ? 1 : unit === 'h' ? 60 : 1440);
    const due = new Date(here.getTime() + minutes * 60000);
    const label = minutes < 1440 ? `at ${clock(due)}` : `on ${DAYS[due.getUTCDay()]} at ${clock(due)}`;
    return { args: { text: task, in_minutes: minutes }, reply: `Okay, I'll remind you to ${task} ${label}.` };
  }

  const g = found.slice(1);
  const day = weekday || (g[0] || g[4] && /^t/i.test(g[4]) && g[4] || g[7] || dayOnly || '').toLowerCase();
  let hour, minute, half;
  if (pattern === 3) { hour = /noon/i.test(g[1]) ? 12 : 0; minute = 0; half = 'fixed'; }
  else if (pattern === 2) { hour = Number(g[1] ?? g[4]); minute = 0; half = (g[3] || g[6] || '')[0]?.toLowerCase(); }
  else { hour = Number(g[1]); minute = Number(g[2]); half = (g[3] || '')[0]?.toLowerCase(); }
  if (part && half !== 'f') half = part;
  if (day === 'tonight' && half !== 'f' && (hour === 12 || hour <= 4)) half = 'late';
  if (hour > 23 || minute > 59 || (half && half !== 'f' && (hour < 1 || hour > 12))) return { ask: `What time should I remind you to ${task}?` };

  const at = (offset, h) => new Date(Date.UTC(here.getUTCFullYear(), here.getUTCMonth(), here.getUTCDate() + offset, h, minute));
  let offset = day === 'tomorrow' ? 1 : 0;
  if (DAYS.includes(day)) offset = ((DAYS.indexOf(day) - here.getUTCDay() + 7) % 7) || (repeat ? 0 : 7);
  if (date) {
    const year = here.getUTCFullYear(), today = Date.UTC(year, here.getUTCMonth(), here.getUTCDate());
    let target = Date.UTC(year, date.month ?? here.getUTCMonth(), date.day);
    if (target < today) target = date.month === null ? Date.UTC(year, here.getUTCMonth() + 1, date.day) : Date.UTC(year + 1, date.month, date.day);
    if (new Date(target).getUTCDate() !== date.day) return { ask: `That date does not exist. When should I remind you to ${task}?` };
    offset = Math.round((target - today) / 86400000);
  }
  let due;
  if (half === 'late') due = at(offset + 1, hour % 12);
  else if (half === 'a' || half === 'p') due = at(offset, (hour % 12) + (half === 'p' ? 12 : 0));
  else if (half === 'fixed' || hour === 0 || hour > 12) due = at(offset, hour);
  else if (day === 'tonight') due = at(offset, (hour % 12) + 12);
  else if (offset || date || repeat) due = at(offset, hour <= (repeat || date ? 6 : 7) ? hour + 12 : hour);
  else {
    // No am or pm and no other day: the next time the clock reads this.
    due = [at(0, hour % 12), at(0, (hour % 12) + 12), at(1, hour % 12)].find(d => d > here && (d.getUTCHours() >= 7 || minute === 0 && d.getUTCHours() === 0));
    due ??= at(1, hour <= 7 ? hour + 12 : hour);
  }
  // A time that has passed means the next one, unless the owner named today.
  if (due <= here) {
    if (date) return { ask: `${clock(due)} has already passed today. When should I remind you to ${task}?` };
    if (repeat === 'weekly' && weekday) due = new Date(due.getTime() + 6 * 86400000); // plus the day added below
    if (day === 'today' || day === 'tonight') return { ask: `${clock(due)} has already passed today. When should I remind you to ${task}?` };
    due = new Date(due.getTime() + 86400000);
  }
  while (repeat === 'weekdays' && (due.getUTCDay() === 0 || due.getUTCDay() === 6)) due = new Date(due.getTime() + 86400000);
  const local_datetime = due.toISOString().slice(0, 16);
  if (repeat) {
    const often = repeat === 'daily' ? 'every day' : repeat === 'weekdays' ? 'every weekday' : repeat === 'weekly' ? `every ${titled(DAYS[due.getUTCDay()])}` : `every month on day ${due.getUTCDate()}`;
    return { args: { text: task, local_datetime, repeat }, reply: `Okay, I'll remind you to ${task} ${often} at ${clock(due)}.` };
  }
  const days = Math.round((Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate()) - Date.UTC(here.getUTCFullYear(), here.getUTCMonth(), here.getUTCDate())) / 86400000);
  const label = days === 0 ? 'today' : days === 1 ? 'tomorrow' : days < 7 ? `on ${titled(DAYS[due.getUTCDay()])}` : `on ${titled(MONTH_NAMES[due.getUTCMonth()])} ${due.getUTCDate()}`;
  return { args: { text: task, local_datetime }, reply: `Okay, I'll remind you to ${task} ${label} at ${clock(due)}.` };
}

// "what reminders do I have", "cancel the reminder to call mom".
export function parseReminderQuery(text) {
  const t = String(text ?? '').trim().replace(/[.!?]+$/, '');
  if (/^(?:(?:what|which)\s+reminders?\s+(?:do i have|are (?:set|there|pending))|(?:show|list|check)(?: me)?(?: all)?(?: my| the)? reminders|my reminders|reminders)$/i.test(t)) return { action: 'list' };
  const m = /^(?:please\s+|can you\s+)?(?:cancel|delete|remove|clear)\s+(?:my |the |that )?(?:(all)\s+(?:my |the )?reminders|reminder(?:\s+(?:to|about|for)\s+(.{2,100}))?|(.{2,60}?)\s+reminder)$/i.exec(t);
  if (m) return { action: 'cancel', all: Boolean(m[1]), about: (m[2] ?? m[3] ?? '').trim().toLowerCase() };
  const ordinal = /^(?:cancel|delete|remove) the (first|second|third|fourth|fifth|last) reminder$/i.exec(t)?.[1];
  return ordinal ? { action: 'cancel', all: false, about: ordinal.toLowerCase() } : null;
}

export async function answerReminderQuery(query, { tools, conversationId, timezone = 'UTC' }) {
  const all = (await tools.execute('reminder_list', {}, { conversationId }))?.reminders ?? [];
  const when = r => new Date(r.dueAt).toLocaleString('en-US', { timeZone: timezone, weekday: 'short', hour: 'numeric', minute: '2-digit' });
  const show = list => list.map(r => `${r.text}, ${when(r)}${r.repeat ? ` (${r.repeat})` : ''}`).join('; ');
  if (!all.length) return 'You have no reminders set.';
  if (query.action === 'list') return `${show(all)}.`;
  const time = /^(\d{1,2})(?::(\d\d))?\s*([ap])\.?m\.?$/i.exec(query.about);
  const exact = all.filter(r => r.text.toLowerCase() === query.about);
  const matches = r => time ? new Date(r.dueAt).toLocaleString('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit' }).replace(/\s+/g, ' ') === `${Number(time[1])}:${time[2] ?? '00'} ${time[3].toUpperCase()}M` : r.text.toLowerCase().includes(query.about);
  // "cancel the second one" counts in the order the list shows them.
  const nth = /^(?:the )?(first|second|third|fourth|fifth|last)(?: one)?$/.exec(query.about)?.[1];
  const picked = nth ? [nth === 'last' ? all.at(-1) : all[['first', 'second', 'third', 'fourth', 'fifth'].indexOf(nth)]].filter(Boolean) : null;
  const hits = picked ? picked : query.all ? all : exact.length ? exact : query.about ? all.filter(matches) : all;
  if (!hits.length) return `No reminder matches "${query.about}". You have: ${show(all)}.`;
  if (hits.length > 1 && !query.all) return `Which one? ${show(hits)}. Say "cancel the reminder to ..." with its words.`;
  for (const r of hits) await tools.execute('reminder_cancel', { id: r.id }, { conversationId });
  return `Cancelled: ${hits.map(r => r.text).join('; ')}.`;
}

// "make it 7", "actually tomorrow at 8" right after a reminder was set moves that reminder.
export function parseReminderChange(said, lastReply, options) {
  const last = /^Okay, I'll remind you to (.+?) (today|tomorrow|on \w+(?: \d+)?)?\s*at (\d{1,2}):\d\d (AM|PM)\.$/.exec(String(lastReply ?? ''));
  if (!last) return null;
  const m = /^(?:(?:no|actually|sorry|wait)[,\s]+)?(?:(?:make|change|move|push) (?:it|that)(?: to| back to)?\s+)?(.{1,30}?)(?:\s+instead)?[.!]?$/i.exec(String(said).trim());
  const marked = /^(?:no|actually|sorry|wait|make|change|move|push)\b|\binstead[.!]?$/i.test(String(said).trim());
  if (!m || !marked) return null;
  const [, task, day = '', , half] = last;
  let when = m[1].trim().replace(/^at\s+/i, '');
  const relative = /^in\s/i.test(when);
  const hasDay = /\b(?:today|tonight|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.test(when);
  const hourOnly = /^(\d{1,2}(?::\d\d)?)$/.exec(when);
  if (hourOnly) when = `${hourOnly[1]} ${half.toLowerCase()}`;
  if (!relative && /^\d/.test(when)) when = `at ${when}`;
  if (!relative && !hasDay && day && day !== 'today') when = `${/\d/.test(day) ? day : day.replace(/^on /, '')} ${when}`;
  const parsed = parseReminder(`remind me to ${task} ${when}`, options);
  return parsed?.args && parsed.args.text.toLowerCase() === task.toLowerCase() ? { ...parsed, replaces: task } : null;
}

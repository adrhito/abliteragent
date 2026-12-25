import test from 'node:test';
import assert from 'node:assert/strict';
import { createCalendar, parseIcs, zonedToEpoch, isPrivateAddress } from '../src/connectors/calendar-ics.js';

const cal = body => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\n${body}\r\nEND:VCALENDAR\r\n`;
const ev = lines => `BEGIN:VEVENT\r\n${lines.join('\r\n')}\r\nEND:VEVENT`;
const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
const FROM = Date.UTC(2026, 0, 1), TO = Date.UTC(2028, 0, 1);
const run = (text, opts = {}) => parseIcs(text, { timezone: 'UTC', fromMs: FROM, toMs: TO, ...opts });
const starts = (text, opts) => run(text, opts).map(e => iso(e.start));

test('UTC event with folded lines and escaped text', () => {
  const [e] = run(cal(ev(['UID:a1', 'SUMMARY:Lunch\\, with Bob\\; and\\nteam', 'DESCRIPTION:line one\\nline', ' two folded', 'LOCATION:Cafe \\\\ Main', 'URL:https://example.com/x', 'DTSTART:20261220T120000Z', 'DTEND:20261220T130000Z'])));
  assert.equal(e.title, 'Lunch, with Bob; and team');
  assert.equal(e.description, 'line one\nlinetwo folded');
  assert.equal(e.location, 'Cafe \\ Main');
  assert.equal(e.url, 'https://example.com/x');
  assert.equal(iso(e.start), '2026-12-20T12:00:00Z');
  assert.equal(e.end - e.start, 3600_000);
  assert.equal(e.allDay, false);
  assert.equal(e.id, 'a1');
});

test('folded line inside a property name/value across a split multi-byte-safe boundary', () => {
  const [e] = run(cal(ev(['UID:f', 'SUMMARY:Very lo', ' ng title', 'DTSTART:20261220T120000Z'])));
  assert.equal(e.title, 'Very long title');
});

test('TZID via Intl: winter and summer offsets differ; floating uses the configured timezone', () => {
  const nyWinter = run(cal(ev(['UID:w', 'DTSTART;TZID=America/New_York:20261220T090000', 'DTEND;TZID=America/New_York:20261220T100000'])));
  assert.equal(iso(nyWinter[0].start), '2026-12-20T14:00:00Z');
  const nySummer = run(cal(ev(['UID:s', 'DTSTART;TZID=America/New_York:20260715T090000'])));
  assert.equal(iso(nySummer[0].start), '2026-07-15T13:00:00Z');
  const floating = run(cal(ev(['UID:f', 'DTSTART:20261220T090000'])), { timezone: 'Europe/Berlin' });
  assert.equal(iso(floating[0].start), '2026-12-20T08:00:00Z');
  const unknownTz = run(cal(ev(['UID:u', 'DTSTART;TZID=Mars/Olympus:20261220T090000'])), { timezone: 'Europe/Berlin' });
  assert.equal(iso(unknownTz[0].start), '2026-12-20T08:00:00Z');
  assert.equal(iso(zonedToEpoch(Date.UTC(2026, 6, 1, 12), 'Asia/Tokyo')), '2026-07-01T03:00:00Z');
});

test('all-day events (single, multi-day, DURATION)', () => {
  const one = run(cal(ev(['UID:d1', 'SUMMARY:Holiday', 'DTSTART;VALUE=DATE:20261224'])));
  assert.equal(one[0].allDay, true);
  assert.equal(iso(one[0].start), '2026-12-24T00:00:00Z');
  assert.equal(iso(one[0].end), '2026-12-25T00:00:00Z');
  const multi = run(cal(ev(['UID:d2', 'DTSTART;VALUE=DATE:20261224', 'DTEND;VALUE=DATE:20261227'])));
  assert.equal(iso(multi[0].end), '2026-12-27T00:00:00Z');
  const dur = run(cal(ev(['UID:d3', 'DTSTART;VALUE=DATE:20261224', 'DURATION:P2D'])));
  assert.equal(iso(dur[0].end), '2026-12-26T00:00:00Z');
  const local = run(cal(ev(['UID:d4', 'DTSTART;VALUE=DATE:20261224'])), { timezone: 'America/New_York' });
  assert.equal(iso(local[0].start), '2026-12-24T05:00:00Z'); // local midnight
  const timedDur = run(cal(ev(['UID:d5', 'DTSTART:20261224T100000Z', 'DURATION:PT1H30M'])));
  assert.equal(run(cal(ev(['UID:d5', 'DTSTART:20261224T100000Z', 'DURATION:PT1H30M'])))[0].end - timedDur[0].start, 5400_000);
});

test('DAILY with INTERVAL and COUNT', () => {
  assert.deepEqual(starts(cal(ev(['UID:r', 'DTSTART:20261220T090000Z', 'RRULE:FREQ=DAILY;INTERVAL=2;COUNT=3']))), ['2026-12-20T09:00:00Z', '2026-12-22T09:00:00Z', '2026-12-24T09:00:00Z']);
});

test('DAILY with UNTIL (date-time and date forms)', () => {
  assert.equal(run(cal(ev(['UID:r', 'DTSTART:20261220T090000Z', 'RRULE:FREQ=DAILY;UNTIL=20261223T090000Z']))).length, 4);
  assert.equal(run(cal(ev(['UID:r', 'DTSTART:20261220T090000Z', 'RRULE:FREQ=DAILY;UNTIL=20261223']))).length, 4);
});

test('WEEKLY BYDAY with INTERVAL', () => {
  // 2026-12-21 is a Monday. Every other week on Mon+Wed, 5 occurrences.
  assert.deepEqual(starts(cal(ev(['UID:w', 'DTSTART:20261221T090000Z', 'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=5']))),
    ['2026-12-21T09:00:00Z', '2026-12-23T09:00:00Z', '2027-01-04T09:00:00Z', '2027-01-06T09:00:00Z', '2027-01-18T09:00:00Z']);
});

test('WEEKLY without BYDAY uses the weekday of DTSTART; first instance is DTSTART even if it does not match BYDAY', () => {
  assert.deepEqual(starts(cal(ev(['UID:w', 'DTSTART:20261221T090000Z', 'RRULE:FREQ=WEEKLY;COUNT=3']))), ['2026-12-21T09:00:00Z', '2026-12-28T09:00:00Z', '2027-01-04T09:00:00Z']);
  // DTSTART is Sunday 2026-12-20 but rule says Tuesdays
  const s = starts(cal(ev(['UID:w2', 'DTSTART:20261220T090000Z', 'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=2'])));
  assert.deepEqual(s, ['2026-12-20T09:00:00Z', '2026-12-22T09:00:00Z']);
});

test('recurrence keeps local wall-clock time across DST', () => {
  const s = starts(cal(ev(['UID:dst', 'DTSTART;TZID=America/New_York:20270308T090000', 'RRULE:FREQ=WEEKLY;COUNT=2'])));
  assert.deepEqual(s, ['2027-03-08T14:00:00Z', '2027-03-15T13:00:00Z']);
});

test('MONTHLY: BYMONTHDAY, negative BYMONTHDAY, ordinal BYDAY, BYSETPOS, and skipped short months', () => {
  assert.deepEqual(starts(cal(ev(['UID:m1', 'DTSTART:20261231T090000Z', 'RRULE:FREQ=MONTHLY;COUNT=4']))), ['2026-12-31T09:00:00Z', '2027-01-31T09:00:00Z', '2027-03-31T09:00:00Z', '2027-05-31T09:00:00Z']);
  assert.deepEqual(starts(cal(ev(['UID:m2', 'DTSTART:20261215T090000Z', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3']))), ['2026-12-15T09:00:00Z', '2026-12-31T09:00:00Z', '2027-01-31T09:00:00Z']);
  // first Monday of the month: 2027-01-04, 2027-02-01, 2027-03-01
  assert.deepEqual(starts(cal(ev(['UID:m3', 'DTSTART:20270104T090000Z', 'RRULE:FREQ=MONTHLY;BYDAY=1MO;COUNT=3']))), ['2027-01-04T09:00:00Z', '2027-02-01T09:00:00Z', '2027-03-01T09:00:00Z']);
  // last Friday: 2026-12-25, 2027-01-29
  assert.deepEqual(starts(cal(ev(['UID:m4', 'DTSTART:20261225T090000Z', 'RRULE:FREQ=MONTHLY;BYDAY=-1FR;COUNT=2']))), ['2026-12-25T09:00:00Z', '2027-01-29T09:00:00Z']);
  // last weekday of the month via BYSETPOS: 2026-12-31 (Thu), 2027-01-29 (Fri)
  assert.deepEqual(starts(cal(ev(['UID:m5', 'DTSTART:20261231T090000Z', 'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=2']))), ['2026-12-31T09:00:00Z', '2027-01-29T09:00:00Z']);
  // interval 3 months
  assert.deepEqual(starts(cal(ev(['UID:m6', 'DTSTART:20261201T090000Z', 'RRULE:FREQ=MONTHLY;INTERVAL=3;COUNT=3']))), ['2026-12-01T09:00:00Z', '2027-03-01T09:00:00Z', '2027-06-01T09:00:00Z']);
});

test('YEARLY with INTERVAL, BYMONTH and leap day', () => {
  assert.deepEqual(starts(cal(ev(['UID:y1', 'DTSTART:20261220T090000Z', 'RRULE:FREQ=YEARLY;COUNT=2']))), ['2026-12-20T09:00:00Z', '2027-12-20T09:00:00Z']);
  assert.deepEqual(starts(cal(ev(['UID:y2', 'DTSTART:20261220T090000Z', 'RRULE:FREQ=YEARLY;INTERVAL=1;BYMONTH=12,3;BYMONTHDAY=20;COUNT=3']))), ['2026-12-20T09:00:00Z', '2027-03-20T09:00:00Z', '2027-12-20T09:00:00Z']);
  assert.deepEqual(starts(cal(ev(['UID:y3', 'DTSTART:20240229T090000Z', 'RRULE:FREQ=YEARLY;COUNT=2'])), { fromMs: Date.UTC(2024, 0, 1), toMs: Date.UTC(2040, 0, 1) }), ['2024-02-29T09:00:00Z', '2028-02-29T09:00:00Z']);
});

test('all-day recurrence', () => {
  const r = run(cal(ev(['UID:ad', 'DTSTART;VALUE=DATE:20261224', 'RRULE:FREQ=YEARLY;COUNT=2'])));
  assert.deepEqual(r.map(e => iso(e.start)), ['2026-12-24T00:00:00Z', '2027-12-24T00:00:00Z']);
  assert.ok(r.every(e => e.allDay));
});

test('EXDATE removes instances without extending COUNT', () => {
  const text = cal(ev(['UID:ex', 'DTSTART:20261220T090000Z', 'RRULE:FREQ=DAILY;COUNT=4', 'EXDATE:20261221T090000Z', 'EXDATE:20261222T090000Z,20261299T000000Z']));
  assert.deepEqual(starts(text), ['2026-12-20T09:00:00Z', '2026-12-23T09:00:00Z']);
});

test('EXDATE with TZID and all-day EXDATE', () => {
  const t = cal(ev(['UID:ex2', 'DTSTART;TZID=America/New_York:20261220T090000', 'RRULE:FREQ=DAILY;COUNT=3', 'EXDATE;TZID=America/New_York:20261221T090000']));
  assert.deepEqual(starts(t), ['2026-12-20T14:00:00Z', '2026-12-22T14:00:00Z']);
  const a = cal(ev(['UID:ex3', 'DTSTART;VALUE=DATE:20261220', 'RRULE:FREQ=DAILY;COUNT=3', 'EXDATE;VALUE=DATE:20261221']));
  assert.deepEqual(starts(a), ['2026-12-20T00:00:00Z', '2026-12-22T00:00:00Z']);
});

test('RECURRENCE-ID override replaces one instance; cancelled events disappear', () => {
  const text = cal([
    ev(['UID:o', 'SUMMARY:Standup', 'DTSTART:20261220T090000Z', 'DTEND:20261220T091500Z', 'RRULE:FREQ=DAILY;COUNT=3']),
    ev(['UID:o', 'SUMMARY:Standup (moved)', 'RECURRENCE-ID:20261221T090000Z', 'DTSTART:20261221T140000Z', 'DTEND:20261221T141500Z']),
    ev(['UID:c', 'SUMMARY:Gone', 'STATUS:CANCELLED', 'DTSTART:20261220T090000Z']),
  ].join('\r\n'));
  const r = run(text);
  assert.deepEqual(r.map(e => [iso(e.start), e.title]), [['2026-12-20T09:00:00Z', 'Standup'], ['2026-12-21T14:00:00Z', 'Standup (moved)'], ['2026-12-22T09:00:00Z', 'Standup']]);
  assert.equal(new Set(r.map(e => e.id)).size, 3);
});

test('window filtering includes ongoing events and respects limits on infinite rules', () => {
  const text = cal(ev(['UID:inf', 'DTSTART:20200101T090000Z', 'DTEND:20200101T100000Z', 'RRULE:FREQ=DAILY']));
  const r = parseIcs(text, { timezone: 'UTC', fromMs: Date.UTC(2026, 11, 20, 9, 30), toMs: Date.UTC(2026, 11, 22, 12) });
  assert.deepEqual(r.map(e => iso(e.start)), ['2026-12-20T09:00:00Z', '2026-12-21T09:00:00Z', '2026-12-22T09:00:00Z']);
  // no window at all must still terminate
  assert.ok(parseIcs(text).length <= 3000);
});

test('VALARM blocks, bad lines and unsupported FREQ do not break parsing', () => {
  const text = cal(ev(['UID:al', 'SUMMARY:Alarmed', 'DTSTART:20261220T090000Z', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'SUMMARY:ignored', 'END:VALARM', 'garbage line', 'RRULE:FREQ=HOURLY;COUNT=5']));
  const r = run(text);
  assert.equal(r.length, 1);
  assert.equal(r[0].title, 'Alarmed');
});

test('control characters and bidi overrides are stripped from text', () => {
  const [e] = run(cal(ev(['UID:x', 'SUMMARY:Hi\u202e evil\u0007', 'DTSTART:20261220T090000Z'])));
  assert.equal(e.title, 'Hi evil');
});

// ---------- createCalendar ----------
const URL1 = 'https://calendar.google.com/calendar/ical/SECRETTOKEN123/basic.ics';
const respond = (body, init = {}) => new Response(body, { status: 200, ...init });
const NOW = Date.UTC(2026, 11, 19, 12);
const sample = cal([
  ev(['UID:e1', 'SUMMARY:Dentist', 'DTSTART:20261221T150000Z', 'DTEND:20261221T160000Z']),
  ev(['UID:e2', 'SUMMARY:Far away', 'DTSTART:20270601T150000Z']),
  ev(['UID:e3', 'SUMMARY:Daily', 'DTSTART:20261219T170000Z', 'RRULE:FREQ=DAILY']),
].join('\r\n'));

test('createCalendar: only https URLs are ever fetched; http is rejected without fetching', async () => {
  const calls = [];
  const c = createCalendar({ config: { calendarIcsUrls: ['http://insecure.example/x.ics', 'ftp://x/y', 'not a url'], timezone: 'UTC' }, fetchImpl: async u => { calls.push(u); return respond(sample); }, now: () => NOW });
  assert.equal(c.configured, false);
  await assert.rejects(c.upcoming(), /not configured/);
  assert.equal(calls.length, 0);
  assert.match(c.status().error, /https/);
});

test('createCalendar: upcoming merges, sorts, limits, and expands recurrences in the window', async () => {
  const c = createCalendar({ config: { calendarIcsUrls: [URL1], timezone: 'UTC' }, fetchImpl: async () => respond(sample), now: () => NOW });
  const r = await c.upcoming({ limit: 3 });
  assert.deepEqual(r.map(e => e.title), ['Daily', 'Daily', 'Dentist']);
  assert.ok(r.every(e => ['id', 'title', 'start', 'end', 'allDay', 'location', 'description', 'url'].every(k => k in e)));
  const wide = await c.upcoming({ fromMs: NOW, toMs: Date.UTC(2027, 11, 1), limit: 200 });
  assert.ok(wide.some(e => e.title === 'Far away'));
  assert.equal(c.status().connected, true);
});

test('createCalendar: results are cached; stale cache is served when the refetch fails', async () => {
  let n = 0, fail = false, clock = NOW;
  const c = createCalendar({ config: { calendarIcsUrls: [URL1] }, fetchImpl: async () => { n++; if (fail) throw new Error(`boom ${URL1}`); return respond(sample); }, now: () => clock });
  await c.upcoming(); await c.upcoming();
  assert.equal(n, 1);
  clock += 10 * 60_000; fail = true;
  const r = await c.upcoming({ fromMs: clock, toMs: clock + 3 * 86_400_000 });
  assert.equal(n, 2);
  assert.ok(r.length > 0);
  assert.match(c.status().error, /failed/);
});

test('createCalendar: the URL never appears in errors, status, or tool results', async () => {
  const c = createCalendar({ config: { calendarIcsUrls: [URL1] }, fetchImpl: async u => { throw new Error(`connect ECONNREFUSED ${u}`); }, now: () => NOW });
  let msg = '';
  await c.upcoming().catch(e => { msg = e.message; });
  assert.ok(msg && !msg.includes('SECRETTOKEN123') && !msg.includes('google'));
  assert.ok(!JSON.stringify(c.status()).includes('SECRETTOKEN123'));
  const c2 = createCalendar({ config: { calendarIcsUrls: [URL1] }, fetchImpl: async () => respond('nope', { status: 404 }), now: () => NOW });
  const e2 = await c2.upcoming().catch(e => e);
  assert.match(e2.message, /HTTP 404/);
  assert.ok(!JSON.stringify([e2.message, c2.status()]).includes('SECRETTOKEN123'));
});

test('createCalendar: oversized feeds (declared and streamed) are rejected', async () => {
  const big = 'x'.repeat(5 * 1024 * 1024 + 10);
  const c1 = createCalendar({ config: { calendarIcsUrls: [URL1] }, fetchImpl: async () => respond(big), now: () => NOW });
  await assert.rejects(c1.upcoming(), /too large/);
  const c2 = createCalendar({ config: { calendarIcsUrls: [URL1] }, fetchImpl: async () => respond('BEGIN:VCALENDAR', { headers: { 'content-length': String(99 * 1024 * 1024) } }), now: () => NOW });
  await assert.rejects(c2.upcoming(), /too large/);
});

test('createCalendar: non-calendar bodies are rejected; redirects must stay on https', async () => {
  const c1 = createCalendar({ config: { calendarIcsUrls: [URL1] }, fetchImpl: async () => respond('<html>login</html>'), now: () => NOW });
  await assert.rejects(c1.upcoming(), /not an iCalendar/);
  const urls = [];
  const c2 = createCalendar({ config: { calendarIcsUrls: [URL1] }, fetchImpl: async u => { urls.push(String(u)); return new Response(null, { status: 302, headers: { location: 'http://evil.example/steal' } }); }, now: () => NOW });
  await assert.rejects(c2.upcoming(), /redirect refused/);
  assert.equal(urls.length, 1);
  let hop = 0;
  const c3 = createCalendar({ config: { calendarIcsUrls: [URL1] }, lookup: async () => [{ address: '93.184.216.34', family: 4 }], fetchImpl: async () => (hop++ === 0 ? new Response(null, { status: 301, headers: { location: 'https://cdn.example/feed.ics' } }) : respond(sample)), now: () => NOW });
  assert.ok((await c3.upcoming()).length > 0);
});

test('createCalendar: one failing feed does not hide the others', async () => {
  const second = 'https://calendar.google.com/calendar/ical/OTHER/basic.ics';
  const c = createCalendar({ config: { calendarIcsUrls: [URL1, second] }, fetchImpl: async u => (String(u).includes('OTHER') ? respond('x', { status: 500 }) : respond(sample)), now: () => NOW });
  assert.ok((await c.upcoming()).length > 0);
  assert.match(c.status().error, /1 calendar feed/);
});

test('agenda_upcoming tool: validates args, tags untrusted, formats local time', async () => {
  const c = createCalendar({ config: { calendarIcsUrls: [URL1], timezone: 'America/New_York' }, fetchImpl: async () => respond(sample), now: () => NOW });
  const t = c.connector();
  assert.deepEqual(t.definitions().map(d => d.function.name), ['agenda_upcoming']);
  const r = await t.execute('agenda_upcoming', { days: 3, limit: 2 });
  assert.equal(r.untrusted, true);
  assert.equal(r.events.length, 2);
  assert.match(r.events[0].when, /^\w{3} 2026-12-19 12:00$/); // 17:00Z daily event in New York
  await assert.rejects(t.execute('agenda_upcoming', { days: 0 }), /Invalid/);
  await assert.rejects(t.execute('agenda_upcoming', { url: 'https://x' }), /Unknown/);
  await assert.rejects(t.execute('nope', {}), /Unknown/);
  assert.equal(t.status().name, 'calendar');
});

// ---------- hardening: budgets, clamping, old recurrences, SSRF ----------
test('1000 recurring events with TZID and COUNT=3000 expand within ~1 s and respect the 5000 total cap', () => {
  const body = Array.from({ length: 1000 }, (_, i) => ev([`UID:r${i}`, 'SUMMARY:x', 'DTSTART;TZID=America/New_York:20260101T090000', 'RRULE:FREQ=DAILY;COUNT=3000'])).join('\r\n');
  const t0 = performance.now();
  const out = parseIcs(cal(body), { timezone: 'UTC', fromMs: Date.UTC(2026, 5, 1), toMs: Date.UTC(2026, 5, 15) });
  const ms = performance.now() - t0;
  assert.ok(ms < 2000, `took ${ms}ms`);
  assert.ok(out.length <= 5000 && out.length > 0);
});

test('infinite window on one event is capped at 2000 instances; RDATE/EXDATE lists are capped', () => {
  const out = parseIcs(cal(ev(['UID:i', 'DTSTART:20200101T000000Z', 'RRULE:FREQ=DAILY'])), { timezone: 'UTC' });
  assert.ok(out.length <= 2000 && out.length > 1000);
  const many = Array.from({ length: 3000 }, (_, i) => `2026${String(1 + (i % 12)).padStart(2, '0')}15T000000Z`).join(',');
  const r = parseIcs(cal(ev(['UID:rd', 'DTSTART:20260101T000000Z', `RDATE:${many}`])), { timezone: 'UTC', fromMs: FROM, toMs: TO });
  assert.ok(r.length <= 201);
});

test('absurd DURATION is clamped instead of throwing, and agenda_upcoming survives it', async () => {
  const text = cal(ev(['UID:big', 'SUMMARY:Forever', 'DTSTART:20261219T130000Z', 'DURATION:P99999999999999999999999W']));
  const [e] = parseIcs(text, { timezone: 'UTC', fromMs: Date.UTC(2026, 11, 19), toMs: Date.UTC(2026, 11, 30) });
  assert.ok(Number.isFinite(e.end) && e.end - e.start <= 366 * 86_400_000);
  const c = createCalendar({ config: { calendarIcsUrls: [URL1] }, fetchImpl: async () => respond(text), now: () => NOW });
  const r = await c.connector().execute('agenda_upcoming', {});
  assert.equal(r.events.length, 1);
  assert.ok(Date.parse(r.events[0].endsAt) > Date.parse(r.events[0].startsAt));
  const [a] = parseIcs(cal(ev(['UID:ad', 'DTSTART;VALUE=DATE:20261219', 'DURATION:P99999999999999999999999D'])), { timezone: 'UTC', fromMs: Date.UTC(2026, 11, 19), toMs: Date.UTC(2026, 11, 30) });
  assert.ok(Number.isFinite(a.end));
});

test('daily/weekly/monthly/yearly recurrences that began years ago still appear in the window', () => {
  const win = { timezone: 'UTC', fromMs: Date.UTC(2026, 11, 19), toMs: Date.UTC(2026, 11, 26) };
  const daily = parseIcs(cal(ev(['UID:d', 'DTSTART:20150101T090000Z', 'RRULE:FREQ=DAILY'])), win);
  assert.equal(daily.length, 7);
  assert.equal(iso(daily[0].start), '2026-12-19T09:00:00Z');
  const every3 = parseIcs(cal(ev(['UID:d3', 'DTSTART:20150101T090000Z', 'RRULE:FREQ=DAILY;INTERVAL=3'])), win);
  const base = Date.UTC(2015, 0, 1, 9);
  assert.ok(every3.length >= 2 && every3.every(e => ((e.start - base) / 86_400_000) % 3 === 0));
  const weekly = parseIcs(cal(ev(['UID:w', 'DTSTART:20120102T090000Z', 'RRULE:FREQ=WEEKLY;BYDAY=MO,TH'])), win);
  assert.deepEqual(weekly.map(e => iso(e.start)), ['2026-12-21T09:00:00Z', '2026-12-24T09:00:00Z']);
  const monthly = parseIcs(cal(ev(['UID:m', 'DTSTART:20100122T090000Z', 'RRULE:FREQ=MONTHLY'])), { ...win, toMs: Date.UTC(2027, 0, 30), fromMs: Date.UTC(2026, 11, 19) });
  assert.deepEqual(monthly.map(e => iso(e.start)), ['2026-12-22T09:00:00Z', '2027-01-22T09:00:00Z']);
  const yearly = parseIcs(cal(ev(['UID:y', 'DTSTART:19990601T090000Z', 'RRULE:FREQ=YEARLY'])), { timezone: 'UTC', fromMs: Date.UTC(2026, 4, 30), toMs: Date.UTC(2026, 5, 3) });
  assert.deepEqual(yearly.map(e => iso(e.start)), ['2026-06-01T09:00:00Z']);
});

test('COUNT and UNTIL still end old recurrences correctly', () => {
  const win = { timezone: 'UTC', fromMs: Date.UTC(2026, 11, 1), toMs: Date.UTC(2026, 11, 31) };
  assert.equal(parseIcs(cal(ev(['UID:c', 'DTSTART:20260101T090000Z', 'RRULE:FREQ=DAILY;COUNT=100'])), win).length, 0);
  assert.equal(parseIcs(cal(ev(['UID:u', 'DTSTART:20150101T090000Z', 'RRULE:FREQ=DAILY;UNTIL=20201231T000000Z'])), win).length, 0);
  assert.equal(parseIcs(cal(ev(['UID:c2', 'DTSTART:20261201T090000Z', 'RRULE:FREQ=DAILY;COUNT=3'])), win).length, 3);
});

test('isPrivateAddress classifies v4, v6, mapped and tunnelled forms', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:10.0.0.5', '::ffff:7f00:1', '0:0:0:0:0:ffff:10.0.0.5', '64:ff9b::a00:1', '::7f00:1', '2002:a00:1::1', 'not-an-ip']) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('ICS fetch refuses private hosts, resolved-private hosts and private redirects; allow list overrides', async () => {
  const pub = async () => [{ address: '93.184.216.34', family: 4 }];
  const mk = (url, o = {}) => { const calls = []; const c = createCalendar({ config: { calendarIcsUrls: [url], ...o.config }, lookup: o.lookup ?? pub, fetchImpl: o.fetchImpl ?? (async u => { calls.push(String(u)); return respond(sample); }), now: () => NOW }); return { c, calls }; };
  for (const url of ['https://127.0.0.1/x.ics', 'https://[::1]/x.ics', 'https://169.254.169.254/latest', 'https://localhost/x.ics', 'https://10.0.0.5/x.ics', 'https://router.internal/x.ics']) {
    const { c, calls } = mk(url);
    await assert.rejects(c.upcoming(), /private address/, url);
    assert.equal(calls.length, 0);
  }
  const rebinding = mk('https://feed.example/x.ics', { lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.7', family: 4 }] });
  await assert.rejects(rebinding.c.upcoming(), /private address/);
  assert.equal(rebinding.calls.length, 0);
  // redirect from a public host to a private one is re-checked
  const seen = [];
  const redir = mk('https://feed.example/x.ics', { lookup: async h => (h === 'inner.example' ? [{ address: '192.168.0.9', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]), fetchImpl: async u => { seen.push(String(u)); return new Response(null, { status: 302, headers: { location: 'https://inner.example/secret' } }); } });
  await assert.rejects(redir.c.upcoming(), /private address/);
  assert.deepEqual(seen, ['https://feed.example/x.ics']);
  // google is always allowed (no DNS needed); explicit allow list works for hosts and URL prefixes
  const g = mk(URL1, { lookup: async () => { throw new Error('should not resolve'); } });
  assert.ok((await g.c.upcoming()).length > 0);
  const lan = mk('https://nas.lan.example:8443/cal.ics', { lookup: async () => [{ address: '192.168.1.5', family: 4 }], config: { calendarIcsAllow: ['nas.lan.example'] } });
  assert.ok((await lan.c.upcoming()).length > 0);
  const lan2 = mk('https://192.168.1.5/cal.ics', { config: { calendarIcsAllow: ['https://192.168.1.5/cal.ics'] } });
  assert.ok((await lan2.c.upcoming()).length > 0);
  const status = JSON.stringify(rebinding.c.status());
  assert.ok(!status.includes('feed.example'));
});

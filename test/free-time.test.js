import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFreeTime, answerFreeTime } from '../src/quick-answers.js';

test('free time comes from the calendar, between other events', async () => {
  assert.deepEqual(parseFreeTime('find me a time to call mom tomorrow'), { day: 'tomorrow', what: 'call mom' });
  assert.equal(parseFreeTime('find me a better opening line'), null);
  const calendar = { configured: true, upcoming: async () => [{ start: Date.parse('2026-12-25T12:00:00Z'), end: Date.parse('2026-12-25T13:00:00Z'), title: 'Lunch' }] };
  const reply = await answerFreeTime({ day: 'tomorrow', what: 'call mom' }, { calendar, now: Date.parse('2026-12-24T10:00:00Z'), timezone: 'UTC' });
  assert.match(reply, /tomorrow: 9:00.AM to 12:00.PM, 1:00.PM to 9:00.PM\./);
  assert.match(reply, /When should I remind you to call mom\?$/);
  assert.match(await answerFreeTime({ day: 'today', what: '' }, { calendar: null }), /not connected/);
});

test('a named weekday is the day answered', async () => {
  const { parseCalendarQuestion, answerCalendar } = await import('../src/quick-answers.js');
  const now = Date.parse('2026-12-24T10:00:00Z'); // a Thursday
  assert.equal(parseCalendarQuestion('am i free friday'), 'friday');
  assert.deepEqual(parseFreeTime('find me a time to call mom on Monday'), { day: 'monday', what: 'call mom' });
  const calendar = { configured: true, upcoming: async () => [{ start: Date.parse('2026-12-25T12:00:00Z'), end: Date.parse('2026-12-25T13:00:00Z'), title: 'Lunch' }] };
  assert.match(await answerCalendar('friday', { calendar, now, timezone: 'UTC' }), /^On your calendar on Friday: 12:00.PM: Lunch\.$/);
  assert.match(await answerFreeTime({ day: 'monday', what: '' }, { calendar, now, timezone: 'UTC' }), /^You are free Monday: /);
});

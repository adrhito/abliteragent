import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReminder, parseReminderChange } from '../src/reminder-intent.js';

const options = { timezone: 'UTC', now: Date.parse('2026-12-24T10:00:00Z') };

test('a follow-up moves the reminder just set and keeps its day', () => {
  const first = parseReminder('remind me to call mom tomorrow at 6pm', options);
  assert.equal(parseReminderChange('make it 7', first.reply, options).args.local_datetime, '2026-12-25T19:00');
  assert.equal(parseReminderChange('actually 8:30am', first.reply, options).args.local_datetime, '2026-12-25T08:30');
  assert.equal(parseReminderChange('no, in 20 minutes', first.reply, options).args.in_minutes, 20);
  const moved = parseReminderChange('move it to 5pm instead', first.reply, options);
  assert.equal(parseReminderChange('make it 4', moved.reply, options).args.local_datetime, '2026-12-25T16:00');
});

test('ordinary replies do not move a reminder', () => {
  const first = parseReminder('remind me to call mom at 6pm', options);
  for (const said of ['thanks', '7', 'no thanks', 'actually never mind', 'make it quick', 'what time is it']) assert.equal(parseReminderChange(said, first.reply, options), null, said);
  assert.equal(parseReminderChange('make it 7', 'Here is your draft.', options), null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDraftReply, toRecipient } from '../src/mail-send-intent.js';
import { parseCalendarQuestion } from '../src/quick-answers.js';
import { parseLookup } from '../src/lookup.js';
import { parseReminder } from '../src/reminder-intent.js';
import { allergyWarning } from '../src/allergy.js';

test('ordinary messages are not captured by the in-code handlers', () => {
  for (const t of ['no more meetings today', 'it should be fine, what else is up', 'what should be in it?']) assert.equal(parseDraftReply(t), null, t);
  for (const t of ['what is a good agenda for team meetings', 'check my email about the events']) assert.equal(parseCalendarQuestion(t), null, t);
  for (const t of ['find me a time to call mom', 'google maps is broken again', 'i sent the link https://x.com/a to mom, is that ok', 'find me a better opening line']) assert.equal(parseLookup(t), null, t);
  assert.equal(parseLookup('find me tacos near Austin').kind, 'search');
  assert.equal(parseLookup('summarize https://example.com/a').kind, 'page');
  assert.equal(toRecipient('see her tomorrow'), 'see you tomorrow');
  assert.equal(allergyWarning('what is a butter knife', ['I have a dairy allergy']), '');
});

test('"do not forget" still sets the reminder, "don\'t remind me" does not', () => {
  const options = { timezone: 'UTC', now: Date.parse('2026-12-24T10:00:00Z') };
  assert.ok(parseReminder("Don't forget, remind me at 6pm to call mom", options)?.args);
  assert.equal(parseReminder("you don't need to remind me at 6pm to call mom", options), null);
});

test('a day with "morning" is a time', () => {
  const options = { timezone: 'UTC', now: Date.parse('2026-12-24T10:00:00Z') };
  assert.equal(parseReminder('remind me to call dr. patel on monday morning', options).args.local_datetime, '2026-12-28T09:00');
  assert.equal(parseReminder('remind me tomorrow evening at 7 to stretch', options).args.local_datetime, '2026-12-25T19:00');
});

test('reminders can be cancelled by position', async () => {
  const { parseReminderQuery, answerReminderQuery } = await import('../src/reminder-intent.js');
  const cancelled = [];
  const tools = { execute: async (name, args) => (name === 'reminder_list' ? { reminders: [{ id: 'a', text: 'stretch', dueAt: 1 }, { id: 'b', text: 'call mom', dueAt: 2 }] } : cancelled.push(args.id)) };
  assert.equal(await answerReminderQuery(parseReminderQuery('cancel the second reminder'), { tools }), 'Cancelled: call mom.');
  assert.deepEqual(cancelled, ['b']);
});

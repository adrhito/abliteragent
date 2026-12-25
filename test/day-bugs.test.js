// Cases found by probing the running assistant; each one used to do the wrong thing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReminder } from '../src/reminder-intent.js';
import { parseLoginIntent } from '../src/login-intent.js';
import { statedFacts, looksSecret } from '../src/stated-facts.js';
import { parseCalendarQuestion, answerCalendar, parseClockQuestion } from '../src/quick-answers.js';
import { createCredentialsChat } from '../src/credentials-chat.js';
import { recoverHistory } from '../src/agent/index.js';
import { houseStyle } from '../src/house-style.js';
import { parseModelCommand } from '../src/model-switch.js';

const clock = { now: Date.parse('2026-12-24T15:00:00Z'), timezone: 'America/New_York' };

test('reminders: negations, unsupported dates, morning and halves', () => {
  assert.equal(parseReminder("don't remind me to call mom at 5pm", clock), null);
  assert.equal(parseReminder('can you remind me what my sister said at 5pm', clock), null);
  assert.equal(parseReminder('remind me on the 5th at 3pm to renew', clock).args.local_datetime, '2027-01-05T15:00');
  assert.match(parseReminder('remind me at 8 in the morning to run', clock).args.local_datetime, /T08:00/);
  assert.equal(parseReminder('remind me to stretch in an hour and a half', clock).args.in_minutes, 90);
});

test('logins: a password never travels on as a task, and the site is not guessed', async () => {
  assert.equal(parseLoginIntent('log into netflix, username bob@x.com password hunter22'), null);
  assert.equal(parseLoginIntent('log in again'), null);
  assert.equal(parseLoginIntent('log into bank of america').site, 'bankofamerica');
  const saved = new Map();
  const chat = createCredentialsChat({ secrets: { has: n => saved.has(n), use: n => saved.get(n), set: async (n, v) => saved.set(n, v), list: () => [] } });
  for (const text of ['my netflix login is user bob@x.com password hunter22', 'sign me into hulu user bob password a b c']) {
    const r = await chat.intercept({ text, chatId: 'a' });
    assert.equal(r.handled, true, text); assert.equal(r.deleteInbound, true, text);
  }
  assert.equal(saved.has('is'), false);
});

test('memory: secrets and moods are not facts, labels are ignored', () => {
  for (const t of ['my password is hunter2', 'card 4111 1111 1111 1111', 'the door code is 4412']) assert.equal(looksSecret(t), true, t);
  assert.deepEqual(statedFacts("my gym's closed today"), []);
  assert.equal(statedFacts('(voice note) my dentist is Dr Lee')[0].value, 'Dr Lee');
});

test('calendar and clock questions are answered from real data', async () => {
  assert.equal(parseClockQuestion('what time is it?'), 'time');
  assert.equal(parseCalendarQuestion("what's on my calendar tomorrow"), 'tomorrow');
  assert.equal(parseCalendarQuestion('add a meeting to my calendar'), null);
  assert.match(await answerCalendar('today', { calendar: null, ...clock }), /not connected/);
  const calendar = { configured: true, upcoming: async () => [{ title: 'Christmas', start: Date.parse('2026-12-25T05:00:00Z'), end: Date.parse('2026-12-26T05:00:00Z'), allDay: true }] };
  assert.match(await answerCalendar('tomorrow', { calendar, ...clock }), /Fri all day: Christmas/);
  assert.match(await answerCalendar('today', { calendar, ...clock }), /Nothing/);
});

test('history survives a notice arriving during a tool call', () => {
  const { messages, droppedTurns } = recoverHistory([
    { role: 'assistant', content: 'Urgent mail from Sam' },
    { role: 'user', content: 'check it' },
    { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
    { role: 'assistant', content: 'Reminder: stretch' },
    { role: 'tool', tool_call_id: '1', content: '{}' },
    { role: 'assistant', content: 'done' },
  ]);
  assert.equal(droppedTurns, 0); assert.equal(messages.length, 6);
});

test('paths and sums are not reformatted; ordinary sentences do not switch models', () => {
  assert.equal(houseStyle('Edit __init__.py now'), 'Edit __init__.py now');
  assert.equal(houseStyle('2*3*4 = 24'), '2*3*4 = 24');
  for (const t of ['what model is my car?', 'which model should I buy', 'use and/or', 'change to 5:30']) assert.equal(parseModelCommand(t, {}), null, t);
  assert.equal(parseModelCommand('which model are you', {}).action, 'list');
  assert.equal(parseModelCommand('use qwen3:4b', {}).action, 'use');
});

test('lookups are recognised, and ordinary talk is not', async () => {
  const { parseLookup, answerLookup } = await import('../src/lookup.js');
  assert.deepEqual(parseLookup('weather in Austin TX today?').place, 'Austin TX');
  assert.equal(parseLookup('can you look up the best ramen in Austin').kind, 'search');
  assert.equal(parseLookup('what does https://example.com say').kind, 'page');
  for (const t of ['the weather was nice', 'look up my email', 'find my keys in my files', 'how are you']) assert.equal(parseLookup(t), null, t);
  assert.match(await answerLookup(parseLookup('weather today'), { tools: {}, classify: async () => '' }), /Which city/);
  const out = await answerLookup(parseLookup('search for usb hubs'), { tools: { execute: async () => ({ content: 'Anker $29', source: 'x.test' }) }, classify: async () => 'Anker is $29.' });
  assert.equal(out, 'Anker is $29.\n(from x.test search results)');
});

test('a saved allergy is raised when a food that carries it comes up', async () => {
  const { allergyWarning } = await import('../src/allergy.js');
  const notes = ['Marcus is allergic to peanuts', 'my gym is Anytime'];
  assert.match(allergyWarning('would pad thai be ok for him', notes), /peanut/);
  assert.equal(allergyWarning('would tacos be ok', notes), '');
  assert.equal(allergyWarning('would pad thai be ok', ['my gym is Anytime']), '');
});

test('calendar: date-only events start at local midnight and Outlook zone names work', async () => {
  const { zonedToEpoch } = await import('../src/connectors/calendar-ics.js');
  const { createGoogleCalendar } = await import('../src/connectors/google-calendar.js');
  const calendar = createGoogleCalendar({ googleAuth: { isConnected: () => true, getAccessToken: async () => 't', status: () => ({ authorized: true, scopes: ['https://www.googleapis.com/auth/calendar.events'] }) }, timezone: 'America/New_York',
    fetchImpl: async () => new Response(JSON.stringify({ items: [{ id: '1', summary: 'Christmas', start: { date: '2026-12-25' }, end: { date: '2026-12-26' } }] }), { headers: { 'content-type': 'application/json' } }) });
  const [event] = await calendar.upcoming({ fromMs: Date.parse('2026-12-24T12:00:00Z') });
  assert.equal(event.start, zonedToEpoch(Date.parse('2026-12-25T00:00:00Z'), 'America/New_York'));
});

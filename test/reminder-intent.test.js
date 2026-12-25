import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReminder } from '../src/reminder-intent.js';

// Monday 21 December 2026, 17:46 in New York.
const opts = { now: Date.parse('2026-12-21T22:46:00Z'), timezone: 'America/New_York' };
const get = t => parseReminder(t, opts)?.args;

test('common ways of asking for a reminder', () => {
  assert.deepEqual(get('remind me to call mom at 6'), { text: 'call mom', local_datetime: '2026-12-21T18:00' });
  assert.deepEqual(get('set a reminder for tomorrow 9am to submit the lab'), { text: 'submit the lab', local_datetime: '2026-12-22T09:00' });
  assert.deepEqual(get('in 20 minutes remind me to check the oven'), { text: 'check the oven', in_minutes: 20 });
  assert.deepEqual(get('remind me in 2 hours to stretch'), { text: 'stretch', in_minutes: 120 });
  assert.deepEqual(get('can you remind me at 7:30pm to start laundry?'), { text: 'start laundry', local_datetime: '2026-12-21T19:30' });
  assert.deepEqual(get('remind me on friday at noon about the dentist'), { text: 'the dentist', local_datetime: '2026-12-25T12:00' });
  assert.deepEqual(get('tomorrow remind me to email Sam at 4'), { text: 'email Sam', local_datetime: '2026-12-22T16:00' });
  assert.deepEqual(get('remind me to leave at 9am'), { text: 'leave', local_datetime: '2026-12-22T09:00' });
});

test('asks when something is missing, ignores other talk', () => {
  assert.match(parseReminder('remind me to call mom', opts).ask, /When should I remind you to call mom/);
  assert.match(parseReminder('remind me every day at 9 to drink water', opts).args.repeat, /daily/);
  assert.match(parseReminder('remind me today at 9am to run', opts).ask, /already passed/);
  for (const t of ['did you remind me about that?', 'what reminders do I have', 'how are you']) assert.equal(parseReminder(t, opts), null, t);
});

test('the agent creates the reminder itself, and takes the time in a second message', async () => {
  const { createAgent } = await import('../src/agent/index.js');
  const history = [], made = [];
  const store = { getMessages: async () => history, appendMessage: async (id, m) => history.push(m), audit: async () => {}, getMemory: async () => '' };
  const tools = { definitions: async () => [{ type: 'function', function: { name: 'reminder_create', parameters: { type: 'object' } } }], execute: async (n, a) => { made.push(a); return { reminder: {} }; } };
  const agent = createAgent({ config: { modelBaseUrl: 'http://127.0.0.1:1/v1', modelName: 'any:1b' }, store, tools, fetchImpl: async () => { throw new Error('the model is not needed'); } });
  assert.match(await agent.run({ conversationId: 'telegram:1', text: 'remind me in 5 minutes to stretch' }), /remind you to stretch/);
  assert.match(await agent.run({ conversationId: 'telegram:1', text: 'remind me to call mom' }), /When should I remind you/);
  assert.match(await agent.run({ conversationId: 'telegram:1', text: '6pm' }), /remind you to call mom .*6:00 PM/);
  assert.deepEqual(made.map(a => [a.text, a.channel]), [['stretch', 'telegram'], ['call mom', 'telegram']]);
});

test('reminders can be listed and cancelled without the model', async () => {
  const { createAgent } = await import('../src/agent/index.js');
  const history = [], cancelled = [];
  let pending = [{ id: 'r1', text: 'call mom', dueAt: Date.parse('2030-01-01T23:00:00Z') }, { id: 'r2', text: 'submit the lab', dueAt: Date.parse('2030-01-02T14:00:00Z') }];
  const store = { getMessages: async () => history, appendMessage: async (id, m) => history.push(m), audit: async () => {}, getMemory: async () => '' };
  const tools = { definitions: async () => ['reminder_create', 'reminder_list', 'reminder_cancel'].map(name => ({ type: 'function', function: { name, parameters: { type: 'object' } } })),
    execute: async (n, a) => { if (n === 'reminder_list') return { reminders: pending }; cancelled.push(a.id); pending = pending.filter(r => r.id !== a.id); return { reminder: {} }; } };
  const agent = createAgent({ config: { modelBaseUrl: 'http://127.0.0.1:1/v1', modelName: 'any:1b', timezone: 'America/New_York' }, store, tools, fetchImpl: async () => { throw new Error('the model is not needed'); } });
  const say = text => agent.run({ conversationId: 'telegram:1', text });
  assert.match(await say('what reminders do I have?'), /call mom, .*6:00 PM; submit the lab/);
  assert.match(await say('cancel the reminder to call mom'), /Cancelled: call mom/);
  assert.match(await say('cancel my reminder'), /Cancelled: submit the lab/);
  assert.match(await say('show my reminders'), /no reminders/i);
  assert.deepEqual(cancelled, ['r1', 'r2']);
});

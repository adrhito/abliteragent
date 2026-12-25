import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHelpQuestion, answerHelp } from '../src/quick-answers.js';

test('a capability question is answered in code, other requests are not', () => {
  for (const q of ['what can you do', 'What can you do?', 'hey, how can you help me']) assert.ok(parseHelpQuestion(q), q);
  for (const q of ['what can you do about my inbox', 'what do you do with my data', 'can you do this']) assert.ok(!parseHelpQuestion(q), q);
});

test('the answer claims mail and calendar only when they are connected', () => {
  const none = answerHelp();
  assert.match(none, /Not connected yet: email \(\/connect gmail\) and your calendar/);
  assert.doesNotMatch(none, /read and send your email/);
  const both = answerHelp({ mail: true, calendar: true });
  assert.match(both, /read and send your email/);
  assert.doesNotMatch(both, /Not connected/);
});

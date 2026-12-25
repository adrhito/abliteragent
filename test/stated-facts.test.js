import test from 'node:test';
import assert from 'node:assert/strict';
import { statedFacts } from '../src/stated-facts.js';

test('facts about the owner are picked out', () => {
  assert.deepEqual(statedFacts('my name is Jordan and my gym is Anytime on Main street'), [{ key: 'owner_name', value: 'Jordan' }, { key: 'my_gym', value: 'Anytime on Main street' }]);
  assert.deepEqual(statedFacts("btw my landlord's Sam Lee."), [{ key: 'my_landlord', value: 'Sam Lee' }]);
});

test('secrets, questions and moods are not saved', () => {
  for (const t of ['my password is hunter2', 'my card number is 4111', 'what is my gym?', 'my boss is so annoying', 'my code is broken', 'the gym is closed', 'log into x user a password b'])
    assert.deepEqual(statedFacts(t), [], t);
});

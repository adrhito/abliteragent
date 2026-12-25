import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLoginIntent } from '../src/login-intent.js';

test('everyday ways of asking to sign in name the right site', () => {
  const cases = { 'sign into facebook messenger': 'facebook', 'log into my amazon prime account': 'amazon', 'log into netflix on your computer': 'netflix', 'login to github real quick': 'github',
    'can you get into my spotify': 'spotify', 'access my linkedin': 'linkedin', 'sign in to youtube tv': 'youtube', 'log into disney+': 'disneyplus', 'log into the netflix website': 'netflix', 'sign me into tiktok pls': 'tiktok', 'log into my chase bank account': 'chase' };
  for (const [said, site] of Object.entries(cases)) assert.equal(parseLoginIntent(said)?.site, site, said);
  assert.deepEqual(parseLoginIntent('check my LinkedIn notifications'), { site: 'LinkedIn', task: 'check my notifications' });
  for (const said of ['check my notifications', 'log in', 'log into my account', 'get into shape', 'access denied again']) assert.equal(parseLoginIntent(said), null, said);
});

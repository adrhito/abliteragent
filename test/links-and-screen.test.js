import test from 'node:test';
import assert from 'node:assert/strict';
import { searchResults } from '../src/connectors/web.js';
import { parseLookup, answerLookup, resolveQuery } from '../src/lookup.js';
import { parseScreenRequest } from '../src/quick-answers.js';

const link = (target, title) => `<a rel="nofollow" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}&amp;rut=abc" class='result-link'>${title}</a>`;

test('search results keep their real addresses and drop ads and odd schemes', () => {
  const html = link('https://www.youtube.com/watch?v=QXtC0jOVZNs', 'Otters &amp; friends') + link('javascript:alert(1)', 'bad')
    + "<a href='https://duckduckgo.com/y.js?ad=1' class='result-link'>Ad</a><a href='/next'>Next</a>";
  assert.deepEqual(searchResults(html), [{ title: 'Otters & friends', url: 'https://www.youtube.com/watch?v=QXtC0jOVZNs' }]);
});

test('asking for clips replies with links, without the model', async () => {
  const request = parseLookup('look up otters and find youtube clips');
  assert.equal(request.query, 'otters youtube clips'); assert.equal(request.links, true);
  const tools = { execute: async () => ({ content: 'x', source: 'lite.duckduckgo.com', results: [{ title: 'Wiki', url: 'https://en.wikipedia.org/wiki/Otter' }, { title: 'Clip', url: 'https://www.youtube.com/watch?v=1' }] }) };
  assert.equal(await answerLookup(request, { tools, classify: () => assert.fail('no model needed') }), 'Clip\nhttps://www.youtube.com/watch?v=1');
});

test('a follow-up about "him" is searched together with what came before', () => {
  const next = parseLookup('find me the clips of him getting tackled');
  assert.equal(next.kind, 'search');
  assert.equal(resolveQuery(next.query, 'sam youtube clips'), 'sam youtube clips the clips of getting tackled');
  assert.equal(resolveQuery('otter videos', 'sam'), 'otter videos');
  for (const t of ['find me a time to call mom', 'send me the video file for the trip', 'send me the file groceries', 'show me my videos of the dog']) assert.equal(parseLookup(t), null, t);
});

test('screen requests are recognised, and talk about screens is not', () => {
  for (const t of ['show me your screen', 'Can you send me a screenshot of your desktop?', "what's on your screen", 'take a screenshot']) assert.equal(parseScreenRequest(t), true, t);
  for (const t of ['show me your favorite movie', 'my screen is cracked', 'how do I take a screenshot', 'show me my screen time']) assert.equal(parseScreenRequest(t), false, t);
});

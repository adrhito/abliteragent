import test from 'node:test';
import assert from 'node:assert/strict';
import { createTools } from '../src/connectors/index.js';

const store = { audit: async () => {} };
test('optional services stay visible as disconnected but do not clutter model tools', async () => {
  let calls = 0;
  const tools = createTools({ config: { shellEnabled: false }, store, fetchImpl: async () => { calls++; throw new Error('No request allowed'); } });
  const names = tools.definitions().map(item => item.function.name);
  assert.equal(names.some(name => /^(slack|notion|github)_/.test(name)), false);
  const statuses = await tools.status();
  for (const name of ['slack', 'notion', 'github']) {
    const status = statuses.find(item => item.name === name);
    assert.equal(status.configured, false); assert.equal(status.connected, false);
  }
  assert.equal(calls, 0);
});

test('configured external tools share execution audit and secret redaction boundaries', async () => {
  const events = [], requests = [];
  const githubToken = 'test-private-github-token';
  const tools = createTools({ config: { githubToken, slackBotToken: 'xoxb-test-private', notionToken: 'test-private-notion', shellEnabled: false }, store: { audit: async event => events.push(event) }, fetchImpl: async (url, options) => {
    requests.push({ url, options });
    return Response.json([{ number: 7, title: 'issue', body: `echo ${githubToken}`, state: 'open', html_url: 'https://github.com/test/project/issues/7' }]);
  } });
  const names = tools.definitions().map(item => item.function.name);
  for (const prefix of ['slack_', 'notion_', 'github_']) assert.ok(names.some(name => name.startsWith(prefix)));
  const result = await tools.execute('github_list_issues', { repo: 'test/project' }, { conversationId: 'console' });
  assert.equal(requests.length, 1); assert.match(requests[0].url, /^https:\/\/api\.github\.com\//);
  assert.equal(JSON.stringify(result).includes(githubToken), false);
  assert.deepEqual(events.map(event => event.type), ['tool_started', 'tool_completed']);
  assert.ok(events.every(event => event.conversationId === 'console'));
});

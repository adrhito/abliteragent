import test from 'node:test';
import assert from 'node:assert/strict';
import { createGitHub } from '../src/connectors/github.js';

const token = 'test-github-secret';
const record = (extra = {}) => ({ number: 12, title: 'Example', body: 'Issue content', state: 'open', user: { login: 'octocat' }, ...extra });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
function fixture(handler = () => json(record())) {
  const requests = [];
  const connector = createGitHub({ config: { githubToken: token }, fetchImpl: async (url, options) => { requests.push({ url, options }); return handler(url, options); } });
  return { connector, requests };
}

test('GitHub is optional and does not infer credentials or verify configuration', async () => {
  let calls = 0;
  const connector = createGitHub({ config: { modelApiKey: token }, fetchImpl: async () => { calls++; } });
  assert.deepEqual(connector.definitions(), []);
  assert.equal(connector.status().configured, false);
  await assert.rejects(connector.execute('github_list_issues', { repo: 'owner/repo' }), /disconnected/);
  assert.equal(calls, 0);
  const { connector: configured } = fixture();
  assert.equal(configured.status().configured, true);
  assert.equal(configured.status().verified, false);
  assert.equal(configured.status().connected, false);
  for (const invalid of [' ', 'bad\ntoken', 123]) assert.equal(createGitHub({ config: { githubToken: invalid } }).status().configured, false);
});

test('GitHub definitions expose bounded schemas and owner assignment for writes', () => {
  const { connector } = fixture();
  const definitions = connector.definitions();
  assert.deepEqual(definitions.map(item => item.function.name), ['github_list_issues', 'github_read_issue', 'github_create_issue']);
  assert.match(definitions[2].function.description, /explicitly assigned by the owner/);
  assert.equal(definitions[0].function.parameters.additionalProperties, false);
  definitions[0].function.name = 'modified';
  assert.equal(connector.definitions()[0].function.name, 'github_list_issues');
});

test('GitHub list uses fixed host, version, one bounded page and untrusted results', async () => {
  const { connector, requests } = fixture(() => json([record(), record({ number: 13, pull_request: {} }), record({ number: 14 })]));
  const result = await connector.execute('github_list_issues', { repo: 'owner/project.name', state: 'all', limit: 2 });
  assert.equal(requests[0].url, 'https://api.github.com/repos/owner/project.name/issues?state=all&per_page=2&page=1');
  assert.equal(requests[0].options.headers['X-GitHub-Api-Version'], '2026-03-10');
  assert.equal(requests[0].options.headers.Authorization, `Bearer ${token}`);
  assert.equal(requests[0].options.redirect, 'error');
  assert.ok(requests[0].options.signal instanceof AbortSignal);
  assert.equal(result.issues.length, 2);
  assert.equal(result.issues[1].isPullRequest, true);
  assert.equal(result.hasMore, true);
  assert.equal(result.untrusted, true);
  assert.equal(connector.status().verified, true);
  const copy = connector.status(); copy.configured = false;
  assert.equal(connector.status().configured, true);
});

test('GitHub read selects fields, bounds text, and redacts reflected credential', async () => {
  const { connector, requests } = fixture(() => json(record({ body: token + 'x'.repeat(17000), html_url: 'https://evil.example/', secret: token })));
  const result = await connector.execute('github_read_issue', { repo: 'owner/repo', issue_number: 12 });
  assert.equal(requests[0].url, 'https://api.github.com/repos/owner/repo/issues/12');
  assert.equal(result.issue.url, 'https://github.com/owner/repo/issues/12');
  assert.equal(result.issue.body.length, 16000);
  assert.equal(result.issue.truncated, true);
  assert.equal(result.untrusted, true);
  assert.ok(!JSON.stringify(result).includes(token));
});

test('GitHub create POST is mocked, sends only explicitly supported fields', async () => {
  const { connector, requests } = fixture(() => json(record(), 201));
  const result = await connector.execute('github_create_issue', { repo: 'owner/repo', title: 'Example', body: 'Requested by owner' });
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(requests[0].options.body), { title: 'Example', body: 'Requested by owner' });
  assert.equal(result.created, true);
  assert.equal(result.untrusted, true);
});

test('GitHub validates every argument before any request', async () => {
  const { connector, requests } = fixture();
  for (const repo of ['https://github.com/owner/repo', 'owner/../repo', 'owner/%2e%2e', 'owner/repo?x=1', 'owner/repo#fragment', 'owner/repo\\evil', 'owner/.', 'owner/..', 'owner/repo.git', '-owner/repo', 'owner/repo/other']) {
    await assert.rejects(connector.execute('github_list_issues', { repo }), /Invalid/);
  }
  for (const args of [null, [], 'bad', { repo: 'owner/repo', extra: true }, {}, { repo: 'owner/repo', limit: 0 }, { repo: 'owner/repo', limit: 51 }, { repo: 'owner/repo', limit: '2' }, { repo: 'owner/repo', state: 'invalid' }]) await assert.rejects(connector.execute('github_list_issues', args));
  for (const issue_number of [0, -1, '1', 1.5, Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(connector.execute('github_read_issue', { repo: 'owner/repo', issue_number }));
  for (const title of ['', ' ', 'x'.repeat(257), 'bad\nheader', 123]) await assert.rejects(connector.execute('github_create_issue', { repo: 'owner/repo', title }));
  await assert.rejects(connector.execute('github_create_issue', { repo: 'owner/repo', title: 'ok', body: 'x'.repeat(16001) }));
  await assert.rejects(connector.execute('unknown', {}), /Unknown/);
  assert.equal(requests.length, 0);
});

test('GitHub remote errors never reflect response text or transport exceptions', async () => {
  const { connector } = fixture(() => json({ message: token }, 401));
  await assert.rejects(connector.execute('github_read_issue', { repo: 'owner/repo', issue_number: 12 }), /HTTP 401/);
  assert.equal(connector.status().configured, true);
  assert.equal(connector.status().verified, false);
  assert.ok(!JSON.stringify(connector.status()).includes(token));
  const network = fixture(() => { throw new Error(`request ${token}`); });
  await assert.rejects(network.connector.execute('github_list_issues', { repo: 'owner/repo' }), error => error.message === 'GitHub request failed');
});

test('GitHub rejects redirects, oversized declared or streamed bodies and malformed data', async () => {
  const responses = [
    () => new Response('', { status: 302, headers: { location: 'https://evil.example/' } }),
    () => new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': '262145' } }),
    () => new Response('x'.repeat(262145), { headers: { 'content-type': 'application/json' } }),
    () => new Response('bad JSON', { headers: { 'content-type': 'application/json' } }),
    () => new Response('{}', { headers: { 'content-type': 'text/html' } }),
    () => json({ bad: 'shape' }),
    () => json([record({ number: -1 })]),
  ];
  for (const response of responses) {
    const { connector, requests } = fixture(response);
    await assert.rejects(connector.execute('github_list_issues', { repo: 'owner/repo' }));
    assert.equal(requests.length, 1);
    assert.equal(connector.status().verified, false);
  }
});

test('GitHub enforces its deadline even if an injected transport ignores abort', { timeout: 20000 }, async () => {
  let signal;
  const { connector } = fixture((_url, options) => { signal = options.signal; return new Promise(() => {}); });
  await assert.rejects(connector.execute('github_list_issues', { repo: 'owner/repo' }), /timed out/);
  assert.equal(signal.aborted, true);
  assert.equal(connector.status().verified, false);
  assert.equal(connector.status().error, 'GitHub request timed out');
});

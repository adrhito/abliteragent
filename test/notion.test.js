import test from 'node:test';
import assert from 'node:assert/strict';
import { createNotion, NOTION_VERSION } from '../src/connectors/notion.js';

const id = '12345678-1234-1234-1234-1234567890ab';
const token = 'ntn_mock_secret';
const json = data => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
const page = () => ({ object: 'page', id, properties: { title: { title: [{ plain_text: 'Notes' }] } } });
function fixture(responses) {
  const calls = [];
  const notion = createNotion({ config: { notionToken: token }, fetchImpl: async (url, options) => {
    calls.push({ url, ...options });
    assert.ok(responses.length, 'unexpected network call');
    return responses.shift();
  } });
  return { notion, calls };
}

test('Notion definitions and status do not make network requests or expose credentials', () => {
  const { notion, calls } = fixture([]);
  assert.deepEqual(notion.definitions().map(d => d.function.name), ['notion_search', 'notion_read_page', 'notion_append_text']);
  for (const { function: fn } of notion.definitions()) assert.equal(fn.parameters.additionalProperties, false);
  assert.equal(notion.status().configured, true);
  assert.equal(notion.status().verified, false);
  assert.equal(notion.status().lastCheckedAt, null);
  assert.equal(calls.length, 0);
  assert.ok(!JSON.stringify(notion.status()).includes(token));
  notion.definitions()[0].function.name = 'changed';
  assert.equal(notion.definitions()[0].function.name, 'notion_search');
});

test('Notion search pins origin, version and page filter; marks content untrusted', async () => {
  const { notion, calls } = fixture([json({ results: [page()], has_more: true })]);
  const result = await notion.execute('notion_search', { query: 'Notes' });
  assert.equal(result.untrusted, true);
  assert.equal(result.truncated, true);
  assert.equal(calls[0].url, 'https://api.notion.com/v1/search');
  assert.equal(calls[0].redirect, 'error');
  assert.equal(calls[0].headers['Notion-Version'], NOTION_VERSION);
  assert.equal(calls[0].headers.Authorization, `Bearer ${token}`);
  assert.deepEqual(JSON.parse(calls[0].body), { query: 'Notes', filter: { property: 'object', value: 'page' }, page_size: 20 });
  assert.equal(notion.status().verified, true);
  assert.equal(notion.status().connected, true);
  assert.ok(notion.status().lastCheckedAt);
});

test('Notion page reads include properties and bounded direct children, never recurse', async () => {
  const blocks = Array.from({ length: 51 }, () => ({ id, type: 'paragraph', has_children: true }));
  const { notion, calls } = fixture([json(page()), json({ results: blocks, has_more: true })]);
  const result = await notion.execute('notion_read_page', { pageId: id });
  assert.deepEqual(result.properties, page().properties);
  assert.equal(result.blocks.length, 50);
  assert.equal(result.truncated, true);
  assert.equal(result.nestedContentOmitted, true);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].url.endsWith(`/blocks/${id}/children?page_size=50`));
});

test('Notion appends literal text only after verifying an existing page', async () => {
  const { notion, calls } = fixture([json(page()), json({ results: [{ id }] })]);
  const text = '🦊'.repeat(2100) + '\n# literal markdown';
  assert.equal((await notion.execute('notion_append_text', { pageId: id, text })).appended, true);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[1].method, 'PATCH');
  const body = JSON.parse(calls[1].body);
  assert.equal(body.children.length, 1);
  assert.equal(body.children[0].type, 'paragraph');
  const rich = body.children[0].paragraph.rich_text;
  assert.equal(rich.map(item => item.text.content).join(''), text);
  assert.ok(rich.every(item => item.text.content.length <= 2000));
});

test('Notion rejects non-pages before appending', async () => {
  const { notion, calls } = fixture([json({ object: 'block', id })]);
  await assert.rejects(notion.execute('notion_append_text', { pageId: id, text: 'hello' }), /invalid page/);
  assert.equal(calls.length, 1);
});

test('Notion rejects malformed arguments without network activity', async () => {
  const { notion, calls } = fixture([]);
  for (const args of [null, [], 'query', {}, { query: '' }, { query: 2 }, { query: 'x', endpoint: 'http://localhost' }, { query: 'x'.repeat(1001) }]) {
    await assert.rejects(notion.execute('notion_search', args));
  }
  for (const pageId of ['../../secret', 'https://example.com', `${id}?x=y`, 'z'.repeat(32)]) {
    await assert.rejects(notion.execute('notion_read_page', { pageId }), /pageId/);
  }
  await assert.rejects(notion.execute('notion_append_text', { pageId: id, text: 'x'.repeat(16001) }));
  await assert.rejects(notion.execute('unknown', {}));
  assert.equal(calls.length, 0);
});

test('Notion requires its own token, without borrowing other credentials', async () => {
  let calls = 0;
  for (const config of [{ modelApiKey: token }, { notionToken: 'bad\r\ntoken' }]) {
    const notion = createNotion({ config, fetchImpl: async () => { calls++; } });
    await assert.rejects(notion.execute('notion_search', { query: 'x' }), /Notion/);
    assert.equal(notion.status().verified, false);
  }
  assert.equal(calls, 0);
});

test('Notion redacts configured secrets even inside returned properties', async () => {
  const { notion } = fixture([json({ results: [{ ...page(), properties: { secret: token } }] })]);
  const result = await notion.execute('notion_search', { query: 'x' });
  assert.equal(result.results[0].properties.secret, '[REDACTED]');
});

test('Notion errors discard upstream bodies and reset verification after failures', async () => {
  const { notion } = fixture([json({ results: [] }), new Response(`hostile error ${token}`, { status: 403 })]);
  await notion.execute('notion_search', { query: 'x' });
  await assert.rejects(notion.execute('notion_search', { query: 'x' }), error => /HTTP 403/.test(error.message) && !error.message.includes(token) && !error.message.includes('hostile'));
  assert.equal(notion.status().configured, true);
  assert.equal(notion.status().verified, false);
  assert.equal(notion.status().connected, false);
});

test('Notion rejects invalid JSON, invalid lists and oversized streamed bodies', async () => {
  for (const response of [new Response('not json'), json({ results: null }), new Response('x'.repeat(262145)), new Response('{}', { headers: { 'content-length': '262145' } })]) {
    const { notion } = fixture([response]);
    await assert.rejects(notion.execute('notion_search', { query: 'x' }), /Notion/);
    assert.equal(notion.status().verified, false);
  }
});

test('Notion suppresses fetch error details', async () => {
  const notion = createNotion({ config: { notionToken: token }, fetchImpl: async () => { throw new Error(`header ${token}`); } });
  await assert.rejects(notion.execute('notion_search', { query: 'x' }), error => !error.message.includes(token) && /connectivity/.test(error.message));
});

test('Notion deadline aborts an unresponsive fetch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  const notion = createNotion({ config: { notionToken: token }, fetchImpl: async (_url, options) => { signal = options.signal; return new Promise(() => {}); } });
  const pending = assert.rejects(notion.execute('notion_search', { query: 'x' }), /timed out/);
  t.mock.timers.tick(15000);
  await pending;
  assert.equal(signal.aborted, true);
});

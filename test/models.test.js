import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVault, createModels, redact } from '../src/models.js';

const dir = () => mkdtemp(join(tmpdir(), 'models-'));
const FAKE = 'FAKE-TEST-KEY-0123456789';
const PASS = 'correct horse battery';
const vaultFor = (dataDir, pass = PASS) => createVault({ dataDir, passphraseProvider: () => pass });
const profile = (over = {}) => ({ name: 'local', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm', role: 'main', ...over });
const remote = (over = {}) => profile({ name: 'cloud', baseUrl: 'https://api.provider.example/v1', role: 'specialist', apiKeyRef: 'env:TEST_MODELS_KEY', dailyTokenLimit: 1000, ...over });
async function setup(profiles, { config = {}, fetchImpl, now, vault } = {}) {
  const dataDir = await dir();
  await writeFile(join(dataDir, 'models.json'), JSON.stringify({ profiles }));
  const sleeps = [];
  const models = createModels({ config: { allowRemoteModel: true, ...config }, dataDir, vault, fetchImpl, now, sleep: async ms => { sleeps.push(ms); } });
  return { dataDir, models, sleeps };
}
const ok = (content = 'hi', usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }) => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage }), { status: 200 });
const msgs = [{ role: 'user', content: 'x' }];

test.beforeEach(() => { process.env.TEST_MODELS_KEY = FAKE; });

test('vault round trip, list names only, delete', async () => {
  const dataDir = await dir();
  const v = vaultFor(dataDir);
  await v.set('a', FAKE);
  await v.set('b', 'FAKE-TWO-98765432');
  assert.equal(await v.get('a'), FAKE);
  assert.deepEqual(await v.list(), ['a', 'b']);
  assert.equal(await v.get('missing'), undefined);
  assert.equal(await v.delete('a'), true);
  assert.equal(await v.delete('a'), false);
  const raw = await readFile(join(dataDir, 'vault.json'), 'utf8');
  assert.ok(!raw.includes(FAKE) && !raw.includes('FAKE-TWO'));
  assert.equal(JSON.parse(raw).version, 1);
  assert.deepEqual(await createVault({ dataDir }).list(), ['b']); // listing needs no passphrase
});

test('vault wrong passphrase, locked, and tamper fail cleanly', async () => {
  const dataDir = await dir();
  await vaultFor(dataDir).set('a', FAKE);
  await assert.rejects(vaultFor(dataDir, 'wrong passphrase!').get('a'), e => e.code === 'BAD_PASSPHRASE' && !e.message.includes(FAKE));
  await assert.rejects(createVault({ dataDir }).get('a'), e => e.code === 'LOCKED');
  await assert.rejects(vaultFor(dataDir, 'short').set('a', 'x'), e => e.code === 'LOCKED');
  const file = join(dataDir, 'vault.json');
  const j = JSON.parse(await readFile(file, 'utf8'));
  const ct = Buffer.from(j.entries.a.ct, 'base64'); ct[0] ^= 1; j.entries.a.ct = ct.toString('base64');
  await writeFile(file, JSON.stringify(j));
  await assert.rejects(vaultFor(dataDir).get('a'), e => e.code === 'TAMPERED');
  // an entry moved under another name fails authentication (name is bound as AAD)
  const k = JSON.parse(await readFile(file, 'utf8'));
  await vaultFor(await dir()).set('x', 'y'); // unrelated
  k.entries.b = { ...JSON.parse(JSON.stringify(k.entries.a)) };
  await writeFile(file, JSON.stringify(k));
  await assert.rejects(vaultFor(dataDir).get('b'), e => e.code === 'TAMPERED');
  await writeFile(file, '{not json');
  await assert.rejects(vaultFor(dataDir).list(), e => e.code === 'CORRUPT');
  assert.equal(await readFile(file, 'utf8'), '{not json'); // left untouched
});

test('vault rejects bad names and values', async () => {
  const v = vaultFor(await dir());
  for (const n of ['', '../x', 'a b', 5, '__proto__x/']) await assert.rejects(v.set(n, 'FAKE-VALUE'));
  for (const val of ['', 'a\nb', 5]) await assert.rejects(v.set('ok', val));
});

test('redact helper', () => {
  assert.equal(redact(`token ${FAKE} end`, [FAKE]), 'token [REDACTED] end');
  assert.equal(redact('Authorization: Bearer abcdef123456789'), 'Authorization: [REDACTED]');
  assert.equal(redact(new Error('boom sk-fakefakefake1234')), 'boom [REDACTED]');
});

test('env ref read at call time, bearer sent, key never in status', async () => {
  const seen = [];
  const { models } = await setup([remote()], { fetchImpl: async (url, init) => { seen.push({ url, init }); return ok(); } });
  const r = await models.complete('cloud', msgs, { tools: [{ type: 'function', function: { name: 't' } }] });
  assert.equal(r.choices[0].message.content, 'hi');
  assert.equal(seen[0].url, 'https://api.provider.example/v1/chat/completions');
  assert.equal(seen[0].init.headers.Authorization, `Bearer ${FAKE}`);
  assert.equal(seen[0].init.redirect, 'error');
  assert.equal(JSON.parse(seen[0].init.body).tools.length, 1);
  process.env.TEST_MODELS_KEY = 'FAKE-ROTATED-KEY-111111';
  await models.complete('cloud', msgs);
  assert.equal(seen[1].init.headers.Authorization, 'Bearer FAKE-ROTATED-KEY-111111');
  const status = await models.status();
  assert.ok(!JSON.stringify(status).includes('FAKE'));
  assert.deepEqual(Object.keys(status.profiles[0]).sort(), ['allowed', 'keyConfigured', 'keySource', 'model', 'name', 'remote', 'role', 'usageToday']);
  assert.equal(status.profiles[0].keyConfigured, true);
  delete process.env.TEST_MODELS_KEY;
  assert.equal((await models.status()).profiles[0].keyConfigured, false);
  await assert.rejects(models.complete('cloud', msgs), /not configured/);
});

test('vault ref works and a locked vault fails without leaking', async () => {
  const dataDir = await dir();
  await vaultFor(dataDir).set('prov', FAKE);
  await writeFile(join(dataDir, 'models.json'), JSON.stringify({ profiles: [remote({ apiKeyRef: 'vault:prov' })] }));
  let auth;
  const f = async (_u, init) => { auth = init.headers.Authorization; return ok(); };
  const m = createModels({ config: { allowRemoteModel: true }, dataDir, vault: vaultFor(dataDir), fetchImpl: f });
  await m.complete('cloud', msgs);
  assert.equal(auth, `Bearer ${FAKE}`);
  assert.equal((await m.status()).profiles[0].keyConfigured, true);
  const locked = createModels({ config: { allowRemoteModel: true }, dataDir, vault: createVault({ dataDir }), fetchImpl: f });
  await assert.rejects(locked.complete('cloud', msgs), e => /locked/.test(e.message) && !e.message.includes(FAKE));
});

test('profile validation: refs, https, limits, blocked env', async () => {
  const { models } = await setup([
    remote({ name: 'pasted', apiKeyRef: FAKE }),
    remote({ name: 'plainhttp', baseUrl: 'http://api.provider.example/v1' }),
    remote({ name: 'nolimit', dailyTokenLimit: undefined }),
    remote({ name: 'usdnoprice', dailyUsdLimit: 1 }),
    remote({ name: 'steal', apiKeyRef: 'env:ADMIN_TOKEN' }),
    remote({ name: 'creds', baseUrl: 'https://u:p@api.provider.example/v1' }),
    profile({ name: 'badrole', role: 'boss' }),
    profile({ name: 'good' }), profile({ name: 'good' }),
  ]);
  const s = await models.status();
  assert.deepEqual(s.profiles.map(p => p.name), ['good']);
  assert.equal(s.problems.length, 8);
  assert.ok(!JSON.stringify(s).includes(FAKE));
});

test('remote policy: refused unless allowRemoteModel; loopback http fine', async () => {
  let calls = 0;
  const f = async () => { calls++; return ok(); };
  const denied = await setup([remote(), profile()], { config: { allowRemoteModel: false }, fetchImpl: f });
  await assert.rejects(denied.models.complete('cloud', msgs), e => e.code === 'REMOTE_REFUSED');
  assert.equal(calls, 0);
  assert.equal((await denied.models.status()).profiles.find(p => p.name === 'cloud').allowed, false);
  await denied.models.complete('local', msgs);
  assert.equal(calls, 1);
});

test('daily token limit hard stop, persistence, day rollover', async () => {
  let t = Date.parse('2026-03-01T10:00:00Z');
  let calls = 0;
  const f = async () => { calls++; return ok('x', { prompt_tokens: 400, completion_tokens: 100 }); };
  const { models, dataDir } = await setup([remote({ dailyTokenLimit: 1000 })], { fetchImpl: f, now: () => t });
  await models.complete('cloud', msgs);
  await models.complete('cloud', msgs);
  await assert.rejects(models.complete('cloud', msgs), e => e.code === 'LIMIT' && /token limit/.test(e.message));
  assert.equal(calls, 2);
  assert.equal((await models.status()).profiles[0].usageToday.tokens, 1000);
  const again = createModels({ config: { allowRemoteModel: true }, dataDir, fetchImpl: f, now: () => t });
  await assert.rejects(again.complete('cloud', msgs), /limit/); // persisted
  t = Date.parse('2026-03-02T00:00:01Z');
  await again.complete('cloud', msgs);
  assert.equal(calls, 3);
  assert.equal((await again.status()).profiles[0].usageToday.tokens, 500);
});

test('USD limit uses prices; missing usage is estimated', async () => {
  const f = async () => ok('x', { prompt_tokens: 1000, completion_tokens: 1000 });
  const { models } = await setup([remote({ dailyTokenLimit: undefined, dailyUsdLimit: 0.05, pricePer1kInput: 0.01, pricePer1kOutput: 0.02 })], { fetchImpl: f });
  await models.complete('cloud', msgs); // $0.03
  await models.complete('cloud', msgs); // $0.06
  await assert.rejects(models.complete('cloud', msgs), e => e.code === 'LIMIT' && /spend limit/.test(e.message));
  const g = await setup([remote()], { fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'abcd'.repeat(10) } }] })) });
  await g.models.complete('cloud', msgs);
  assert.ok((await g.models.status()).profiles[0].usageToday.tokens > 0);
});

test('corrupt usage ledger is quarantined and blocks limited profiles that day', async () => {
  const { models, dataDir } = await setup([remote(), profile()], { fetchImpl: async () => ok() });
  await writeFile(join(dataDir, 'model-usage.json'), '{{{');
  await assert.rejects(models.complete('cloud', msgs), e => e.code === 'LIMIT');
  await models.complete('local', msgs);
  assert.ok((await readdir(dataDir)).some(n => n.startsWith('model-usage.json.corrupt-')));
});

test('corrupt models.json is quarantined', async () => {
  const dataDir = await dir();
  await writeFile(join(dataDir, 'models.json'), 'nope');
  const m = createModels({ dataDir, fetchImpl: async () => ok() });
  const s = await m.status();
  assert.equal(s.profiles.length, 0);
  assert.match(s.problems[0], /corrupt/);
  assert.ok((await readdir(dataDir)).some(n => n.startsWith('models.json.corrupt-')));
});

test('retry: 429 honors Retry-After, max 2 retries', async () => {
  let calls = 0;
  const f = async () => ++calls < 3 ? new Response('', { status: 429, headers: { 'retry-after': '2' } }) : ok();
  const { models, sleeps } = await setup([remote()], { fetchImpl: f });
  await models.complete('cloud', msgs);
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [2000, 2000]);
  calls = -10;
  await assert.rejects(models.complete('cloud', msgs), e => e.code === 'RATE_LIMITED');
  assert.equal(calls, -7); // exactly 3 attempts
});

test('retry: long Retry-After, 5xx and timeouts are not retried; 5xx surfaces provider text', async () => {
  let calls = 0;
  const long = await setup([remote()], { fetchImpl: async () => { calls++; return new Response('', { status: 429, headers: { 'retry-after': '600' } }); } });
  await assert.rejects(long.models.complete('cloud', msgs), /429/);
  assert.equal(calls, 1);
  calls = 0;
  const five = await setup([remote()], { fetchImpl: async () => { calls++; return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 }); } });
  await assert.rejects(five.models.complete('cloud', msgs), e => e.status === 503 && /overloaded/.test(e.message));
  assert.equal(calls, 1);
  calls = 0;
  const to = await setup([remote()], { fetchImpl: async () => { calls++; throw Object.assign(new Error('x'), { name: 'TimeoutError' }); } });
  await assert.rejects(to.models.complete('cloud', msgs), e => e.code === 'NETWORK');
  assert.equal(calls, 1);
});

test('retry: connection reset before any response retried at most twice', async () => {
  let calls = 0;
  const reset = () => { calls++; throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('r'), { code: 'ECONNRESET' }) }); };
  const { models } = await setup([remote()], { fetchImpl: async () => calls < 2 ? reset() : ok() });
  await models.complete('cloud', msgs);
  assert.equal(calls, 2);
  calls = 0;
  const bad = await setup([remote()], { fetchImpl: async () => reset() });
  await assert.rejects(bad.models.complete('cloud', msgs));
  assert.equal(calls, 3);
});

test('provider key never appears in errors', async () => {
  const f = async () => new Response(JSON.stringify({ error: { message: `bad key ${FAKE}` } }), { status: 401 });
  const { models } = await setup([remote()], { fetchImpl: f });
  await assert.rejects(models.complete('cloud', msgs), e => e.status === 401 && !e.message.includes(FAKE));
});

test('refusal text passes through unchanged', async () => {
  const refusal = "I can't help with that.";
  const f = async () => ok(refusal);
  const { models } = await setup([remote()], { fetchImpl: f });
  assert.equal((await models.complete('cloud', msgs)).choices[0].message.content, refusal);
  const out = await models.tools().execute('consult_model', { profile: 'cloud', prompt: 'q' });
  assert.equal(out.reply, refusal);
});

test('consult_model tool validation and result shape', async () => {
  let body;
  const f = async (_u, init) => { body = JSON.parse(init.body); return ok('answer', { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 }); };
  const { models } = await setup([remote(), remote({ name: 'vis', role: 'vision' }), profile()], { fetchImpl: f });
  const t = models.tools();
  assert.equal(t.definitions[0].function.name, 'consult_model');
  assert.deepEqual(await t.execute('consult_model', { profile: 'cloud', prompt: 'hello' }), { reply: 'answer', profile: 'cloud', tokens: 7, untrusted: true });
  assert.deepEqual(body.messages, [{ role: 'user', content: 'hello' }]);
  assert.equal(body.tools, undefined);
  await assert.rejects(t.execute('consult_model', { profile: 'local', prompt: 'x' }), /specialist/);
  await assert.rejects(t.execute('consult_model', { profile: 'vis', prompt: 'x' }), /specialist/);
  await assert.rejects(t.execute('consult_model', { profile: 'nope', prompt: 'x' }), /specialist/);
  await assert.rejects(t.execute('consult_model', { profile: 'cloud', prompt: 'x'.repeat(8001) }), /8000/);
  await assert.rejects(t.execute('consult_model', { profile: 'cloud', prompt: '  ' }));
  await assert.rejects(t.execute('consult_model', { profile: 'cloud', prompt: 'x', extra: 1 }), /Unknown tool argument/);
  await assert.rejects(t.execute('consult_model', { profile: 5, prompt: 'x' }));
  await assert.rejects(t.execute('consult_model', ['a']));
  await assert.rejects(t.execute('other', {}));
  await t.execute('consult_model', { profile: 'cloud', prompt: 'x'.repeat(8000) });
});

test('consult_model respects remote policy and limits', async () => {
  const denied = await setup([remote()], { config: { allowRemoteModel: false }, fetchImpl: async () => ok() });
  await assert.rejects(denied.models.tools().execute('consult_model', { profile: 'cloud', prompt: 'x' }), e => e.code === 'REMOTE_REFUSED');
  const capped = await setup([remote({ dailyTokenLimit: 10 })], { fetchImpl: async () => ok() });
  await capped.models.tools().execute('consult_model', { profile: 'cloud', prompt: 'x' });
  await assert.rejects(capped.models.tools().execute('consult_model', { profile: 'cloud', prompt: 'x' }), e => e.code === 'LIMIT');
});

test('invalid response and abort signal', async () => {
  const { models } = await setup([remote()], { fetchImpl: async () => new Response('<html>', { status: 200 }) });
  await assert.rejects(models.complete('cloud', msgs), e => e.code === 'BAD_RESPONSE');
  const ac = new AbortController(); ac.abort();
  const g = await setup([remote()], { fetchImpl: async (_u, init) => { init.signal.throwIfAborted(); return ok(); } });
  await assert.rejects(g.models.complete('cloud', msgs, { signal: ac.signal }), e => e.code === 'ABORTED');
  await assert.rejects(g.models.complete('nope', msgs), e => e.code === 'UNKNOWN_PROFILE');
});

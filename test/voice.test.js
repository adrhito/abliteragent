import test from 'node:test';
import assert from 'node:assert/strict';
import { createVoice, parseAsrUrl, MAX_AUDIO_BYTES } from '../src/voice.js';

const ok = body => async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });

test('parseAsrUrl allows only loopback/private/compose hosts', () => {
  for (const u of ['http://localhost:9000', 'http://127.0.0.1:9000', 'http://[::1]:9000', 'http://10.1.2.3', 'http://172.20.0.5:9000', 'http://192.168.1.9', 'https://x.localhost']) assert.ok(parseAsrUrl(u), u);
  for (const u of ['http://example.com', 'http://8.8.8.8', 'http://172.32.0.1', 'ftp://localhost', 'file:///x', '', undefined, 'http://user:pw@localhost', 'http://169.254.169.254', 'http://asr:9000']) assert.equal(parseAsrUrl(u), null, String(u));
  assert.ok(parseAsrUrl('http://asr:9000', { containerMode: true }));
});

test('not configured without a valid url', async () => {
  const v = createVoice({ config: { asrUrl: 'http://example.com' }, fetchImpl: ok({ text: 'x' }) });
  assert.equal(v.configured, false);
  await assert.rejects(v.transcribe({ data: Buffer.from('a') }), /not configured/);
});

test('posts multipart audio_file with the right query and returns trimmed text', async () => {
  let seen;
  const v = createVoice({ config: { asrUrl: 'http://127.0.0.1:9000/' }, fetchImpl: async (url, init) => { seen = { url, init }; return { ok: true, status: 200, text: async () => JSON.stringify({ text: '  hello world \n' }) }; } });
  assert.equal(v.configured, true);
  const r = await v.transcribe({ data: Buffer.from('abc'), mime: 'audio/ogg', filename: 'voice.ogg' });
  assert.deepEqual(r, { text: 'hello world' });
  assert.equal(seen.url, 'http://127.0.0.1:9000/asr?task=transcribe&output=json&encode=true');
  assert.equal(seen.init.method, 'POST');
  const file = seen.init.body.get('audio_file');
  assert.equal(file.name, 'voice.ogg');
  assert.equal(file.type, 'audio/ogg');
});

test('caps text at 4000 chars', async () => {
  const v = createVoice({ config: { asrUrl: 'http://localhost:9000' }, fetchImpl: ok({ text: 'a'.repeat(9000) }) });
  assert.equal((await v.transcribe({ data: Buffer.from('a') })).text.length, 4000);
});

test('rejects empty and oversize audio', async () => {
  const v = createVoice({ config: { asrUrl: 'http://localhost:9000' }, fetchImpl: ok({ text: 'x' }) });
  await assert.rejects(v.transcribe({ data: Buffer.alloc(0) }), /No audio/);
  await assert.rejects(v.transcribe({ data: Buffer.alloc(MAX_AUDIO_BYTES + 1) }), /too large/);
});

test('errors never contain the url', async () => {
  const url = 'http://10.9.8.7:9000';
  const cases = [
    async () => { throw new Error('connect ECONNREFUSED 10.9.8.7:9000'); },
    async () => ({ ok: false, status: 500, text: async () => 'boom http://10.9.8.7:9000' }),
    async () => ({ ok: true, status: 200, text: async () => 'not json' }),
  ];
  for (const fetchImpl of cases) {
    const v = createVoice({ config: { asrUrl: url }, fetchImpl });
    await assert.rejects(v.transcribe({ data: Buffer.from('a') }), err => !/10\.9\.8\.7|9000|http/.test(err.message));
  }
});

test('times out cleanly', async () => {
  const v = createVoice({ config: { asrUrl: 'http://localhost:9000' }, timeoutMs: 20, fetchImpl: (u, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))) });
  await assert.rejects(v.transcribe({ data: Buffer.from('a') }), /timed out/);
});

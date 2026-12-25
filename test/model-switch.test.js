import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModelSwitch, parseModelCommand, matchModel } from '../src/model-switch.js';
import { houseStyle } from '../src/house-style.js';

const presets = { smart: { tag: 'q:8b' }, gemma: { tag: 'g:4b' } };

test('understands commands and leaves ordinary messages alone', () => {
  assert.deepEqual(parseModelCommand('/model', presets), { action: 'list' });
  assert.deepEqual(parseModelCommand('which model are you using?', presets), { action: 'list' });
  assert.deepEqual(parseModelCommand('/model pull llama3.2:3b', presets), { action: 'pull', name: 'llama3.2:3b' });
  assert.deepEqual(parseModelCommand('switch to gemma', presets), { action: 'use', name: 'gemma' });
  assert.deepEqual(parseModelCommand('use the qwen3:8b model', presets), { action: 'use', name: 'qwen3:8b' });
  for (const t of ['switch to dark mode', 'use my netflix', 'change my password', 'switch to friday'])
    assert.equal(parseModelCommand(t, presets), null, t);
});

test('matches presets, exact tags and unique fragments', () => {
  const have = ['g:4b', 'huihui/qwen3:4b'];
  assert.deepEqual(matchModel('gemma', have, presets), { tag: 'g:4b', installed: true });
  assert.deepEqual(matchModel('qwen3', have, presets), { tag: 'huihui/qwen3:4b', installed: true });
  assert.equal(matchModel('smart', have, presets).installed, false);
});

test('switching updates the live config, picks the tool mode, and survives a restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'model-'));
  const fetchImpl = async (url, init) => new Response(JSON.stringify(url.endsWith('/api/tags')
    ? { models: [{ name: 'q:4b' }, { name: 'g:4b' }] }
    : { capabilities: JSON.parse(init.body).model === 'g:4b' ? ['completion'] : ['completion', 'tools'] }));
  const config = () => ({ dataDir, modelName: 'q:4b', modelToolMode: 'native', modelBaseUrl: 'http://ollama:11434/v1' });
  try {
    const first = config();
    assert.match(await createModelSwitch({ config: first, fetchImpl, presets }).use('gemma'), /Now using g:4b/);
    assert.equal(first.modelName, 'g:4b');
    assert.equal(first.modelToolMode, 'json');
    const restarted = config();
    await createModelSwitch({ config: restarted, fetchImpl, presets }).restore();
    assert.equal(restarted.modelName, 'g:4b');
    const edited = { ...config(), modelName: 'other:1b' };
    await createModelSwitch({ config: edited, fetchImpl, presets }).restore();
    assert.equal(edited.modelName, 'other:1b');
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('speed is measured here and shown when listing and switching', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'model-'));
  const fetchImpl = async url => new Response(JSON.stringify(url.endsWith('/api/tags') ? { models: [{ name: 'q:4b' }] } : url.endsWith('/api/generate') ? { eval_count: 60, eval_duration: 2e9, load_duration: 8e9 } : { capabilities: ['tools'] }));
  try {
    const s = createModelSwitch({ config: { dataDir, modelName: 'q:4b', modelToolMode: 'native', modelBaseUrl: 'http://ollama:11434/v1' }, fetchImpl, presets });
    assert.match(await s.list(), /1\. q:4b \(in use\)\s+not timed yet/);
    assert.match(await s.use('1'), /Now using q:4b/);
    assert.match(await s.use('7'), /no model number 7/);
    assert.match(await s.measure('q:4b'), /30 tokens a second, a short reply takes about 2 s.*about 8 s to load/);
    assert.match(await s.list(), /30 tokens a second/);
    assert.match(await s.use('q:4b'), /30 tokens a second/);
    assert.deepEqual(parseModelCommand('how fast are you?'), { action: 'speed' });
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('a model that will not load is refused and the current one stays', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'model-'));
  const config = { dataDir, modelName: 'good:4b', modelToolMode: 'native', modelBaseUrl: 'http://ollama:11434/v1' };
  const fetchImpl = async url => url.endsWith('/api/generate') ? new Response('{}', { status: 500 }) : new Response(JSON.stringify({ models: [{ name: 'good:4b' }, { name: 'broken:4b' }] }));
  try {
    assert.match(await createModelSwitch({ config, fetchImpl, presets }).switchTo('2'), /broken:4b will not load[\s\S]*Still using good:4b/);
    assert.equal(config.modelName, 'good:4b');
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('replies from different models end up in the same plain style', () => {
  assert.equal(houseStyle('Sure! **Moved** to Friday. Let me know if you need anything else.'), 'Moved to Friday.');
  assert.equal(houseStyle('certainly, done.'), 'Done.');
  assert.equal(houseStyle('Run this:\n```sh\nls **\n```'), 'Run this:\n```sh\nls **\n```');
  assert.equal(houseStyle('Sure.'), 'Sure.');
});

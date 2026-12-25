import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { createFeatures } from '../src/features.js';

test('text-message channels get the in-code answers and keep them in history', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'abl-text-'));
  const messages = [], memory = [];
  const store = { audit: async () => {}, appendMessage: async (id, m) => messages.push([id, m.role]), setMemory: async (k, v) => memory.push(v), getMemory: async () => '', listMemory: async () => [] };
  const features = await createFeatures({ config: { dataDir, workspaceDir: dataDir, timezone: 'UTC' }, store });
  try {
    features.attach({ tools: { execute: async () => ({}) }, agent: {}, telegram: null, sms: null });
    assert.match(await features.direct('what time is it', '+15550001111'), /\d:\d\d/);
    assert.equal(await features.direct('remember that I park on level 3', '+15550001111'), 'Got it, I will remember that.');
    assert.equal(await features.direct('how was your day', '+15550001111'), null);
    assert.deepEqual(memory, ['I park on level 3']);
    assert.equal(messages.length, 4);
  } finally { features.stop(); await rm(dataDir, { recursive: true, force: true }); }
});

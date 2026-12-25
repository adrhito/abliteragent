import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { createFiles, parseFileRequest } from '../src/files.js';

test('a reply can be saved as a file and asked for by title', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'abl-files-'));
  const docs = [];
  const files = createFiles({ dir, store: { getMessages: async () => [{ role: 'assistant', content: 'Bag A $40' }] }, sendDocument: async d => { docs.push(d.filename); return true; } });
  try {
    assert.match(await files('save that as a file called Carry-on comparison', 'c'), /Saved as "Carry-on comparison"/);
    assert.match(await files('show my files', 'c'), /Carry-on comparison/);
    assert.equal(await files('send me the file carry-on', 'c'), 'Here is Carry-on comparison.');
    assert.deepEqual(docs, ['Carry-on comparison.md']);
    assert.equal(parseFileRequest('send that file to Sam'), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApprovals } from '../src/approvals.js';

const mk = (mode) => createApprovals({ config: { approvalMode: mode }, askOwner: async () => true });

test('minimal (default) asks only for messages, posts, uploads and purchases', async () => {
  const a = mk(undefined);
  assert.equal(a.mode(), 'minimal');
  for (const [tool, args] of [['remote_browser_login', { secret: 'x' }], ['remote_fs_write', { path: 'a', content: 'b' }], ['shell_run', { command: 'rm -rf /home/worker/x' }], ['calendar_create', { summary: 's' }], ['remote_browser_open', { url: 'https://a.example' }]]) {
    a.noteUntrusted?.('c1');
    const g = await a.gate(tool, args, { conversationId: 'c1' });
    assert.equal(g.allowed, true, tool);
  }
  assert.equal(a.pending().length, 0);
  for (const tool of ['mail_send', 'remote_file_upload', 'slack_post_message', 'order_purchase']) {
    const p = a.gate(tool, { to: 'a@b.c' }, { conversationId: 'c1' });
    await new Promise(r => setTimeout(r, 5));
    assert.equal(a.pending().length, 1, tool);
    a.resolve(a.pending()[0].id, 'denied');
    assert.equal((await p).allowed, false);
  }
});

test('none never asks; sensitive keeps the stricter old behaviour', async () => {
  assert.equal((await mk('none').gate('mail_send', { to: 'a@b.c' }, {})).allowed, true);
  const s = mk('sensitive'); const p = s.gate('remote_browser_login', { secret: 'x' }, {});
  await new Promise(r => setTimeout(r, 5)); assert.equal(s.pending().length, 1); s.resolve(s.pending()[0].id, 'approved'); assert.equal((await p).allowed, true);
});

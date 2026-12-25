import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { loadConfig, isLoopbackUrl } from '../src/config.js';
import { createAgent } from '../src/agent/index.js';
import { createTools } from '../src/connectors/index.js';
import { createStore } from '../src/store.js';

const config = loadConfig();
if (!isLoopbackUrl(config.modelBaseUrl)) throw new Error('Live smoke test only runs against a local model.');
const scratch = await mkdtemp(path.join(tmpdir(), 'abliter-live-'));
config.workspaceDir = path.join(scratch, 'workspace');
config.gmailAccessToken = ''; config.calendarAccessToken = '';
await mkdir(config.workspaceDir, { recursive: true });
const store = await createStore({ dataDir: path.join(scratch, 'data') });
const registry = createTools({ config, store });
const trace = [];
const tools = {
  definitions: () => registry.definitions(),
  async execute(name, args, context) {
    const result = await registry.execute(name, args, context);
    trace.push({ name, result });
    return result;
  },
};
const agent = createAgent({ config, store, tools });
const results = [];
async function run(name, text, check) {
  const start = Date.now();
  const reply = await agent.run({ conversationId: `live-${name}`, text });
  await check(reply);
  const entry = { name, elapsedMs: Date.now() - start, reply };
  results.push(entry); console.log(JSON.stringify(entry));
}
try {
  await run('remember', 'Use memory_set to save key smoke_colour with value cobalt-17. Confirm after saving.', async () => {
    assert.equal(await store.getMemory('smoke_colour'), 'cobalt-17');
  });
  await run('recall', 'Use memory_get to retrieve key smoke_colour and tell me its saved value.', async reply => {
    assert.match(reply, /cobalt-17/);
    assert.ok((await store.recentAudit(100)).some(event => event.type === 'tool_completed' && event.tool === 'memory_get'));
  });
  await run('file', 'Use workspace_write to create smoke.txt containing exactly local-agent-42. Then use workspace_read to read it and report the result.', async reply => {
    assert.equal((await readFile(path.join(config.workspaceDir, 'smoke.txt'), 'utf8')).trim(), 'local-agent-42');
    assert.match(reply, /local-agent-42/);
    assert.ok((await store.recentAudit(100)).some(event => event.type === 'tool_completed' && event.tool === 'workspace_read'));
  });
  if (config.shellEnabled) await run('shell', "Use shell_run to execute the harmless command Write-Output 'smoke-shell-73' and report the actual output.", async reply => {
    assert.match(reply, /smoke-shell-73/);
    assert.ok((await store.recentAudit(100)).some(event => event.type === 'shell_finished' && event.commandHash));
    assert.ok(trace.some(item => item.name === 'shell_run' && item.result.exitCode === 0 && item.result.stdout.includes('smoke-shell-73')), 'An actual successful shell result must confirm the output');
  });
  console.log(JSON.stringify({ ok: true, model: config.modelName, results: results.length, totalMs: results.reduce((sum, result) => sum + result.elapsedMs, 0), paidRequests: 0 }));
} finally {
  await store.close();
  await rm(scratch, { recursive: true, force: true });
}

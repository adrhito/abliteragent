import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGui, createQwenParser, createUiTarsParser, imageSize, pickParserName, smartResize } from '../src/connectors/gui.js';

// A valid 1x1-header PNG with a chosen size (only the IHDR is read).
function png(width, height) {
  const b = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  return b;
}

function fakeWorker({ width = 1000, height = 500, shot } = {}) {
  const calls = [];
  return {
    calls,
    async screenshotDesktop() { calls.push(['shot']); return shot ? shot() : { base64: png(width, height).toString('base64') }; },
    async click(a) { calls.push(['click', a]); return { clicked: true }; },
    async type(a) { calls.push(['type', a]); return { typed: true }; },
    async key(a) { calls.push(['key', a]); return { pressed: true }; },
    async scroll(a) { calls.push(['scroll', a]); return { scrolled: true }; },
  };
}

// Fake Ollama: /api/tags and /api/chat. replies is a list (or function) of assistant contents.
function fakeOllama({ replies = [], tags = ['vision:latest'], tagsStatus = 200, chatDelayMs = 0 } = {}) {
  const requests = [];
  let i = 0;
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    requests.push({ url: String(url), path, init, body: init.body ? JSON.parse(init.body) : null });
    if (path === '/api/tags') {
      if (tagsStatus !== 200) return { ok: false, status: tagsStatus, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ models: tags.map(name => ({ name })) }) };
    }
    if (path === '/api/chat') {
      if (chatDelayMs) await new Promise((resolve, reject) => { const t = setTimeout(resolve, chatDelayMs); init.signal?.addEventListener('abort', () => { clearTimeout(t); reject(init.signal.reason); }); });
      const content = typeof replies === 'function' ? replies(requests.at(-1).body, i) : replies[Math.min(i, replies.length - 1)];
      i += 1;
      return { ok: true, status: 200, json: async () => ({ message: { role: 'assistant', content } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fetchImpl, requests };
}

const cfg = (extra = {}) => ({ guiModel: 'vision', guiSettleMs: 0, ...extra });
const qwen = (args) => `<tool_call>${JSON.stringify({ name: 'computer_use', arguments: args })}</tool_call>`;

test('imageSize reads PNG headers', () => {
  assert.deepEqual(imageSize(png(800, 600)), { width: 800, height: 600 });
  assert.equal(imageSize(Buffer.from('nope')), null);
});

test('parser selection by model name', () => {
  assert.equal(pickParserName('0000/ui-tars-1.5-7b', 'auto'), 'uitars');
  assert.equal(pickParserName('qwen3-vl:4b'), 'qwen');
  assert.equal(pickParserName('x', 'uitars'), 'uitars');
});

test('qwen parser: tool_call, 0-1000 grid scaling, pixels, aliases', () => {
  const p = createQwenParser();
  const dims = { width: 1000, height: 500 };
  assert.deepEqual(p.parse(qwen({ action: 'left_click', coordinate: [500, 500] }), dims).action, { type: 'click', x: 500, y: 250, note: '' });
  assert.deepEqual(p.parse('Sure!\n```json\n{"action":"double_click","coordinate":[100,200]}\n```', dims).action, { type: 'double_click', x: 100, y: 100, note: '' });
  assert.deepEqual(createQwenParser({ coordSpace: 'pixels' }).parse(qwen({ action: 'left_click', coordinate: [10, 20] }), dims).action, { type: 'click', x: 10, y: 20, note: '' });
  assert.deepEqual(p.parse(qwen({ action: 'key', keys: ['Control', 'L'] }), dims).action, { type: 'key', keys: 'ctrl+l', note: '' });
  assert.deepEqual(p.parse(qwen({ action: 'type', text: 'hello' }), dims).action, { type: 'type', text: 'hello', note: '' });
  assert.equal(p.parse(qwen({ action: 'terminate', status: 'success', note: 'ok' }), dims).action.type, 'done');
  assert.equal(p.parse(qwen({ action: 'terminate', status: 'failure' }), dims).action.type, 'fail');
  assert.equal(p.parse('<think>hmm {"action":"wait"}</think>' + qwen({ action: 'wait' }), dims).action.type, 'wait');
  const scroll = p.parse(qwen({ action: 'scroll', coordinate: [500, 500], direction: 'down' }), dims).action;
  assert.deepEqual([scroll.type, scroll.direction, scroll.x, scroll.y], ['scroll', 'down', 500, 250]);
});

test('qwen parser rejects bad output', () => {
  const p = createQwenParser();
  const dims = { width: 1000, height: 500 };
  assert.match(p.parse('I will click the button', dims).error, /No JSON/);
  assert.match(p.parse(qwen({ action: 'explode' }), dims).error, /Unknown action/);
  assert.match(p.parse(qwen({ action: 'left_click' }), dims).error, /Missing coordinates/);
  assert.match(p.parse(qwen({ action: 'left_click', coordinate: [1500, 10] }), dims).error, /outside/);
  assert.match(p.parse(qwen({ action: 'type' }), dims).error, /without text/);
});

test('smartResize follows the 28-pixel factor', () => {
  assert.deepEqual(smartResize(1080, 1920), { height: 1092, width: 1932 });
  const big = smartResize(4000, 8000);
  assert.ok(big.width * big.height <= 16384 * 28 * 28);
});

test('uitars parser: point, box and start_box formats scale from the resized image', () => {
  const p = createUiTarsParser();
  const dims = { width: 1920, height: 1080 }; // resized 1932x1092
  const a = p.parse("Thought: Click the button\nAction: click(point='<point>966 546</point>')", dims).action;
  assert.deepEqual([a.type, a.x, a.y, a.note], ['click', 960, 540, 'Click the button']);
  const b = p.parse("Thought: x\nAction: left_double(start_box='<|box_start|>(966,546)<|box_end|>')", dims).action;
  assert.deepEqual([b.type, b.x, b.y], ['double_click', 960, 540]);
  const c = p.parse("Action: click(start_box='(900,500,1032,592)')", dims).action;
  assert.deepEqual([c.x, c.y], [960, 540]);
  assert.deepEqual(p.parse("Action: hotkey(key='ctrl c')", dims).action, { type: 'key', keys: 'ctrl+c', note: '' });
  assert.equal(p.parse("Action: type(content='it\\'s here\\n')", dims).action.text, "it's here\n");
  assert.equal(p.parse("Thought: done\nAction: finished(content='all good')", dims).action.note, 'all good');
  assert.equal(p.parse("Action: scroll(point='<point>10 10</point>', direction='down')", dims).action.direction, 'down');
  assert.equal(p.parse('Action: wait()', dims).action.type, 'wait');
});

test('uitars parser rejects bad output', () => {
  const p = createUiTarsParser();
  const dims = { width: 1920, height: 1080 };
  assert.match(p.parse('nothing useful', dims).error, /No Action/);
  assert.match(p.parse("Action: long_press(point='<point>1 1</point>')", dims).error, /Unsupported/);
  assert.match(p.parse("Action: click(point='<point>5000 5000</point>')", dims).error, /outside/);
  assert.match(p.parse("Action: click()", dims).error, /Missing/);
  assert.match(p.parse("Action: scroll(point='<point>1 1</point>', direction='left')", dims).error, /not supported/);
});

test('gui_do completes: sends image, scales coordinates, executes one action per step', async () => {
  const ollama = fakeOllama({ replies: [qwen({ action: 'left_click', coordinate: [500, 500] }), qwen({ action: 'type', text: 'secret-text' }), qwen({ action: 'terminate', status: 'success', note: 'Done it' })] });
  const worker = fakeWorker();
  const gui = createGui({ config: cfg(), fetchImpl: ollama.fetchImpl, worker });
  const result = await gui.execute('gui_do', { goal: 'press the button' });
  assert.equal(result.success, true);
  assert.equal(result.untrusted, true);
  assert.equal(result.finalNote, 'Done it');
  assert.equal(result.steps.length, 3);
  assert.deepEqual(worker.calls.filter(c => c[0] !== 'shot').map(c => c[0]), ['click', 'type']);
  assert.deepEqual(worker.calls.find(c => c[0] === 'click')[1], { x: 500, y: 250, button: 'left' });
  assert.ok(!JSON.stringify(result).includes('secret-text'), 'typed text is not echoed in results');
  const chat = ollama.requests.filter(r => r.path === '/api/chat');
  assert.equal(chat.length, 3);
  assert.equal(chat[0].body.model, 'vision');
  assert.equal(chat[0].body.stream, false);
  assert.equal(chat[0].body.messages.at(-1).images.length, 1);
  assert.ok(!chat[0].body.messages.at(-1).images[0].startsWith('data:'));
  assert.match(chat[1].body.messages.at(-1).content, /click at \(500,250\)/);
  assert.ok(chat.every(r => r.url.startsWith('http://127.0.0.1:11434/')));
});

test('gui_do with the uitars model name uses the uitars parser and a file-fetch screenshot', async () => {
  const ollama = fakeOllama({ replies: ["Thought: go\nAction: click(point='<point>966 546</point>')", "Thought: ok\nAction: finished(content='clicked')"] });
  const worker = fakeWorker({ shot: () => ({ path: '/screens/a.png' }) });
  worker.fetchScreenshotFile = async () => ({ base64: png(1920, 1080).toString('base64') });
  const gui = createGui({ config: cfg({ guiModel: 'ui-tars-1.5-7b' }), fetchImpl: ollama.fetchImpl, worker });
  assert.equal(gui.status().parser, 'uitars');
  const result = await gui.execute('gui_do', { goal: 'g' });
  assert.equal(result.success, true);
  assert.deepEqual(worker.calls.find(c => c[0] === 'click')[1], { x: 960, y: 540, button: 'left' });
});

test('model-reported fail returns success false', async () => {
  const ollama = fakeOllama({ replies: [qwen({ action: 'terminate', status: 'failure', note: 'no such button' })] });
  const gui = createGui({ config: cfg(), fetchImpl: ollama.fetchImpl, worker: fakeWorker() });
  const result = await gui.execute('gui_do', { goal: 'g' });
  assert.equal(result.success, false);
  assert.equal(result.finalNote, 'no such button');
});

test('step cap: default 12, explicit and max 30, never exceeded', async () => {
  let n = 0;
  const replies = () => qwen({ action: 'left_click', coordinate: [100 + (n++), 100] }); // all distinct
  const run = async (config, args) => {
    n = 0;
    const ollama = fakeOllama({ replies });
    const worker = fakeWorker();
    const result = await createGui({ config: cfg(config), fetchImpl: ollama.fetchImpl, worker }).execute('gui_do', args);
    return { result, clicks: worker.calls.filter(c => c[0] === 'click').length };
  };
  let r = await run({}, { goal: 'g' });
  assert.equal(r.clicks, 12); assert.equal(r.result.success, false); assert.match(r.result.finalNote, /Step limit of 12/);
  r = await run({}, { goal: 'g', maxSteps: 3 });
  assert.equal(r.clicks, 3);
  r = await run({ guiMaxSteps: 5 }, { goal: 'g' });
  assert.equal(r.clicks, 5);
  r = await run({}, { goal: 'g', maxSteps: 500 });
  assert.equal(r.clicks, 30);
});

test('three identical actions in a row abort; the third is not executed', async () => {
  const ollama = fakeOllama({ replies: [qwen({ action: 'left_click', coordinate: [500, 500] })] });
  const worker = fakeWorker();
  const result = await createGui({ config: cfg(), fetchImpl: ollama.fetchImpl, worker }).execute('gui_do', { goal: 'g' });
  assert.equal(result.success, false);
  assert.match(result.finalNote, /repeated identical action/);
  assert.equal(worker.calls.filter(c => c[0] === 'click').length, 2);
  assert.equal(result.steps.length, 3);
});

test('alternating actions are not a repeat', async () => {
  let n = 0;
  const ollama = fakeOllama({ replies: () => (n++ % 2 ? qwen({ action: 'key', keys: 'tab' }) : qwen({ action: 'left_click', coordinate: [500, 500] })) });
  const result = await createGui({ config: cfg(), fetchImpl: ollama.fetchImpl, worker: fakeWorker() }).execute('gui_do', { goal: 'g', maxSteps: 6 });
  assert.match(result.finalNote, /Step limit of 6/);
});

test('three invalid replies in a row abort without touching the desktop', async () => {
  const ollama = fakeOllama({ replies: ['I cannot tell what to do'] });
  const worker = fakeWorker();
  const result = await createGui({ config: cfg(), fetchImpl: ollama.fetchImpl, worker }).execute('gui_do', { goal: 'g' });
  assert.equal(result.success, false);
  assert.match(result.finalNote, /3 invalid replies/);
  assert.equal(worker.calls.filter(c => c[0] !== 'shot').length, 0);
});

test('out-of-range coordinates are rejected, never sent to the worker', async () => {
  const ollama = fakeOllama({ replies: [qwen({ action: 'left_click', coordinate: [5000, 5000] }), qwen({ action: 'terminate', status: 'failure', note: 'x' })] });
  const worker = fakeWorker();
  const result = await createGui({ config: cfg(), fetchImpl: ollama.fetchImpl, worker }).execute('gui_do', { goal: 'g' });
  assert.equal(worker.calls.filter(c => c[0] === 'click').length, 0);
  assert.match(result.steps[0].note, /outside/);
});

test('model step timeout ends the run honestly', async () => {
  const ollama = fakeOllama({ replies: [qwen({ action: 'wait' })], chatDelayMs: 2000 });
  const result = await createGui({ config: cfg({ guiStepTimeoutMs: 50 }), fetchImpl: ollama.fetchImpl, worker: fakeWorker() }).execute('gui_do', { goal: 'g' });
  assert.equal(result.success, false);
  assert.match(result.finalNote, /timed out/);
  assert.equal(result.untrusted, true);
});

test('hung screenshot and hung worker action time out', async () => {
  const hang = () => new Promise(() => {});
  const w1 = fakeWorker({ shot: hang });
  const r1 = await createGui({ config: cfg({ guiStepTimeoutMs: 50 }), fetchImpl: fakeOllama().fetchImpl, worker: w1 }).execute('gui_do', { goal: 'g' });
  assert.match(r1.finalNote, /Screenshot timed out/);
  const w2 = fakeWorker(); w2.click = hang;
  const r2 = await createGui({ config: cfg({ guiStepTimeoutMs: 50 }), fetchImpl: fakeOllama({ replies: [qwen({ action: 'left_click', coordinate: [1, 1] })] }).fetchImpl, worker: w2 }).execute('gui_do', { goal: 'g' });
  assert.match(r2.finalNote, /Desktop action timed out/);
});

test('absolute time limit stops a slow but valid run', async () => {
  let n = 0;
  const ollama = fakeOllama({ replies: () => qwen({ action: 'left_click', coordinate: [10 + n++, 10] }), chatDelayMs: 30 });
  const worker = fakeWorker();
  const result = await createGui({ config: cfg({ guiTotalTimeoutMs: 100, guiStepTimeoutMs: 1000 }), fetchImpl: ollama.fetchImpl, worker }).execute('gui_do', { goal: 'g', maxSteps: 30 });
  assert.equal(result.success, false);
  assert.ok(worker.calls.filter(c => c[0] === 'click').length < 30);
});

test('rejects bad arguments, unknown tools and concurrent runs', async () => {
  const gui = createGui({ config: cfg(), fetchImpl: fakeOllama({ replies: [qwen({ action: 'wait' }), qwen({ action: 'terminate', status: 'success' })], chatDelayMs: 20 }).fetchImpl, worker: fakeWorker() });
  await assert.rejects(gui.execute('nope', {}), /Unknown tool/);
  await assert.rejects(gui.execute('gui_do', {}), /goal/);
  await assert.rejects(gui.execute('gui_do', { goal: 'x', extra: 1 }), /Unknown gui_do argument/);
  await assert.rejects(gui.execute('gui_do', { goal: 'x', maxSteps: 1.5 }), /integer/);
  const first = gui.execute('gui_do', { goal: 'x' });
  await assert.rejects(gui.execute('gui_do', { goal: 'y' }), /already in progress/);
  await first;
  await gui.execute('gui_do', { goal: 'z' }); // usable again afterwards
});

test('definitions are empty when unconfigured or without a worker', () => {
  assert.deepEqual(createGui({ config: {}, fetchImpl: fakeOllama().fetchImpl, worker: fakeWorker() }).definitions(), []);
  assert.deepEqual(createGui({ config: cfg(), fetchImpl: fakeOllama().fetchImpl }).definitions(), []);
  const defs = createGui({ config: cfg(), fetchImpl: fakeOllama().fetchImpl, worker: fakeWorker() }).definitions();
  assert.equal(defs[0].function.name, 'gui_do');
});

test('non-loopback guiBaseUrl is refused by default', async () => {
  const ollama = fakeOllama();
  const gui = createGui({ config: cfg({ guiBaseUrl: 'http://192.168.1.5:11434' }), fetchImpl: ollama.fetchImpl, worker: fakeWorker() });
  assert.equal(gui.status().state, 'misconfigured');
  await assert.rejects(gui.execute('gui_do', { goal: 'g' }), /loopback/);
  assert.equal(ollama.requests.length, 0);
});

test('status is truthful: unconfigured, unverified, model missing, unreachable, ready', async () => {
  assert.equal(createGui({ config: { guiModel: '' }, fetchImpl: fakeOllama().fetchImpl, worker: fakeWorker() }).status().state, 'unconfigured');

  const ok = fakeOllama({ tags: ['vision:latest'] });
  const gui = createGui({ config: cfg(), fetchImpl: ok.fetchImpl, worker: fakeWorker() });
  assert.equal(gui.status().state, 'unverified');
  assert.equal(gui.status().reachable, null);
  assert.equal(ok.requests.length, 0, 'status() never calls the network');
  const s = await gui.probe();
  assert.equal(s.state, 'ready'); assert.equal(s.reachable, true); assert.equal(s.modelPresent, true); assert.equal(s.connected, true); assert.equal(s.verified, true);
  assert.equal(ok.requests[0].path, '/api/tags');

  const missing = createGui({ config: cfg(), fetchImpl: fakeOllama({ tags: ['other:7b'] }).fetchImpl, worker: fakeWorker() });
  const m = await missing.probe();
  assert.equal(m.state, 'model_missing'); assert.equal(m.reachable, true); assert.equal(m.modelPresent, false); assert.equal(m.connected, false); assert.match(m.error, /not installed/);

  const down = createGui({ config: cfg(), fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, worker: fakeWorker() });
  const d = await down.probe();
  assert.equal(d.state, 'unreachable'); assert.equal(d.reachable, false); assert.equal(d.connected, false); assert.match(d.error, /not reachable/);

  const http = createGui({ config: cfg(), fetchImpl: fakeOllama({ tagsStatus: 500 }).fetchImpl, worker: fakeWorker() });
  assert.equal((await http.probe()).reachable, false);

  const noWorker = createGui({ config: cfg(), fetchImpl: ok.fetchImpl });
  assert.equal((await noWorker.probe()).state, 'no_worker');
  assert.equal(noWorker.status().connected, false);
});

test('an explicit tag in guiModel must match exactly', async () => {
  const gui = createGui({ config: cfg({ guiModel: 'qwen3-vl:4b' }), fetchImpl: fakeOllama({ tags: ['qwen3-vl:8b'] }).fetchImpl, worker: fakeWorker() });
  assert.equal((await gui.probe()).modelPresent, false);
  const ok = createGui({ config: cfg({ guiModel: 'qwen3-vl:4b' }), fetchImpl: fakeOllama({ tags: ['qwen3-vl:4b'] }).fetchImpl, worker: fakeWorker() });
  assert.equal((await ok.probe()).modelPresent, true);
});

/* ---- regressions from the swarm2 review ---- */

test('prototype keys are not actions (qwen and uitars)', () => {
  const dims = { width: 1000, height: 500 };
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.match(createQwenParser().parse(`{"action":"${name}"}`, dims).error, /Unknown action/);
    assert.match(createUiTarsParser().parse(`Action: ${name}()`, { width: 1920, height: 1080 }).error, /Unsupported/);
  }
  assert.equal(createQwenParser().parse(qwen({ action: 'key', keys: ['constructor'] }), dims).action.keys, 'constructor');
});

test('null, missing or non-numeric coordinates never click (0,0)', () => {
  const p = createQwenParser();
  const dims = { width: 1000, height: 500 };
  for (const coordinate of [[null, null], ['a', 5, 6], [1], [1, 2, 3], ['', ''], [true, false]]) {
    assert.match(p.parse(qwen({ action: 'left_click', coordinate }), dims).error, /Invalid coordinates/, JSON.stringify(coordinate));
  }
  assert.match(p.parse(qwen({ action: 'left_click', x: null, y: null }), dims).error, /Invalid coordinates/);
  assert.match(p.parse(qwen({ action: 'scroll', coordinate: [null, 5], direction: 'down' }), dims).error, /Invalid coordinates/);
  assert.match(p.parse(qwen({ action: 'left_click' }), dims).error, /Missing coordinates/);
  assert.deepEqual(p.parse(qwen({ action: 'left_click', coordinate: ['500', '500'] }), dims).action, { type: 'click', x: 500, y: 250, note: '' });
});

test('repeated scrolls that change the screen are not a loop; an unchanged screen still is', async () => {
  let shots = 0;
  const worker = fakeWorker({ shot: () => ({ base64: png(1000, 500 + (shots++ % 7)).toString('base64'), width: 1000, height: 500 }) });
  const scroll = qwen({ action: 'scroll', coordinate: [500, 500], direction: 'down' });
  const ollama = fakeOllama({ replies: [scroll, scroll, scroll, scroll, qwen({ action: 'terminate', status: 'success', note: 'bottom' })] });
  const result = await createGui({ config: cfg(), fetchImpl: ollama.fetchImpl, worker }).execute('gui_do', { goal: 'g' });
  assert.equal(result.success, true);
  assert.equal(worker.calls.filter(c => c[0] === 'scroll').length, 4);

  const still = fakeWorker();
  const r2 = await createGui({ config: cfg(), fetchImpl: fakeOllama({ replies: [scroll] }).fetchImpl, worker: still }).execute('gui_do', { goal: 'g' });
  assert.match(r2.finalNote, /repeated identical action/);
  assert.equal(still.calls.filter(c => c[0] === 'scroll').length, 2);
});

test('cancellation signal in the execute context stops the run mid-step', async () => {
  const controller = new AbortController();
  const worker = fakeWorker();
  const ollama = fakeOllama({ replies: [qwen({ action: 'wait' })], chatDelayMs: 5000 });
  const gui = createGui({ config: cfg({ guiStepTimeoutMs: 60000 }), fetchImpl: ollama.fetchImpl, worker });
  const started = Date.now();
  const pending = gui.execute('gui_do', { goal: 'g' }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 30);
  const result = await pending;
  assert.equal(result.success, false);
  assert.equal(result.finalNote, 'Cancelled');
  assert.ok(Date.now() - started < 2000);
  assert.equal(worker.calls.filter(c => c[0] !== 'shot').length, 0);
  // already-aborted signal: nothing is touched
  const done = AbortSignal.abort();
  const w2 = fakeWorker();
  const r2 = await createGui({ config: cfg(), fetchImpl: fakeOllama().fetchImpl, worker: w2 }).execute('gui_do', { goal: 'g' }, { signal: done });
  assert.equal(r2.finalNote, 'Cancelled');
  assert.equal(w2.calls.length, 0);
});

test('a late model reply after its deadline never triggers an action', async () => {
  const worker = fakeWorker();
  const fetchImpl = async () => { await new Promise(r => setTimeout(r, 200)); return { ok: true, status: 200, json: async () => ({ message: { content: qwen({ action: 'left_click', coordinate: [500, 500] }) } }) }; }; // ignores abort
  const result = await createGui({ config: cfg({ guiStepTimeoutMs: 50 }), fetchImpl, worker }).execute('gui_do', { goal: 'g' });
  await new Promise(r => setTimeout(r, 300));
  assert.match(result.finalNote, /timed out/);
  assert.equal(worker.calls.filter(c => c[0] === 'click').length, 0);
});

test('a timed-out desktop action is signalled to stop and does not complete afterwards', async () => {
  let ran = false;
  const worker = fakeWorker();
  worker.click = async (_a, opts) => { await new Promise(r => setTimeout(r, 200)); if (!opts?.signal?.aborted) ran = true; };
  const result = await createGui({ config: cfg({ guiStepTimeoutMs: 50 }), fetchImpl: fakeOllama({ replies: [qwen({ action: 'left_click', coordinate: [1, 1] })] }).fetchImpl, worker }).execute('gui_do', { goal: 'g' });
  await new Promise(r => setTimeout(r, 300));
  assert.match(result.finalNote, /Desktop action timed out/);
  assert.equal(ran, false);
});

test('status() clears a stale error after a later successful run', async () => {
  let fail = true;
  const ok = fakeOllama({ replies: [qwen({ action: 'terminate', status: 'success', note: 'ok' })] });
  const fetchImpl = (url, init) => { if (fail) throw new Error('fetch failed ECONNREFUSED'); return ok.fetchImpl(url, init); };
  const gui = createGui({ config: cfg(), fetchImpl, worker: fakeWorker() });
  await gui.execute('gui_do', { goal: 'g' });
  assert.match(gui.status().error, /ECONNREFUSED/);
  fail = false;
  const result = await gui.execute('gui_do', { goal: 'g' });
  assert.equal(result.success, true);
  assert.equal(gui.status().error, null);
  assert.equal(gui.status().reachable, true);
});

test('GUI_BASE_URL host ollama is accepted only when CONTAINER_MODE=true', () => {
  const mk = () => createGui({ config: { guiModel: 'm', guiBaseUrl: 'http://ollama:11434' }, worker: {} });
  const old = process.env.CONTAINER_MODE;
  try {
    delete process.env.CONTAINER_MODE;
    assert.match(mk().status().configError ?? JSON.stringify(mk().status()), /loopback/);
    process.env.CONTAINER_MODE = 'true';
    assert.ok(!/loopback/.test(JSON.stringify(mk().status())));
    assert.match(JSON.stringify(createGui({ config: { guiModel: 'm', guiBaseUrl: 'http://evil.example:11434' }, worker: {} }).status()), /loopback/);
  } finally { if (old === undefined) delete process.env.CONTAINER_MODE; else process.env.CONTAINER_MODE = old; }
});

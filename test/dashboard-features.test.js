import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../src/public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../src/public/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/public/styles.css', import.meta.url), 'utf8');
const block = src.match(/\/\/ <features-pure>[\s\S]*?\/\/ <\/features-pure>/)?.[0];
assert.ok(block, 'pure block markers present');
const raw = vm.runInNewContext(`${block}\n;({ extraSteps, modeInfo, modeValid, ageText, mergeActivity, activityKind, newestAt, approvalList, approvalMode, proactiveLines })`);
const j = (v) => JSON.parse(JSON.stringify(v ?? null));
const api = Object.fromEntries(Object.entries(raw).map(([k, f]) => [k, (...a) => j(f(...a))]));

test('extraSteps: gmail/calendar done when connectors configured, else shows npm run go', () => {
  assert.equal(api.extraSteps({}, null)[0].state, 'optional');
  assert.equal(api.extraSteps({}, null)[0].command, 'npm run go');
  const done = api.extraSteps({ connectors: [{ name: 'mail', configured: true }, { name: 'agenda', configured: false }] }, null)[0];
  assert.equal(done.state, 'done'); assert.match(done.detail, /mail/); assert.ok(!/calendar/.test(done.detail));
  assert.equal(api.extraSteps({ connectors: [{ name: 'agenda', configured: true }] }, null)[0].state, 'done');
});

test('extraSteps: proactive step needs mode != off and Telegram running', () => {
  const tg = { telegram: { running: true } };
  assert.equal(api.extraSteps(tg, { mode: 'balanced' })[1].state, 'done');
  assert.equal(api.extraSteps(tg, { mode: 'off' })[1].state, 'optional');
  assert.equal(api.extraSteps({ telegram: { running: false } }, { mode: 'chatty' })[1].state, 'optional');
  assert.equal(api.extraSteps(tg, null)[1].state, 'optional');
  for (const g of [null, undefined, 'x', 5]) assert.equal(api.extraSteps(g, g).length, 2);
});

test('approval modes: none carries a warning, others do not; validation', () => {
  assert.match(api.modeInfo('none').warn, /Unrestricted/);
  assert.equal(api.modeInfo('sensitive').warn, ''); assert.equal(api.modeInfo('all').warn, '');
  assert.equal(api.modeInfo('bogus').warn, '');
  assert.ok(api.modeValid('none') && !api.modeValid('x') && !api.modeValid(undefined));
});

test('approvalList / approvalMode accept array or object and drop junk', () => {
  const l = api.approvalList({ pending: [{ id: 'a1', summary: 'Send mail\u0000 to bob', category: 'mail' }, { summary: 'no id' }, null], mode: 'all' });
  assert.equal(l.length, 1); assert.equal(l[0].id, 'a1'); assert.equal(l[0].summary, 'Send mail to bob');
  assert.equal(api.approvalList([{ id: 'z' }])[0].summary, 'An action needs your approval');
  assert.deepEqual(api.approvalList('x'), []);
  assert.equal(api.approvalMode({ mode: 'all' }, null), 'all');
  assert.equal(api.approvalMode({}, { approvals: { mode: 'none' } }), 'none');
  assert.equal(api.approvalMode({ mode: 'weird' }, null), null);
});

test('activity: merge dedupes, keeps newest first, caps; newestAt; kinds', () => {
  const a = { at: '2026-01-01T10:00:00Z', type: 'tool_started', tool: 'x', summary: 'Started "x"' };
  const b = { at: '2026-01-01T10:01:00Z', type: 'tool_failed', tool: 'x', summary: 'failed' };
  const m = api.mergeActivity([a], [b, a, null], 50);
  assert.deepEqual(m.map(x => x.type), ['tool_failed', 'tool_started']);
  assert.equal(api.mergeActivity([a], [b], 1).length, 1);
  assert.equal(api.newestAt([a, b]), b.at); assert.equal(api.newestAt([]), '');
  assert.equal(api.activityKind('tool_failed'), 'bad'); assert.equal(api.activityKind('tool_denied'), 'warn');
  assert.equal(api.activityKind('tool_completed'), 'ok'); assert.equal(api.activityKind('tool_started'), 'off');
});

test('ageText', () => {
  assert.equal(api.ageText(1000, 1500), 'Updated just now');
  assert.equal(api.ageText(1000, 11000), 'Updated 10 s ago');
  assert.equal(api.ageText(0, 120000), 'Updated 2 min ago');
  assert.equal(api.ageText(undefined, 5), 'Not updated yet');
});

test('proactiveLines: tolerant of missing pieces, hides finished goals', () => {
  const r = api.proactiveLines({ mode: 'balanced', quietHours: '23:00-07:00' }, { goals: [{ title: 'Ship', status: 'active' }, { title: 'Old', status: 'done' }] });
  assert.deepEqual(r.lines[0], ['Proactive mode', 'balanced']);
  assert.equal(r.openCount, 1); assert.equal(r.totalCount, 2); assert.equal(r.goals[0].title, 'Ship');
  const e = api.proactiveLines(null, null);
  assert.equal(e.haveGoals, false); assert.deepEqual(e.lines, []);
});

test('markup: cards exist, no inline script/style, no innerHTML, textContent-only rendering', () => {
  for (const id of ['live-card', 'live-img', 'live-pause', 'live-full', 'live-age', 'appr-card', 'appr-mode', 'appr-apply', 'appr-warn', 'act-card', 'pro-card', 'goals-list']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html) && !/\sstyle=/i.test(html) && !/\son\w+=/i.test(html));
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|eval\(/.test(src));
  assert.match(src, /URL\.revokeObjectURL/);
  assert.match(src, /\/api\/live\/screen/); assert.match(src, /\/api\/live\/activity/);
  assert.match(src, /\/api\/approvals\/resolve/); assert.match(src, /\/api\/settings\/approval-mode/);
  assert.match(css, /\.live-frame/);
});

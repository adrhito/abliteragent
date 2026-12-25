import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../src/public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../src/public/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/public/styles.css', import.meta.url), 'utf8');
const features = src.match(/\/\/ <features-pure>[\s\S]*?\/\/ <\/features-pure>/)?.[0];
const layout = src.match(/\/\/ <layout-pure>[\s\S]*?\/\/ <\/layout-pure>/)?.[0];
assert.ok(features && layout, 'pure blocks present');
const raw = vm.runInNewContext(`${features}\n${layout}\n;({ historyMessages, stampText, isBlackFrame, countText, tabValid, WIDE_PX })`);
const j = (v) => JSON.parse(JSON.stringify(v ?? null));

test('historyMessages: keeps valid user/assistant turns, drops junk, tolerates shapes', () => {
  const r = j(raw.historyMessages({ messages: [{ role: 'user', content: 'hi', at: 1 }, { role: 'assistant', content: 'yo', at: 2 }, { role: 'system', content: 'x' }, { role: 'user', content: '   ' }, null, 5, { role: 'user' }] }));
  assert.deepEqual(r.map((m) => m.role), ['user', 'assistant']);
  assert.deepEqual(j(raw.historyMessages(null)), []);
  assert.deepEqual(j(raw.historyMessages({ messages: 'no' })), []);
  assert.equal(raw.historyMessages({ messages: Array.from({ length: 300 }, () => ({ role: 'user', content: 'a' })) }).length, 200);
});

test('stampText: empty for junk, time-only today, date plus time otherwise', () => {
  assert.equal(raw.stampText('nope', Date.now()), '');
  assert.equal(raw.stampText(undefined, Date.now()), '');
  const now = new Date(2026, 5, 10, 15, 30).getTime();
  const today = raw.stampText(new Date(2026, 5, 10, 9, 5).getTime(), now);
  const before = raw.stampText(new Date(2026, 5, 8, 9, 5).getTime(), now);
  assert.ok(today && before && before.length > today.length);
});

test('isBlackFrame: only essentially all-black frames count', () => {
  const px = (n, rgb) => Uint8ClampedArray.from(Array.from({ length: n }, () => [...rgb, 255]).flat());
  assert.equal(raw.isBlackFrame(px(100, [0, 0, 0])), true);
  assert.equal(raw.isBlackFrame(px(100, [200, 200, 200])), false);
  const mixed = px(100, [0, 0, 0]); mixed.set([255, 255, 255, 255, 255, 255, 255, 255], 0);
  assert.equal(raw.isBlackFrame(mixed), false);
  assert.equal(raw.isBlackFrame(new Uint8ClampedArray(0)), false);
  assert.equal(raw.isBlackFrame(null), false);
});

test('countText and tabs', () => {
  assert.equal(raw.countText(0), ''); assert.equal(raw.countText(3), '3'); assert.equal(raw.countText(12), '9+');
  assert.ok(['chat', 'live', 'activity', 'status'].every(raw.tabValid) && !raw.tabValid('x'));
  assert.equal(raw.WIDE_PX, 1000);
});

const pos = (id) => html.indexOf(`id="${id}"`);
test('markup: chat first, side column panels, then collapsed settings with grouped headings', () => {
  assert.ok(pos('chat-pane') > 0 && pos('chat-pane') < pos('live-card') && pos('live-card') < pos('appr-card') && pos('appr-card') < pos('act-card') && pos('act-card') < pos('settings-toggle'));
  assert.match(html, /id="settings"[^>]*\shidden/);
  assert.match(html, /id="settings-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="settings"/);
  for (const h of ['Assistant', 'Channels', 'Accounts', 'Safety', 'Logs']) assert.match(html, new RegExp(`<h3[^>]*>${h}</h3>`));
  const settings = html.slice(pos('settings'));
  for (const id of ['model-h', 'models-h', 'rw-h', 'sg-h', 'sms-h', 'tg-h', 'auto-h', 'gauth-h', 'conn-h', 'rem-h', 'jobs-h', 'log-h', 'pro-h']) assert.ok(settings.includes(`id="${id}"`), id + ' lives in settings');
  for (const id of ['chat-input', 'chat-send', 'chat-chips', 'transcript', 'appr-banner', 'appr-count', 'live-idle', 'tabbar']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(pos('chat-chips') < pos('chat-input'), 'chips sit above the composer');
  assert.match(html, /Sandbox is idle\. It will show here when the assistant opens a browser or app\./);
  assert.equal((html.match(/data-tab="/g) || []).length, 5); // dash + four tabs
});

test('behaviour wiring: history, typing indicator, retry, Enter handling, canvas sampling, strict CSP', () => {
  assert.match(src, /\/api\/chat\/history/);
  assert.match(src, /'typing|\btyping\b/); assert.match(src, /btn-retry/);
  assert.match(src, /ev\.key === 'Enter' && !ev\.shiftKey/);
  assert.match(src, /getImageData/); assert.match(src, /catch \{ idle = false/);
  assert.ok(!/innerHTML|insertAdjacentHTML|eval\(/.test(src));
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html) && !/\sstyle=/i.test(html) && !/\son\w+=/i.test(html));
  assert.match(css, /min-width:1000px/); assert.match(css, /\.tabbar/); assert.match(css, /prefers-reduced-motion/);
  assert.ok(!/pair/i.test(src));
});

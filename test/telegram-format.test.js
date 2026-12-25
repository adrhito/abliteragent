import test from 'node:test';
import assert from 'node:assert/strict';
import { markdownToTelegramHtml as md, splitForTelegram, stripMarkdown } from '../src/telegram/format.js';

const balanced = html => {
  const stack = [];
  for (const m of html.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
    if (m[1]) { if (stack.pop() !== m[2]) return false; } else stack.push(m[2]);
  }
  return stack.length === 0;
};

const table = [
  ['**word**', '<b>word</b>'],
  ['__word__', '<b>word</b>'],
  ['*it* and _it_', '<i>it</i> and <i>it</i>'],
  ['snake_case_name and a_b', 'snake_case_name and a_b'],
  ['~~gone~~', '<s>gone</s>'],
  ['**bold *and italic* text**', '<b>bold <i>and italic</i> text</b>'],
  ['***both***', '<b><i>both</i></b>'],
  ['`x*y*z` and **`a*`**', '<code>x*y*z</code> and <b><code>a*</code></b>'],
  ['# Title\n## Sub', '<b>Title</b>\n<b>Sub</b>'],
  ['- a\n* b\n+ c', '• a\n• b\n• c'],
  ['1. one\n2) two', '1. one\n2. two'],
  ['> quoted\n> more', '<blockquote>quoted\nmore</blockquote>'],
  ['a\n---\nb', 'a\n\nb'],
  ['a\n\n\n\n\nb', 'a\n\nb'],
  ['[site](https://example.com/a?b=1&c=2)', '<a href="https://example.com/a?b=1&amp;c=2">site</a>'],
  ['[bad](javascript:alert(1))', '[bad](javascript:alert(1))'],
  ['[bad](ftp://x.y)', '[bad](ftp://x.y)'],
  ['a < b && c > d <script>', 'a &lt; b &amp;&amp; c &gt; d &lt;script&gt;'],
  ['2 * 3 * 4', '2 * 3 * 4'],
  ['**unclosed bold', '**unclosed bold'],
  ['one * odd', 'one * odd'],
  ['\\*literal\\*', '*literal*'],
  ['```js\nlet a = "<b>"; // **x**\n```', '<pre><code class="language-js">let a = "&lt;b&gt;"; // **x**</code></pre>'],
  ['```\nplain & code\n```', '<pre>plain &amp; code</pre>'],
  ['```\nnever closed', '<pre>never closed</pre>'],
];
for (const [input, expected] of table) {
  test(`format: ${JSON.stringify(input).slice(0, 50)}`, () => {
    const html = md(input);
    assert.equal(html, expected);
    assert.ok(balanced(html), html);
  });
}

test('format: hostile and random inputs always give balanced tags with no raw angle brackets from the source', () => {
  const pieces = ['**', '*', '_', '__', '`', '```', '~~', '[a](https://x.y)', '[', ']', '(', ')', '<b>', '</i>', '&', '\n', '> ', '# ', '- ', ' ', 'w', 'snake_case'];
  let seed = 7;
  const rand = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let i = 0; i < 400; i++) {
    const text = Array.from({ length: 1 + rand(25) }, () => pieces[rand(pieces.length)]).join('');
    const html = md(text);
    assert.ok(balanced(html), `${JSON.stringify(text)} -> ${html}`);
    assert.ok(!/<(?!\/?(b|i|u|s|code|pre|a|blockquote)[ >])/.test(html), html);
  }
});

test('stripMarkdown leaves no markup symbols', () => {
  assert.equal(stripMarkdown('# Hi\n**bold** and _it_ and `code`\n- item\n[l](https://a.b)'), 'Hi\nbold and it and code\n• item\nl (https://a.b)');
  assert.equal(stripMarkdown('a < b'), 'a < b');
});

test('split: short text is one chunk; long text splits on paragraphs, balanced, within the limit', () => {
  assert.deepEqual(splitForTelegram('<b>x</b>'), ['<b>x</b>']);
  const long = md(Array.from({ length: 80 }, (_, i) => `**para ${i}** ${'word '.repeat(50)}`).join('\n\n'));
  const chunks = splitForTelegram(long, 4096);
  assert.ok(chunks.length > 3);
  for (const c of chunks) { assert.ok(c.length <= 4096); assert.ok(balanced(c)); }
  assert.equal(stripMarkdown(chunks.join('\n')).replace(/\s+/g, ' ').length > 0, true);
  // every paragraph survives intact
  const joined = chunks.join('\n');
  for (let i = 0; i < 80; i++) assert.ok(joined.includes(`<b>para ${i}</b>`));
});

test('split: a code block longer than the limit is re-opened in each chunk', () => {
  const html = md(`\`\`\`py\n${'print("hello")\n'.repeat(800)}\`\`\``);
  const chunks = splitForTelegram(html, 4096);
  assert.ok(chunks.length >= 3);
  for (const c of chunks) {
    assert.ok(c.length <= 4096);
    assert.ok(balanced(c));
    assert.ok(c.startsWith('<pre><code class="language-py">') && c.endsWith('</code></pre>'));
  }
});

test('split: one unbroken run is cut without splitting entities or surrogate pairs', () => {
  const html = md('😀&'.repeat(5000));
  const chunks = splitForTelegram(html, 4096);
  for (const c of chunks) {
    assert.ok(c.length <= 4096);
    assert.ok(!/[\ud800-\udbff]$/.test(c) && !/^[\udc00-\udfff]/.test(c));
    assert.ok(!/&[a-z#0-9]*$/.test(c) && !/^[a-z#0-9]*;/.test(c));
  }
});

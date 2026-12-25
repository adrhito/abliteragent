// Markdown (as small models write it) -> Telegram's HTML subset, plus tag-aware splitting and a plain-text fallback.
// Everything that is not recognised markup is HTML-escaped; output tags are always balanced because it is built recursively.
const MAX_INLINE_DEPTH = 6;

export function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
const escapeAttr = value => escapeHtml(value).replace(/"/g, '&quot;');

const isSpace = ch => ch === undefined || ch === '' || /\s/.test(ch);
const isWord = ch => ch !== undefined && ch !== '' && /[\p{L}\p{N}]/u.test(ch);
const ESCAPABLE = new Set('\\`*_{}[]()#+-.!~>|'.split(''));
const LINK_AT = /^\[([^\]\n]+)\]\((https?:\/\/[^\s()<>]+(?:\([^\s()<>]*\)[^\s()<>]*)*)\)/i;

// Index of the closing delimiter for an emphasis run opened at `from` (just after the opener), or -1.
function findClose(s, from, delim) {
  const single = delim.length === 1;
  for (let j = from; j < s.length; j++) {
    const ch = s[j];
    if (ch === '\\') { j++; continue; }
    if (ch === '`') { // skip a code span, if it closes
      let n = 1; while (s[j + n] === '`') n++;
      const close = s.indexOf('`'.repeat(n), j + n);
      if (close >= 0) j = close + n - 1;
      else j += n - 1;
      continue;
    }
    if (!s.startsWith(delim, j)) continue;
    if (single && s[j + 1] === delim) { // part of a ** / __ run: skip the whole run
      let n = 0; while (s[j + n] === delim) n++;
      j += n - 1;
      continue;
    }
    if (j === from) continue; // empty content
    if (isSpace(s[j - 1])) continue; // closer must hug the text
    if (delim[0] === '_' && isWord(s[j + delim.length])) continue; // snake_case, intraword underscores
    return j;
  }
  return -1;
}

function inline(s, depth = 0, inLink = false) {
  let out = '';
  let i = 0;
  const wrap = (tag, delim, extraOpen) => {
    const close = findClose(s, i + delim.length, delim);
    if (close < 0) return false;
    const inner = s.slice(i + delim.length, close);
    out += `<${tag}>${inline(inner, depth + 1, inLink)}</${tag}>`;
    i = close + delim.length;
    void extraOpen;
    return true;
  };
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && ESCAPABLE.has(s[i + 1])) { out += escapeHtml(s[i + 1]); i += 2; continue; }
    if (ch === '`') {
      let n = 1; while (s[i + n] === '`') n++;
      const close = s.indexOf('`'.repeat(n), i + n);
      if (close > i + n) {
        let code = s.slice(i + n, close);
        if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ')) code = code.slice(1, -1);
        out += `<code>${escapeHtml(code)}</code>`;
        i = close + n;
        continue;
      }
      out += '`'.repeat(n); i += n; continue;
    }
    if (depth < MAX_INLINE_DEPTH) {
      if (ch === '[' && !inLink) {
        const m = LINK_AT.exec(s.slice(i));
        if (m) {
          out += `<a href="${escapeAttr(m[2])}">${inline(m[1], depth + 1, true)}</a>`;
          i += m[0].length;
          continue;
        }
      }
      if (s.startsWith('***', i) && !isSpace(s[i + 3])) {
        const close = findClose(s, i + 3, '***');
        if (close >= 0) { out += `<b><i>${inline(s.slice(i + 3, close), depth + 1, inLink)}</i></b>`; i = close + 3; continue; }
      }
      if (s.startsWith('**', i) && !isSpace(s[i + 2]) && wrap('b', '**')) continue;
      if (s.startsWith('__', i) && !isSpace(s[i + 2]) && !isWord(s[i - 1]) && wrap('b', '__')) continue;
      if (s.startsWith('~~', i) && !isSpace(s[i + 2]) && wrap('s', '~~')) continue;
      if (ch === '*' && s[i + 1] !== '*' && !isSpace(s[i + 1]) && wrap('i', '*')) continue;
      if (ch === '_' && s[i + 1] !== '_' && !isSpace(s[i + 1]) && !isWord(s[i - 1]) && wrap('i', '_')) continue;
    }
    out += escapeHtml(ch);
    i += 1;
  }
  return out;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^\n]*$/;
const HEADER = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const HRULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;

export function markdownToTelegramHtml(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1][0];
      const lang = fence[2].replace(/[^\w+#.-]/g, '').slice(0, 30);
      const body = [];
      n++;
      while (n < lines.length && !new RegExp(`^\\s{0,3}${mark}{${fence[1].length},}\\s*$`).test(lines[n])) body.push(lines[n++]);
      const code = escapeHtml(body.join('\n'));
      out.push(lang ? `<pre><code class="language-${lang}">${code}</code></pre>` : `<pre>${code}</pre>`);
      continue;
    }
    if (HRULE.test(line)) { out.push(''); continue; } // text-message feel: a rule is just a paragraph break
    const header = HEADER.exec(line);
    if (header) { out.push(header[1] ? `<b>${inline(header[1])}</b>` : ''); continue; }
    if (QUOTE.test(line)) {
      const quoted = [];
      while (n < lines.length && QUOTE.test(lines[n])) quoted.push(inline(QUOTE.exec(lines[n++])[1]));
      n--;
      out.push(`<blockquote>${quoted.join('\n')}</blockquote>`);
      continue;
    }
    const bullet = BULLET.exec(line);
    if (bullet) { out.push(`${indent(bullet[1])}• ${inline(bullet[2])}`); continue; }
    const ordered = ORDERED.exec(line);
    if (ordered) { out.push(`${indent(ordered[1])}${ordered[2]}. ${inline(ordered[3])}`); continue; }
    out.push(inline(line));
  }
  // Keep it message-like: never more than one blank line in a row (code blocks are untouched, they are single entries).
  const tidy = [];
  for (const line of out) { if (line === '' && (tidy.length === 0 || tidy.at(-1) === '')) continue; tidy.push(line); }
  while (tidy.at(-1) === '') tidy.pop();
  return tidy.join('\n');
}
const indent = ws => ' '.repeat(Math.min(Math.floor(ws.replace(/\t/g, '  ').length / 2) * 2, 8));

export function htmlToPlain(html) {
  return String(html ?? '')
    .replace(/<a href="([^"]*)">([\s\S]*?)<\/a>/g, (all, href, label) => {
      const url = href.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      return label.replace(/<[^>]+>/g, '') === url ? url : `${label} (${url})`;
    })
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// Plain text with no markdown symbols (SMS, and fallback when Telegram rejects entities).
export function stripMarkdown(text) {
  return htmlToPlain(markdownToTelegramHtml(text)).replace(/\n{3,}/g, '\n\n').trim();
}

// ---- splitting ------------------------------------------------------------------------------

function atomize(html) {
  const atoms = [];
  const re = /<\/?[a-z][^>]*>|&(?:[a-z]+|#\d+);|\n| |[^<&\n ]+|[<&]/gi;
  let m;
  while ((m = re.exec(html))) {
    const piece = m[0];
    if (piece.length > 1000 && !piece.startsWith('<')) { // a huge unbroken run: cut it, never inside a surrogate pair
      for (let at = 0; at < piece.length;) {
        let end = Math.min(at + 1000, piece.length);
        const code = piece.charCodeAt(end - 1);
        if (end < piece.length && code >= 0xd800 && code <= 0xdbff) end--;
        atoms.push(piece.slice(at, end));
        at = end;
      }
    } else atoms.push(piece);
  }
  return atoms;
}

// Split balanced Telegram HTML into chunks of at most `limit` characters. Tags open at a cut are closed there and
// re-opened at the start of the next chunk. Prefers paragraph, then line, then word boundaries.
export function splitForTelegram(html, limit = 4096) {
  const source = String(html ?? '');
  if (source.length <= limit) return source.trim() ? [source.trim()] : [];
  const chunks = [];
  const closeAll = st => st.slice().reverse().map(t => `</${t.name}>`).join('');
  const closerLen = st => st.reduce((sum, t) => sum + t.name.length + 3, 0);
  let prefix = '';
  let items = []; // { text, stackAfter }
  let stack = [];
  let len = 0;

  const apply = (text, st) => {
    const tag = /^<(\/?)([a-z][a-z0-9-]*)[^>]*>$/i.exec(text);
    if (!tag) return st;
    const name = tag[2].toLowerCase();
    if (!tag[1]) return [...st, { open: text, name }];
    const at = st.map(t => t.name).lastIndexOf(name);
    return at >= 0 ? st.slice(0, at) : st;
  };
  const chooseCut = () => {
    const min = Math.floor(limit * 0.3);
    let size = prefix.length;
    const sizes = items.map(i => (size += i.text.length));
    const fits = k => sizes[k] >= min;
    for (let k = items.length - 1; k > 0; k--) if (fits(k) && items[k].text === '\n' && items[k - 1].text === '\n') return k + 1;
    for (let k = items.length - 1; k >= 0; k--) if (fits(k) && items[k].text === '\n') return k + 1;
    for (let k = items.length - 1; k >= 0; k--) if (fits(k) && items[k].text === ' ') return k + 1;
    return items.length;
  };
  const flush = count => {
    const head = items.slice(0, count);
    const tail = items.slice(count);
    const endStack = head.length ? head.at(-1).stackAfter : stack;
    const body = head.map(i => i.text).join('').replace(/\s+$/, '');
    if (body.replace(/<[^>]+>|\s+/g, '')) chunks.push(`${prefix}${body}${closeAll(endStack)}`);
    prefix = endStack.map(t => t.open).join('');
    items = [];
    stack = endStack;
    len = prefix.length;
    let skipLead = true;
    for (const item of tail) {
      if (skipLead && (item.text === '\n' || item.text === ' ')) continue; // no leading whitespace on the next chunk
      skipLead = false;
      add(item.text);
    }
  };
  function add(text) {
    const next = apply(text, stack);
    if (items.length && len + text.length + closerLen(next) > limit) {
      flush(chooseCut());
      add(text);
      return;
    }
    stack = next;
    len += text.length;
    items.push({ text, stackAfter: next });
  }

  for (const atom of atomize(source)) add(atom);
  if (items.length) flush(items.length);
  return chunks;
}

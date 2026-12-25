// Different models format differently. Chat replies are brought to the same plain texting style whatever model wrote them.
// Only presentation changes: no sentence with content is removed, and anything with a code block is left alone.
import { stripMarkdown } from './telegram/format.js';

const OPENER = /^(?:sure thing|sure|certainly|of course|absolutely|great question|okay, here(?:'s| is)[^:\n]*)[!,.:]\s+/i;
const CLOSER = /(?:^|(?<=[.!?])\s+)(?:let me know if[^.!?\n]*|feel free to (?:ask|reach out|let me know)[^.!?\n]*|(?:i )?hope (?:this|that) helps[^.!?\n]*|is there anything else[^.!?\n]*|anything else i can[^.!?\n]*)[.!?]*\s*$/i;

export function houseStyle(reply) {
  const text = String(reply ?? '');
  if (!text.trim() || text.includes('```')) return text;
  // Paths, sums and code-like names use the same marks as markdown; leave those replies alone.
  const plain = /__\w+__\.|\*\*\/|\d\*\d|\\\.|\/_\w/.test(text) ? text : stripMarkdown(text);
  const opened = plain.replace(OPENER, '');
  const out = opened.replace(CLOSER, '').trim();
  if (!out) return text;
  return opened === plain ? out : out.charAt(0).toUpperCase() + out.slice(1);
}

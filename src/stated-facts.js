// "my gym is Anytime on Main" is saved in code, so remembering it does not depend on a small model choosing the memory tool.
const SECRET = /pass(?:word|code|phrase)?\b|\bpwd\b|\bpw\b|\bpin\b|secret|token|api ?key|(?:credit|debit|bank) card|card (?:number|is)|\bcvv\b|\bssn\b|social(?: security|\s+is)|account number|routing|seed phrase|recovery (?:code|phrase|key)|(?:door|gate|alarm|security|verification|unlock) code|\bcombo\b|combination|\biban\b|\blog ?in is\b|\b(?:\d[ -]?){13,19}\b|\b\d{3}-\d{2}-\d{4}\b/i;
export const looksSecret = text => SECRET.test(String(text ?? ''));
// Labels the channel adds in front of the owner's own words.
const LABEL = /^(?:\(Replying to this earlier message: "[\s\S]*?"\)\n|\(voice note\)\s+)+/;

export function statedFacts(text) {
  const t = String(text ?? '').replace(LABEL, '').trim();
  if (!t || t.length > 400 || t.includes('?') || t.startsWith('/') || t.startsWith('(')) return [];
  const facts = [];
  for (const part of t.split(/\s*(?:[.;!]\s+|,?\s+and\s+(?=my\s))\s*/i)) {
    const m = /^(?:(?:hey|hi|so|also|btw|fyi|ok|okay)[,\s]+)*my\s+((?:[a-z']+\s){0,2}[a-z']+?)(?:'s|\s+is)\s+(.{2,200}?)[.!]*$/i.exec(part.trim());
    if (!m || SECRET.test(part)) continue;
    const what = m[1].toLowerCase(), value = m[2].trim().replace(/^(?:now|actually|changed to)\s+/i, '');
    // Passing moods and complaints are not facts to keep.
    if (/^(?:not|so|too|being|getting|going|broken|acting|killing|really|very|a |an |closed|dead|down|off\b|gone|annoying|out\b|slow|late\b|sick|busy|tired|ruined|full\b)/i.test(value)) continue;
    facts.push({ key: what === 'name' ? 'owner_name' : `my_${what.replace(/[^a-z]+/g, '_')}`.slice(0, 60), value: value.slice(0, 200) });
  }
  return facts;
}

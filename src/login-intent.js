// Sites whose names are several words.
const MULTIWORD = [[/\bbank of america\b/i, 'bankofamerica'], [/\b(?:the )?new york times\b/i, 'nytimes'], [/\bwells fargo\b/i, 'wellsfargo'], [/\bcapital one\b/i, 'capitalone'], [/\bamerican express\b/i, 'americanexpress'], [/\bbest buy\b/i, 'bestbuy'], [/\bhome depot\b/i, 'homedepot'], [/\bfacebook messenger\b/i, 'facebook'], [/\bamazon prime(?: video)?\b/i, 'amazon'], [/\byoutube (?:tv|music)\b/i, 'youtube'], [/\bdisney ?(?:\+|plus\b)/i, 'disneyplus'], [/\bhbo max\b/i, 'max'], [/\bchase bank\b/i, 'chase']];
// Words around the request that are not part of the site's name.
const tidy = s => s.replace(/\s+(?:on (?:your|the) (?:computer|browser)|real quick|quickly|pls|plz)(?=\s*(?:[.!?,]|and\b|then\b|$))/gi, '').replace(/\bthe\s+([a-z0-9.+-]+)\s+(?:web ?site|site|app)\b/i, '$1');
// "log into netflix", "sign in to my bank and check my balance": split into the site and an optional follow-up task.
const LEAD = /^(?:(?:hey|ok|okay|yo)[,\s]+)?(?:(?:can|could|will|would) (?:you|u)\s+|i\s+(?:want|need)\s+(?:you\s+)?to\s+|please\s+|pls\s+|go\s+(?:ahead and\s+)?)*/i;
// "go on linkedin and log in", "open amazon and sign in"
const OPEN = /^(?:(?:open|go on|go to|on)\s+)([a-z0-9][a-z0-9./-]*)\s+and\s+(?:log|sign) ?(?:me )?in(?:\s*(?:,|and|then)\s+(.{3,120}?))?\s*[.!?]?$/i;
const RE = /^(?:log ?(?:me\s+)?(?:back\s+)?in(?:to)?|sign ?(?:me\s+)?(?:back\s+)?in(?:to)?|login|(?:get into|access)(?=\s+my\b))(?:\s+(?:to|into|on|at))?\s+(?:my\s+)?([a-z0-9][a-z0-9./-]*)(?:\s+(?:account|again|now|please|for me))*(?:\s*(?:,|and|then)\s+(.{3,120}?))?\s*[.!?]?$/i;
const NOT_A_SITE = /^(account|accounts|profile|website|site|app|phone|computer|my|me|in|it|that|this|them|there|here|again|now|back|gmail|google|mail|email|inbox|calendar)$/i; // mail and calendar have their own flow
export function parseLoginIntent(text) {
  const t = String(text ?? '').trim();
  if (!t || t.startsWith('/') || t.length > 160) return null;
  // A message carrying a password is handled by the vault flow, never as a task for the model.
  if (/\b(?:pass(?:word)?|pwd|pw)\b/i.test(t)) return null;
  const rest = tidy(MULTIWORD.reduce((s, [re, name]) => s.replace(re, name), t.replace(LEAD, '')));
  // "check my linkedin notifications" means: sign in there, then look.
  const look = /^(?:check|show me|see|read)\s+(?:my\s+)?(linkedin|instagram|facebook|twitter|reddit|discord|github|tiktok|twitch|canvas|handshake|pinterest|slack)\s+(notifications|messages|dms|inbox|feed)\s*[.!?]?$/i.exec(rest);
  if (look) return { site: look[1], task: `check my ${look[2].toLowerCase()}` };
  const m = OPEN.exec(rest) ?? RE.exec(rest);
  if (!m || NOT_A_SITE.test(m[1])) return null;
  return { site: m[1], task: (m[2] ?? '').replace(/^then\s+/i, '').trim() };
}

// Writing email from chat: who it goes to, what it should say, and the follow-ups ("make it shorter", "send it", "email him again").
// Addresses come from the owner or their mail, never from the model.

const ADDR = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const LEAD = /^(?:(?:no+|nah|ok(?:ay)?|hey|yo|so|and|also|now|then|actually)[,.!]?\s+|(?:can|could|will|would)\s+(?:you|u)\s+|please\s+|pls\s+|i\s+(?:want|need)\s+(?:you\s+)?to\s+|i'?d\s+like\s+(?:you\s+)?to\s+|go\s+(?:ahead\s+and\s+)?)+/i;
const VERB = /^(?:(?:write|send|draft|compose|shoot)\s+(?:(?:an?|the|another)\s+)?(?:(?:new|quick|short|long)\s+)?(?:e-?mail|mail)\s+to\s+|(?:write|send|draft|compose|shoot)\s+(him|her|them)\s+(?:(?:an?|another)\s+)?(?:e-?mail|mail)\b\s*|e-?mail\s+)/i;
const PRONOUN = /^(?:him|her|them|that person|the same (?:person|guy|one))$/i;
const STOP = /^(?:i|i'm|i'll|im|is|are|was|this|at|back|will|would|can|you|we|they|it|that|saying|says|about|a|an|the|with|again|telling|asking|and|to|which|for|how|if|why|what|when|some|something|please|now|too)$/i;
const SAYS = /^(?:(?:that|which)\s+(?:just\s+)?(?:says?|reads?)|(?:just\s+)?saying|and\s+(?:just\s+)?say|with\s+(?:the\s+)?(?:message|body|text))\s*:?\s+([\s\S]+)$/i;

const clean = s => String(s ?? '').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').replace(/[.!]+$/, '').trim();
export const subjectFor = body => { const line = String(body).split('\n')[0].trim(); return line.length <= 60 ? line : `${line.slice(0, 57).replace(/\s+\S*$/, '')}...`; };

// What to write, from the words after the recipient: exact text, a description for the model to write, or nothing yet.
export function contentFrom(rest) {
  const t = String(rest ?? '').trim().replace(/^[,:-]\s*/, '');
  if (!t || /^(?:again|too|now|please)[.!?]*$/i.test(t)) return { kind: 'none' };
  const exact = SAYS.exec(t)?.[1];
  if (exact) return { kind: 'literal', body: clean(exact) };
  if (/^["“][\s\S]+["”]$/.test(t)) return { kind: 'literal', body: clean(t) };
  return { kind: 'compose', instruction: t };
}

export function parseMailRequest(text, { testContact = '' } = {}) {
  const t = String(text ?? '').trim();
  if (!t || t.startsWith('/') || t.length > 1500) return null;
  if (/^(?:please\s+)?(?:send|write|shoot)\s+(?:me\s+)?(?:an?\s+)?test\s+(?:e-?mail|mail|message)\s*[.!]?$/i.test(t)) return testContact ? { recipient: testContact, content: { kind: 'literal', body: 'test' } } : { needsContact: true };
  // "shoot Sam an email about lunch" puts the name before the word email.
  const s = t.replace(LEAD, '').replace(/[?]+$/, '').replace(/^(?:send|shoot|write)\s+(?!(?:an?|the|another|him|her|them|me|my)\b)([\p{L}.'-]+(?:\s+[\p{L}.'-]+)?)\s+an?\s+(?:(?:quick|short|long)\s+)?(?:e-?mail|message)\b/iu, 'email $1');
  const m = VERB.exec(s);
  if (!m) return null;
  let rest = s.slice(m[0].length).trim();
  if (m[1]) return { pronoun: true, content: contentFrom(rest) };
  const pronoun = /^(him|her|them|that person|the same (?:person|guy|one))\b\s*/i.exec(rest);
  if (pronoun) return { pronoun: true, content: contentFrom(rest.slice(pronoun[0].length)) };
  const words = rest.split(/\s+/);
  const name = [];
  if (ADDR.test(clean(words[0] ?? ''))) name.push(clean(words[0]));
  else for (const w of words) {
    if (name.length >= 3 || STOP.test(w.replace(/[,.:!]+$/, '')) || !/^[\p{L}][\p{L}.'-]*[,:]?$/u.test(w)) break;
    name.push(w.replace(/[,:]+$/, ''));
    if (/[,:]$/.test(w)) break;
  }
  const recipient = name.join(' ');
  if (!recipient || /^(?:me|my|us|it|this)\b/i.test(recipient) || PRONOUN.test(recipient)) return null;
  rest = rest.replace(new RegExp(`^(?:\\S+\\s*){${name.length}}`), '');
  if (/^(?:and|&)\s+(?:\S+@\S+|\p{Lu}[\p{L}'-]+)/u.test(rest)) return { multiple: true };
  return { recipient, content: contentFrom(rest) };
}

// While a draft is open: confirm it, drop it, or change it. Anything else is an ordinary message.
export function parseDraftReply(text) {
  const t = String(text ?? '').trim();
  if (!t || t.startsWith('/') || t.length > 600) return null;
  if (/^(?:(?:yes|yeah|yep|ok(?:ay)?|sure)[,.!]?\s*)?(?:send(?:\s+(?:it|that|this))?|go(?:\s+ahead)?|ship it|yes|yeah|yep|looks good|perfect)[.!]*$/i.test(t)) return { kind: 'send' };
  if (/^(?:(?:actually|no|nah|ok(?:ay)?)[,.!]?\s+)?(?:no|nah|cancel(?: (?:it|that|the (?:e-?mail|draft)))?|stop|never ?mind|don'?t send(?: (?:it|that|the e-?mail))?|scrap (?:it|that|the (?:e-?mail|draft))|forget (?:it|that|the (?:e-?mail|draft)))[.!]*$/i.test(t)) return { kind: 'drop' };
  // Reminders, lists and the calendar are other things, even when they start with "add" or "remove".
  if (/\b(?:remind(?:er)?s?|list|calendar|alarm)\b/i.test(t) && !/\b(?:e-?mail|draft|poem|message|paragraph)\b/i.test(t)) return null;
  // A question is a question, not a correction.
  if (/\?$/.test(t) && !/^(?:can|could|will|would) (?:you|u)\b/i.test(t)) return null;
  const rest = t.replace(/^(?:(?:no+(?!\s+more\b)|nah|nope|ok(?:ay)?|also|and|actually|wait)[,.!]?\s+)+/i, '');
  // "No, it should be about him, not me. Change that"
  if (/\b(?:it|this|that|the (?:e-?mail|poem|message|draft|paragraph|subject)) (?:should|needs? to|has to|must)\b(?!\s+be\s+(?:fine|ok(?:ay)?|good|all right|alright)\b)|\bchange (?:that|it|this)\b|\bshould (?:be(?!\s+(?:fine|ok(?:ay)?|good|all right|alright)\b)|say|sound)\b/i.test(rest)) return { kind: 'revise', instruction: t };
  if (/^(?:please\s+|can you\s+)?(?:make (?:it|that)|change|rewrite|redo|shorten|lengthen|add|remove|take out|mention|include|try again|shorter|longer|funnier|more|less|instead)\b/i.test(rest)) return { kind: 'revise', instruction: t };
  return null;
}

const split = h => String(h ?? '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(s => s.trim()).filter(Boolean);
function entry(s) {
  const m = /^(.*?)\s*<([^>]+)>\s*$/.exec(s);
  const addr = (m ? m[2] : s).trim().toLowerCase();
  return { name: (m ? m[1] : '').replace(/["']/g, '').trim().toLowerCase(), addr };
}

// Pick the address whose display name carries every word of the name, preferring the one seen most often.
export function addressFromMessages(name, msgs) {
  const tokens = String(name).toLowerCase().split(/\s+/).filter(w => w.length > 1);
  if (!tokens.length) return null;
  const counts = new Map();
  for (const msg of msgs ?? []) for (const h of [msg.from, msg.to]) for (const part of split(h)) {
    const e = entry(part);
    if (!ADDR.test(e.addr)) continue;
    const hay = `${e.name} ${e.addr.split('@')[0].replace(/[._-]/g, ' ')}`;
    if (tokens.every(w => hay.includes(w))) counts.set(e.addr, (counts.get(e.addr) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

export async function resolveRecipient(recipient, mail) {
  if (ADDR.test(recipient)) return { address: recipient };
  const words = recipient.split(/\s+/).filter(w => /^[\p{L}][\p{L}.'-]{1,}$/u.test(w));
  if (!words.length) return { error: `I need an email address for ${recipient}.` };
  const q = words.map(w => `(from:${w} OR to:${w})`).join(' ');
  let msgs;
  try { msgs = await mail.search({ query: q, limit: 20 }); } catch (e) { return { error: `I could not search your mail for ${recipient} (${String(e?.message ?? e).slice(0, 80)}).` }; }
  const address = addressFromMessages(words.join(' '), msgs);
  return address ? { address } : { error: `I could not find an address for ${recipient} in your mail. Send me their email address and I will use it.` };
}

// A small model reads "about how he is late" as the sender being late. The recipient is addressed as "you" before it sees it.
const IRREGULAR = { is: 'are', was: 'were', has: 'have', does: 'do', goes: 'go' };
const bare = verb => IRREGULAR[verb.toLowerCase()] ?? (/(?:ss|x|ch|sh)es$/i.test(verb) ? verb.slice(0, -2) : /[^aeiou]ies$/i.test(verb) ? `${verb.slice(0, -3)}y` : /[^s]s$/i.test(verb) ? verb.slice(0, -1) : verb);
export function toRecipient(instruction) {
  return String(instruction)
    .replace(/\b(?:he|she)(?:'|’)s\b/gi, 'you are')
    .replace(/\b(?:he|she)\s+((?:always |never |still |just |really |also )?)([a-z]+)\b/gi, (_, adverb, verb) => `you ${adverb}${bare(verb)}`)
    .replace(/\b(?:he|she)\b/gi, 'you')
    .replace(/\bhim\b/gi, 'you')
    .replace(/\bhis\b/gi, 'your')
    .replace(/\bher\b(?=\s+(?!(?:that|about|to|and|for|if|when|how|why|i|tomorrow|today|tonight|again|soon|later|on|at|this|next|there|then)\b)[a-z])/gi, 'your')
    .replace(/\bher\b/gi, 'you');
}

// The conversation about one email. `write` asks the local model for text; `send` goes through the normal approval path.
export function createMailComposer({ mail, write, send, say, store, now = Date.now, later = fn => fn(), testContact = '' }) {
  let draft = null; // { recipient, address, subject, body, instruction, stage: 'body' | 'ready', at }
  let last = null;  // { recipient, address }
  const TTL = 30 * 60 * 1000;
  const saved = async key => { try { return JSON.parse(await store?.getMemory?.(key)); } catch { return null; } };
  const keep = async (key, value) => { try { await store?.setMemory?.(key, JSON.stringify(value)); } catch { /* memory is best effort */ } };
  // Someone written to before needs no mail search.
  const contactKey = name => `contact_${name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').slice(0, 80)}`;
  const remember = async who => { last = who; await keep('last_email_contact', who); await keep(contactKey(who.recipient), who.address); };
  const lastContact = async () => last ?? await saved('last_email_contact');
  // The open draft is saved too, so a restart does not lose it.
  const persist = () => keep('mail_draft', draft);
  let restored = false;
  const restore = async () => { if (restored) return; restored = true; draft ??= await saved('mail_draft'); if (draft?.stage === 'writing') draft.stage = draft.body ? 'ready' : 'body'; };

  async function compose(instruction, previous) {
    const out = await write(`Write an email for the owner. Reply with "Subject: ..." on the first line, then a blank line, then only the email body. No notes before or after. Do not invent facts, names, dates or addresses. "I" and "me" are the sender; "you" is the recipient. Keep it short unless asked otherwise.\n\nRecipient: ${draft.recipient}\n${previous ? `Current draft:\n${previous}\n\nChange it like this: ${toRecipient(instruction)}` : `What the email should say: ${toRecipient(instruction)}`}`);
    const m = /^\s*(?:\*\*)?subject(?:\*\*)?\s*:\s*(.+?)\s*\n+([\s\S]+)$/i.exec(String(out ?? '').trim());
    // Models sign off with "[Your Name]". Use the owner's name, or drop the line: a placeholder must never be sent.
    const owner = await store?.getMemory?.('owner_name').catch(() => null);
    const body = (m ? m[2] : String(out ?? '')).replace(/\[(?:your|my|sender(?:'s)?)\s*(?:full\s+|first\s+)?name\]/gi, owner || '')
      .replace(/\n+\s*(?:best(?: regards)?|regards|sincerely|cheers|thanks|warmly),?[ \t]*\n?\s*$/i, owner ? '$&' : '').replace(/\n+\s*(?:best(?: regards)?|regards|sincerely|cheers|thanks|warmly),?[ \t]*\n\s*(?:he|she|you|him)\s*$/i, '').trim();
    if (!body) throw new Error('the model wrote nothing');
    return { subject: subjectFor(m ? m[1].replace(/\*/g, '') : body), body };
  }
  async function deliver() {
    const d = draft; draft = null; await persist();
    const out = await send({ to: d.address, subject: d.subject, body: d.body });
    if (out?.sent) { await say(`Sent "${d.subject}" to ${d.address}.`); return; }
    await say(`I did not send it: ${String(out?.error ?? out?.reason ?? 'it was not approved').slice(0, 140)}`);
    if (draft) return; // a newer email was started meanwhile; do not put the old one back over it
    draft = { ...d, at: now() }; // keep it, so "send it" can try again
    await persist();
  }
  async function fill(content, previous) {
    if (content.kind === 'none') { draft.stage = 'body'; await persist(); await say(`What should the email to ${draft.recipient} say?`); return; }
    if (content.kind === 'literal') { Object.assign(draft, { body: content.body, subject: subjectFor(content.body), stage: 'ready' }); await deliver(); return; }
    // Writing takes a while. The draft can be dropped or replaced meanwhile, so only the one being written is updated.
    const d = draft; d.stage = 'writing';
    let written;
    try {
      written = await compose(content.instruction, previous);
      // Corrections sent while it was being written are applied before it is shown.
      while (d.pending && draft === d) { const change = d.pending; d.pending = ''; written = await compose(change, `Subject: ${written.subject}\n\n${written.body}`); }
    }
    catch (e) { if (draft !== d) return; d.stage = previous ? 'ready' : 'body'; await persist(); await say(`I could not write it: ${String(e?.message ?? e).slice(0, 100)}`); return; }
    if (draft !== d) return;
    Object.assign(d, written, { stage: 'ready' });
    await persist();
    await say(`To ${d.address}\nSubject: ${d.subject}\n\n${d.body}\n\nSay "send it", or tell me what to change.`);
  }

  async function start(request) {
    let who = request.recipient;
    let address = null;
    if (request.pronoun) {
      const previous = await lastContact();
      if (!previous?.address) { await say('Who should it go to?'); return; }
      who = previous.recipient; address = previous.address;
    }
    address ??= await saved(contactKey(who));
    if (!address) {
      const found = await resolveRecipient(who, mail());
      if (found.error) { await say(found.error); return; }
      address = found.address;
    }
    await remember({ recipient: who, address });
    draft = { recipient: who, address, subject: '', body: '', stage: 'body', at: now() };
    if (request.content.kind === 'compose') await say('Writing it now.');
    await fill(request.content);
  }

  async function handle(text) {
    if (!mail()?.configured) return null;
    await restore();
    if (draft && now() - draft.at > TTL) draft = null;
    const request = parseMailRequest(text, { testContact });
    if (request?.needsContact) return { handled: true, reply: 'Who should the test go to? For example: email sam@example.com that says test.', deleteInbound: false };
    if (request?.multiple) return { handled: true, reply: 'I can send to one person at a time. Who first?', deleteInbound: false };
    if (request) {
      // A new email replaces the open one, so a later "send it" can never send the old one by mistake.
      draft = null; await persist();
      later(() => start(request));
      return { handled: true, reply: request.pronoun ? 'On it.' : `Okay, finding ${request.recipient}'s address.`, deleteInbound: false };
    }
    if (!draft) return null;
    draft.at = now();
    const redirect = /^(?:(?:actually|no|wait)[,.!]?\s+)?(?:send (?:it|that) to|change (?:the )?(?:recipient|address) to)\s+((?!the\b)(?:\S+@\S+|[\p{L}][\p{L}'.-]*(?:\s+(?!too\b|also\b|as\b)[\p{L}][\p{L}'.-]*){0,2}))(?:\s+instead)?[.!]?$/iu.exec(String(text ?? '').trim())?.[1];
    if (/^(?:and\s+|also\s+)?send (?:it|that) to .+\s+(?:too|as well)[.!]?$/i.test(String(text ?? '').trim())) return { handled: true, reply: 'I can send to one person at a time. After this one goes, say "email" and the name.', deleteInbound: false };
    if (redirect && draft.stage !== 'writing') {
      later(async () => {
        const d = draft; if (!d) return;
        const found = await resolveRecipient(redirect, mail());
        if (found.error) { await say(found.error); return; }
        if (draft !== d) return;
        Object.assign(d, { recipient: redirect, address: found.address });
        await remember({ recipient: redirect, address: found.address }); await persist();
        await say(d.stage === 'ready' ? `To ${d.address}\nSubject: ${d.subject}\n\n${d.body}\n\nSay "send it", or tell me what to change.` : `What should the email to ${redirect} say?`);
      });
      return { handled: true, reply: `Changing it to ${redirect}.`, deleteInbound: false };
    }
    const reply = parseDraftReply(text);
    if (reply?.kind === 'drop') { draft = null; await persist(); return { handled: true, reply: 'Okay, dropped it.', deleteInbound: false }; }
    if (draft.stage === 'writing') {
      if (reply?.kind === 'revise') { draft.pending = [draft.pending, reply.instruction].filter(Boolean).join('. '); return { handled: true, reply: 'Got it, I will change that before I show you.', deleteInbound: false }; }
      return reply?.kind === 'send' ? { handled: true, reply: 'Still writing it, one moment.', deleteInbound: false } : null;
    }
    if (draft.stage === 'body') {
      const t = String(text ?? '').trim();
      // A question or a command is about something else, not the text of the email.
      if (reply?.kind === 'send') return { handled: true, reply: 'There is nothing written yet. What should it say?', deleteInbound: false };
      if (!t || t.startsWith('/') || /\b(?:remind|reminder|grocery|to.?do list)\b|\?$|^(?:what|which|who|when|where|check|log ?in|switch|remind)\b/i.test(t)) return null;
      const content = contentFrom(t);
      later(() => fill(content.kind === 'none' ? { kind: 'compose', instruction: t } : content));
      return { handled: true, reply: 'Got it.', deleteInbound: false };
    }
    if (reply?.kind === 'send') { later(deliver); return { handled: true, reply: 'Sending.', deleteInbound: false }; }
    if (reply?.kind === 'revise') { later(() => fill({ kind: 'compose', instruction: reply.instruction }, `Subject: ${draft.subject}\n\n${draft.body}`)); return { handled: true, reply: 'Rewriting it.', deleteInbound: false }; }
    return null;
  }
  return { handle, get draft() { return draft; } };
}

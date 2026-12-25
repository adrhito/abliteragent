// "Save that as a file called carry-on comparison": results the owner can find again by title.
import path from 'node:path';
import { readFile, writeFile, readdir, mkdir } from 'node:fs/promises';

export function parseFileRequest(text) {
  const t = String(text ?? '').trim().replace(/[.!?]+$/, '');
  if (!t || t.startsWith('/') || t.length > 160) return null;
  let m = /^(?:please\s+)?(?:save|keep|put)\s+(?:that|this|it|the (?:list|comparison|answer|reply|result))\s+(?:as|in|into|to)\s+a\s+file(?:\s+(?:called|named|titled))?\s*["']?(.{0,80}?)["']?$/i.exec(t);
  if (m) return { action: 'save', title: m[1].trim() };
  if (/^(?:(?:show|list)(?: me)?(?: my| the)? (?:saved )?files|what files (?:do i have|have you saved))$/i.test(t)) return { action: 'list' };
  m = /^(?:please\s+)?(?:send|show|open|get|give)(?: me)?\s+(?:the\s+|my\s+)?file\s+(?:called\s+|named\s+|titled\s+)?["']?(.{2,80}?)["']?$/i.exec(t)
    || /^(?:please\s+)?(?:send|show|open|get|give)(?: me)?\s+(?:the\s+|my\s+)["']?(.{2,80}?)["']?\s+file$/i.exec(t);
  return m ? { action: 'open', title: m[1].trim() } : null;
}

const slug = title => title.replace(/[^\p{L}\p{N} _-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

export function createFiles({ dir, store, sendDocument }) {
  const names = async () => { try { return (await readdir(dir)).filter(n => n.endsWith('.md')).sort(); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
  return async function handle(text, conversationId) {
    const cmd = parseFileRequest(text);
    if (!cmd) return null;
    if (cmd.action === 'save') {
      const last = [...await store.getMessages(conversationId)].reverse().find(m => m.role === 'assistant' && typeof m.content === 'string' && m.content.trim() && !/^Saved as |^Your files:|^Here is /.test(m.content));
      if (!last) return 'There is nothing to save yet.';
      const base = slug(cmd.title) || slug(last.content.slice(0, 40)) || 'note';
      const taken = new Set(await names());
      let name = `${base}.md`;
      for (let n = 2; taken.has(name); n++) name = `${base} ${n}.md`;
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, name), `${last.content.trim()}\n`, { mode: 0o600 });
      return `Saved as "${name.slice(0, -3)}". Say "send me the file ${name.slice(0, -3)}" any time.`;
    }
    const all = await names();
    if (cmd.action === 'list') return all.length ? `Your files:\n${all.slice(-30).map(n => n.slice(0, -3)).join('\n')}` : 'You have no saved files. Say "save that as a file called ..." after a reply.';
    const wanted = slug(cmd.title).toLowerCase();
    const hit = all.find(n => n.slice(0, -3).toLowerCase() === wanted) ?? (wanted && all.find(n => n.toLowerCase().includes(wanted)));
    if (!hit) return `I have no file called ${cmd.title}.`;
    const data = await readFile(path.join(dir, hit));
    const sent = sendDocument ? await sendDocument({ data, filename: hit }) : false;
    return sent ? `Here is ${hit.slice(0, -3)}.` : data.toString('utf8').slice(0, 1500);
  };
}

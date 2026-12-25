// Finds the owner's Telegram id without a third-party bot: the owner sends a one-time code to their own bot.
import { randomInt } from 'node:crypto';

export async function pairOwner({ token, fetchImpl = fetch, say = console.log, username = '', code = String(randomInt(100000, 1000000)), timeoutMs = 180000, now = Date.now }) {
  const call = async (method, body) => {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(40000) });
    const data = await res.json().catch(() => null);
    if (res.status === 409) throw new Error('Something else is already reading this bot. Stop it first (npm run vm:down) and try again.');
    if (!data?.ok) throw new Error(`Telegram refused the request (HTTP ${res.status}).`);
    return data.result;
  };
  say(`\n  Open Telegram${username ? `, go to https://t.me/${username}` : ', open your bot'} and send it this code:  ${code}\n  Waiting up to ${Math.round(timeoutMs / 60000)} minutes...`);
  const end = now() + timeoutMs;
  let offset = 0;
  while (now() < end) {
    const updates = await call('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] });
    for (const u of updates) {
      offset = u.update_id + 1;
      const m = u.message;
      // Only a private message carrying the code counts, so a stranger who finds the bot cannot claim it.
      if (m?.chat?.type !== 'private' || m.from?.is_bot || String(m.text ?? '').trim().replace(/^\/start\s+/, '') !== code) continue;
      await call('getUpdates', { offset, timeout: 0 }); // the code is used up and the assistant will not see it
      await call('sendMessage', { chat_id: m.chat.id, text: 'Paired. I will only answer you.' }).catch(() => {});
      say('  Paired.');
      return String(m.from.id);
    }
  }
  return null;
}

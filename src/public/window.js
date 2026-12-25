// Read-only live view of the conversation. The key arrives in the address fragment (never sent to the server there),
// is moved to session storage and removed from the address bar. It can only read the conversation.
(() => {
  const KEY = 'abliteragent_view_key';
  const fromHash = new URLSearchParams(location.hash.slice(1)).get('k');
  if (fromHash) { sessionStorage.setItem(KEY, fromHash); history.replaceState(null, '', location.pathname); }
  const key = sessionStorage.getItem(KEY) || '';
  const log = document.getElementById('log');
  const state = document.getElementById('state');
  let shown = '';

  function render(messages) {
    const stamp = JSON.stringify(messages);
    if (stamp === shown) return;
    shown = stamp;
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80 || !log.childElementCount;
    log.replaceChildren(...(messages.length ? messages : [{ role: 'empty', content: 'Nothing yet. Text the bot and it shows up here.' }]).map(m => {
      const el = document.createElement('div');
      el.className = m.role === 'empty' ? 'empty' : `m ${m.role}`;
      el.textContent = m.content;
      return el;
    }));
    if (atBottom) log.scrollTop = log.scrollHeight;
  }

  async function tick() {
    let wait = 2000;
    try {
      const res = await fetch('/api/conversation', { cache: 'no-store', headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) });
      if (res.status === 401) { state.textContent = 'Open this window with: npm run window'; return; }
      if (res.status === 429) { state.textContent = 'Waiting a minute'; setTimeout(tick, 60000); return; }
      if (!res.ok) throw new Error('unavailable');
      render((await res.json()).messages);
      state.textContent = 'Live';
    } catch { state.textContent = 'Reconnecting'; wait = 5000; }
    setTimeout(tick, wait);
  }
  if (key) tick(); else state.textContent = 'Open this window with: npm run window';
})();

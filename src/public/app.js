'use strict';
(() => {
  const KEY = 'abliteragent.adminToken';
  const $ = (id) => document.getElementById(id);
  const POLL_MS = 15000;
  let token = sessionStorage.getItem(KEY) || '';
  let timer = null;
  let busy = false;

  // Build an element; every string goes through textContent.
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function badge(kind, text) {
    const b = el('span', 'badge b-' + kind);
    b.append(el('span', 'dot'), document.createTextNode(text));
    b.firstChild.setAttribute('aria-hidden', 'true');
    return b;
  }
  function kv(dl, rows) {
    dl.replaceChildren();
    for (const [k, v] of rows) {
      const dd = el('dd');
      if (v instanceof Node) dd.append(v); else dd.textContent = v === undefined || v === null || v === '' ? 'not reported' : String(v);
      dl.append(el('dt', null, k), dd);
    }
  }
  // <getstarted-pure> (no DOM access: evaluated directly by test/dashboard-getstarted.test.js)
  const START_CAPS = ['shell', 'files', 'browser', 'desktop'];
  const START_EXAMPLES = [
    'Open example.com in the sandbox browser and tell me what it says',
    'Write a Python script in the sandbox that prints the first 20 primes, run it, show the output',
    'Remind me in 2 minutes to stretch',
    'Search the web for the latest Node.js LTS version and summarize',
  ];
  const START_LABEL = { done: 'Done', action: 'Needs action', optional: 'Optional' };
  function startCaps(caps) {
    const on = (k) => (Array.isArray(caps) ? caps.map(String).includes(k) : !!caps && typeof caps === 'object' && caps[k] === true);
    return { have: START_CAPS.filter(on), missing: START_CAPS.filter((k) => !on(k)) };
  }
  // status: the /api/status object (any part may be missing). Returns the four steps in order.
  function startSteps(status) {
    const s = status && typeof status === 'object' ? status : {};
    const m = s.model && typeof s.model === 'object' ? s.model : {};
    const remote = Array.isArray(s.connectors) ? s.connectors.find((c) => c && c.name === 'remote') : undefined;
    const tg = s.telegram && typeof s.telegram === 'object' ? s.telegram : {};
    const sg = s.smsGate && typeof s.smsGate === 'object' ? s.smsGate : {};
    const steps = [];

    const modelName = typeof m.name === 'string' && m.name ? m.name : '';
    if (m.reachable === true && m.available !== false) steps.push({ id: 'brain', title: 'Brain ready', state: 'done', detail: (modelName ? 'Local model ' + modelName : 'Local model') + ' is reachable.' });
    else if (m.reachable === true) steps.push({ id: 'brain', title: 'Brain ready', state: 'action', detail: (modelName ? modelName + ' is' : 'The configured model is') + ' not downloaded yet. Pull it with Ollama.' });
    else if (m.reachable === false) steps.push({ id: 'brain', title: 'Brain ready', state: 'action', detail: 'The local model server is offline. Start Ollama (or run npm run go).' });
    else steps.push({ id: 'brain', title: 'Brain ready', state: 'action', detail: 'Model status not reported yet.' });

    const connected = !!remote && (remote.connected === true || (remote.reachable === true && remote.verified === true));
    const caps = startCaps(remote && remote.capabilities);
    if (connected) steps.push({ id: 'sandbox', title: 'Sandbox machine connected', state: 'done', caps, detail: caps.have.length ? 'Remote worker offers: ' + caps.have.join(', ') + '.' : 'Remote worker connected; no capabilities reported.' });
    else if (remote && remote.configured === true) steps.push({ id: 'sandbox', title: 'Sandbox machine connected', state: 'action', caps, detail: 'The remote worker is configured but not reachable. Check that the sandbox machine is running.' });
    else steps.push({ id: 'sandbox', title: 'Sandbox machine connected', state: 'action', caps, detail: 'No remote worker connected. Start the sandbox machine with npm run vm:up.' });

    const tgOk = tg.enabled === true && tg.verified === true && tg.running === true;
    const smsOk = sg.enabled === true && sg.configured === true && (sg.urlPolicy === undefined || sg.urlPolicy === 'ok') && !sg.lastError;
    if (tgOk) steps.push({ id: 'text', title: 'Text it', state: 'done', detail: 'Telegram is connected' + (typeof tg.botUsername === 'string' && tg.botUsername ? ' as @' + tg.botUsername : '') + '. Message your bot.' });
    else if (smsOk) steps.push({ id: 'text', title: 'Text it', state: 'done', detail: 'SMS gateway is configured. Send your number a text.' });
    else steps.push({ id: 'text', title: 'Text it', state: 'action', command: 'npm run go', detail: 'Run the command below in a terminal to connect Telegram. It asks for tokens there; this page never does.' });

    steps.push({ id: 'try', title: 'Try it', state: 'optional', examples: START_EXAMPLES, detail: 'Click an example to put it in the console below. It is not sent until you press Send.' });
    return steps;
  }
  const startReady = (steps) => steps.slice(0, 3).every((x) => x.state === 'done');
  // Wording for the aria-live region: one sentence per step whose state changed (nothing on the first render).
  function startChanges(prev, next) {
    if (!Array.isArray(prev)) return [];
    const out = [];
    for (const n of next) {
      const p = prev.find((x) => x.id === n.id);
      if (p && p.state !== n.state) out.push(n.title + ': ' + START_LABEL[n.state].toLowerCase());
    }
    return out;
  }
  // </getstarted-pure>

  // <features-pure> (no DOM access: evaluated directly by test/dashboard-features.test.js)
  const MODE_INFO = {
    minimal: { label: 'Ask only for messages, emails, posts, uploads and purchases', warn: '' },
    sensitive: { label: 'Ask for sensitive actions', warn: '' },
    all: { label: 'Ask for every state-changing action', warn: '' },
    none: { label: 'Unrestricted (never ask)', warn: 'Unrestricted: the assistant will send mail, spend within limits, delete files and log in without asking you. Only choose this on a machine and account you are happy to let it run freely.' },
  };
  const isRec = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
  const txt = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max || 200) : '');
  const connOf = (status, names) => (isRec(status) && Array.isArray(status.connectors) ? status.connectors.find((c) => isRec(c) && names.includes(c.name)) : undefined);
  // Two optional steps appended after the four core steps. proactive: GET /api/proactive/status (or null when absent).
  function extraSteps(status, proactive) {
    const s = isRec(status) ? status : {};
    const mail = connOf(s, ['mail']);
    const agenda = connOf(s, ['agenda', 'calendar_ics']);
    const have = [mail && mail.configured === true ? 'mail' : '', agenda && agenda.configured === true ? 'calendar' : ''].filter(Boolean);
    const out = [];
    if (have.length) out.push({ id: 'gmail', title: 'Connect Gmail and Calendar', state: 'done', detail: 'Connected: ' + have.join(' and ') + '. Ask it about your inbox or your day.' });
    else out.push({ id: 'gmail', title: 'Connect Gmail and Calendar', state: 'optional', command: 'npm run go', detail: 'Run the command below in a terminal to add a Gmail app password and a calendar link. It asks for them there; this page never does.' });
    const tg = isRec(s.telegram) ? s.telegram : {};
    const p = isRec(proactive) ? proactive : isRec(s.proactive) ? s.proactive : {};
    const mode = typeof p.mode === 'string' ? p.mode : typeof p.proactiveMode === 'string' ? p.proactiveMode : '';
    const msgOk = !!mode && mode !== 'off' && tg.running === true;
    if (msgOk) out.push({ id: 'proactive', title: 'Let it message you', state: 'done', detail: 'Proactive mode is ' + txt(mode, 20) + ' and Telegram is running. It will message you first when something matters.' });
    else if (mode === 'off') out.push({ id: 'proactive', title: 'Let it message you', state: 'optional', command: 'PROACTIVE_MODE=balanced', detail: 'Proactive mode is off. Set it in .env (minimal, balanced or chatty) and restart.' });
    else if (tg.running !== true) out.push({ id: 'proactive', title: 'Let it message you', state: 'optional', detail: 'Needs Telegram running (step 3). Then it can message you first.' });
    else out.push({ id: 'proactive', title: 'Let it message you', state: 'optional', detail: 'Proactive mode is not reported by this server.' });
    return out;
  }
  function modeInfo(mode) { return MODE_INFO[mode] || { label: 'Unknown mode', warn: '' }; }
  const modeValid = (m) => m === 'minimal' || m === 'sensitive' || m === 'none' || m === 'all';
  // Age text for the live frame. takenAt is epoch ms (or ISO); now is epoch ms.
  function ageText(takenAt, nowMs) {
    const t = typeof takenAt === 'number' ? takenAt : Date.parse(takenAt);
    if (!isFinite(t) || !isFinite(nowMs)) return 'Not updated yet';
    const sec = Math.max(0, Math.round((nowMs - t) / 1000));
    return sec < 2 ? 'Updated just now' : sec < 60 ? 'Updated ' + sec + ' s ago' : 'Updated ' + Math.round(sec / 60) + ' min ago';
  }
  // Items from GET /api/live/activity (newest first) merged into the displayed list, deduplicated, capped.
  function mergeActivity(existing, incoming, cap) {
    const key = (x) => [x.at, x.type, x.tool || '', x.conversationId || ''].join('|');
    const seen = new Set();
    const out = [];
    for (const x of [].concat(Array.isArray(incoming) ? incoming : [], Array.isArray(existing) ? existing : [])) {
      if (!isRec(x)) continue;
      const k = key(x);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ at: x.at, type: txt(x.type, 64), tool: txt(x.tool, 64), conversationId: txt(x.conversationId, 128), summary: txt(x.summary, 200) || txt(x.type, 64) || 'Event' });
      if (out.length >= (cap || 50)) break;
    }
    return out;
  }
  const activityKind = (type) => (/failed|error/.test(type) ? 'bad' : /denied/.test(type) ? 'warn' : /completed|done/.test(type) ? 'ok' : 'off');
  // Newest "at" in a list, to pass back as ?since=.
  function newestAt(list) {
    let best = ''; let bestMs = -Infinity;
    for (const x of Array.isArray(list) ? list : []) {
      const m = typeof x?.at === 'number' ? x.at : Date.parse(x?.at);
      if (isFinite(m) && m > bestMs) { bestMs = m; best = x.at; }
    }
    return best;
  }
  // GET /api/approvals may be an array or { pending: [...], mode }.
  function approvalList(resp) {
    const raw = Array.isArray(resp) ? resp : isRec(resp) && Array.isArray(resp.pending) ? resp.pending : isRec(resp) && Array.isArray(resp.approvals) ? resp.approvals : [];
    return raw.filter((x) => isRec(x) && typeof x.id === 'string' && x.id).slice(0, 20).map((x) => ({
      id: x.id, summary: txt(x.summary, 300) || txt(x.text, 300) || 'An action needs your approval', category: txt(x.category, 40), tool: txt(x.tool, 64), at: x.at ?? x.createdAt,
    }));
  }
  const approvalMode = (resp, status) => [isRec(resp) ? resp.mode : undefined, isRec(status) && isRec(status.approvals) ? status.approvals.mode : undefined].find(modeValid);
  // One-line read-only summary for the proactive and goals card.
  function proactiveLines(p, goalsResp) {
    const lines = [];
    if (isRec(p)) {
      const mode = typeof p.mode === 'string' ? p.mode : typeof p.proactiveMode === 'string' ? p.proactiveMode : '';
      lines.push(['Proactive mode', mode || 'not reported']);
      if (txt(p.quietHours, 20)) lines.push(['Quiet hours', txt(p.quietHours, 20)]);
      if (txt(p.briefingTime, 20)) lines.push(['Daily briefing', txt(p.briefingTime, 20)]);
      const last = p.lastTickAt ?? p.lastRunAt;
      if (last !== undefined && last !== null && last !== '') lines.push(['Last check', last]);
      if (typeof p.lastError === 'string' && p.lastError) lines.push(['Last error', txt(p.lastError, 200)]);
    }
    const list = Array.isArray(goalsResp) ? goalsResp : isRec(goalsResp) && Array.isArray(goalsResp.goals) ? goalsResp.goals : null;
    const goals = list ? list.filter(isRec).map((g) => ({ title: txt(g.title ?? g.text ?? g.goal, 160) || 'untitled goal', status: txt(g.status, 20) || 'active' })) : [];
    const open = goals.filter((g) => !/^(done|complete|completed|cancelled|canceled)$/.test(g.status));
    return { lines, goals: open.slice(0, 8), openCount: open.length, totalCount: goals.length, haveGoals: !!list };
  }
  // </features-pure>

  // <layout-pure> (no DOM access: evaluated directly by test/dashboard-layout.test.js)
  const WIDE_PX = 1000;
  const TABS = ['chat', 'live', 'activity', 'status'];
  const tabValid = (t) => TABS.includes(t);
  // GET /api/chat/history -> { messages: [{ role, content, at }] }. Junk entries are dropped; the newest 200 are kept.
  function historyMessages(resp) {
    const raw = Array.isArray(resp) ? resp : isRec(resp) && Array.isArray(resp.messages) ? resp.messages : [];
    return raw.filter((m) => isRec(m) && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .map((m) => ({ role: m.role, content: m.content.slice(0, 8000), at: m.at })).slice(-200);
  }
  // Phone-style timestamp: just the time today, date and time otherwise. '' when the value is not a date.
  function stampText(at, nowMs) {
    const d = new Date(typeof at === 'number' || typeof at === 'string' ? at : NaN);
    if (isNaN(d)) return '';
    const now = new Date(isFinite(nowMs) ? nowMs : Date.now());
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === now.toDateString() ? time : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + time;
  }
  // RGBA pixel data (e.g. from a small canvas): true when essentially every pixel is black. Empty data is not black.
  function isBlackFrame(data) {
    if (!data || typeof data.length !== 'number' || data.length < 4) return false;
    let dark = 0; const n = Math.floor(data.length / 4);
    for (let i = 0; i < n; i++) if (Math.max(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]) <= 16) dark++;
    return dark / n >= 0.995;
  }
  // Text for the count badge: nothing when zero, 9+ when large.
  const countText = (n) => (n > 0 ? (n > 9 ? '9+' : String(n)) : '');
  // </layout-pure>

  const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
  const yn = (v) => (v === true ? 'yes' : v === false ? 'no' : 'not reported');

  function logReq(method, path, status, ms, note) {
    const li = el('li');
    const ok = typeof status === 'number' && status >= 200 && status < 300;
    li.append(el('span', null, new Date().toLocaleTimeString() + '  ' + method + ' ' + path + '  '),
      el('span', ok ? 'good' : 'bad', status === 0 ? 'network error' : String(status)),
      el('span', null, '  ' + ms + ' ms' + (note ? '  ' + note : '')));
    const log = $('reqlog');
    log.prepend(li);
    while (log.children.length > 50) log.lastChild.remove();
  }

  async function api(method, path, body) {
    const t0 = performance.now();
    let res;
    try {
      res = await fetch(path, {
        method,
        cache: 'no-store',
        headers: Object.assign({ Authorization: 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}),
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(path === '/api/chat' ? 180000 : 20000),
      });
    } catch (e) {
      const timedOut = e && e.name === 'TimeoutError';
      logReq(method, path, 0, Math.round(performance.now() - t0), timedOut ? 'timed out' : 'server unreachable');
      throw Object.assign(new Error(timedOut ? 'Request timed out.' : 'Server unreachable.'), { network: true });
    }
    const ms = Math.round(performance.now() - t0);
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON body */ }
    logReq(method, path, res.status, ms);
    if (!res.ok) {
      const msg = isObj(data) && typeof data.error === 'string' ? data.error : 'HTTP ' + res.status;
      throw Object.assign(new Error(msg), { status: res.status });
    }
    return data;
  }

  function setConn(kind, text) {
    const p = $('conn-pill');
    p.className = 'pill pill-' + kind;
    $('conn-text').textContent = text;
  }

  function showAuth(msg) {
    $('auth-panel').hidden = false;
    $('dash').hidden = true;
    $('signout-btn').hidden = true;
    $('refresh-btn').disabled = true;
    $('auth-msg').textContent = msg || '';
    setConn('off', 'Not connected');
    clearInterval(timer); timer = null;
    stopLive();
    if (liveUrl) { URL.revokeObjectURL(liveUrl); liveUrl = ''; }
    liveBlob = null; activity = []; activitySince = ''; $('live-img').removeAttribute('src'); $('live-img').hidden = true; $('live-idle').hidden = true;
    $('tabbar').hidden = true; $('appr-banner').hidden = true; resetChat();
    $('token-input').focus();
  }

  function signOut(msg) {
    token = '';
    sessionStorage.removeItem(KEY);
    $('token-input').value = '';
    showAuth(msg);
  }

  function renderModel(m) {
    if (!isObj(m)) { kv($('model-dl'), [['State', badge('off', 'not reported')]]); return; }
    const srv = m.reachable === true ? badge('ok', 'server reachable') : m.reachable === false ? badge('bad', 'server offline') : badge('off', 'unknown');
    let mod;
    if (m.reachable === false) mod = badge('off', 'unknown (server offline)');
    else if (m.available === true) mod = badge('ok', 'downloaded and listed');
    else if (m.available === false) mod = badge('warn', 'not downloaded');
    else mod = badge('off', 'unknown');
    kv($('model-dl'), [['Model server', srv], ['Model', mod], ['Name', m.name], ['Base URL', m.baseUrl], ['Tool mode', m.toolMode]]);
  }

  function renderSms(s) {
    const banner = $('sms-banner');
    banner.replaceChildren();
    banner.className = 'banner';
    if (!isObj(s)) {
      banner.classList.add('off');
      banner.append(el('strong', null, 'SMS state not reported'));
      kv($('sms-dl'), []);
      return;
    }
    if (s.enabled === true) {
      banner.classList.add('on');
      banner.append(el('strong', null, 'SMS is ENABLED: billable'), el('span', null, 'Outgoing replies can incur provider charges, subject to the daily segment limit.'));
    } else {
      banner.classList.add('off');
      banner.append(el('strong', null, 'SMS is disabled in this app'), el('span', null, 'This app sends no outgoing SMS. Existing provider fees (number rental, inbound messages, registration) can still apply on your account.'));
    }
    const rows = [['Enabled', yn(s.enabled)], ['Configured', s.configured === true ? badge('ok', 'credentials present') : s.configured === false ? badge('off', 'not configured') : 'not reported']];
    for (const [k, v] of Object.entries(s)) {
      if (k === 'enabled' || k === 'configured') continue;
      if (/token|secret|sid|auth|phone|number|owner/i.test(k)) { rows.push([k, v ? 'set (hidden)' : 'not set']); continue; }
      if (v === null || typeof v === 'object') continue;
      rows.push([k, v]);
    }
    kv($('sms-dl'), rows);
  }

  function renderUsage(u) {
    const body = $('usage-body');
    body.replaceChildren();
    if (!isObj(u) || typeof u.segments !== 'number') { body.append(el('p', 'muted', 'Usage not reported.')); return; }
    const lim = typeof u.limit === 'number' && u.limit > 0 ? u.limit : null;
    body.append(el('div', 'big', lim ? u.segments + ' / ' + lim + ' segments' : u.segments + ' segments'));
    if (lim) {
      const pct = Math.min(100, Math.round((u.segments / lim) * 100));
      const m = el('div', 'meter' + (pct >= 100 ? ' full' : pct >= 80 ? ' hot' : ''));
      m.setAttribute('role', 'progressbar');
      m.setAttribute('aria-valuemin', '0'); m.setAttribute('aria-valuemax', String(lim)); m.setAttribute('aria-valuenow', String(u.segments));
      m.setAttribute('aria-label', 'Outgoing SMS segments used today');
      const bar = el('span'); bar.style.width = pct + '%'; m.append(bar);
      body.append(m);
    }
    body.append(el('p', 'fine', 'Day: ' + (u.date || 'not reported')));
  }

  function renderAuto(a) {
    if (!isObj(a)) { kv($('auto-dl'), [['Shell', 'not reported']]); return; }
    kv($('auto-dl'), [['Host shell tool', a.shellEnabled === true ? badge('warn', 'enabled: runs as server OS user') : a.shellEnabled === false ? badge('off', 'disabled') : 'not reported']]);
  }

  function renderTelegram(t) {
    const card = $('tg-card');
    if (!isObj(t)) { card.hidden = true; return; }
    card.hidden = false;
    let state;
    if (t.enabled !== true) state = badge('off', 'disabled');
    else if (t.configured === false) state = badge('bad', 'enabled but not configured');
    else if (t.verified === true && t.running === true) state = badge('ok', 'connected and polling');
    else if (t.verified === true) state = badge('warn', 'verified, not polling');
    else state = badge('bad', 'not verified');
    const rows = [['State', state]];
    if (t.botUsername) rows.push(['Bot', '@' + t.botUsername]);
    if (t.ownerCount !== undefined) rows.push(['Authorized owners', t.ownerCount]);
    if (t.processed !== undefined) rows.push(['Messages handled', t.processed]);
    if (t.rejected !== undefined) rows.push(['Strangers ignored', t.rejected]);
    if (t.lastError) rows.push(['Last error', t.lastError]);
    if (Array.isArray(t.warnings)) for (const w of t.warnings) rows.push(['Note', String(w)]);
    kv($('tg-dl'), rows);
  }

  const finite = (n) => typeof n === 'number' && isFinite(n);
  const usdText = (n) => (finite(n) ? '$' + n.toFixed(2) : 'not reported');
  const findConn = (list, name) => (Array.isArray(list) ? list.find((c) => isObj(c) && c.name === name) : undefined);

  function capList(caps) {
    let names = [];
    if (Array.isArray(caps)) names = caps.map(String);
    else if (isObj(caps)) names = Object.entries(caps).filter(([, v]) => v === true || (typeof v === 'string' && v) || finite(v)).map(([k, v]) => (v === true ? k : k + ': ' + v));
    else return 'not reported';
    return names.length ? scopeList(names) : 'none reported';
  }

  function renderRemote(c) {
    const card = $('rw-card');
    if (!isObj(c)) { card.hidden = true; return; }
    card.hidden = false;
    const up = c.reachable === true && c.verified === true;
    let state;
    if (c.configured === false || c.disabled === true) state = badge('off', 'not configured');
    else if (up) state = badge('ok', 'reachable and verified');
    else if (c.reachable === true) state = badge('warn', 'reachable, not verified');
    else if (c.error) state = badge('bad', 'unreachable or failing');
    else if (c.reachable === false || c.verified === false) state = badge('warn', 'not verified');
    else state = badge('off', 'not reported');
    const rows = [['State', state], ['Capabilities', capList(c.capabilities)],
      ['Last error', typeof c.error === 'string' && c.error ? c.error : c.error ? 'error reported' : 'none']];
    if (c.lastCheckedAt) rows.push(['Last checked', fmtWhen(c.lastCheckedAt)]);
    kv($('rw-dl'), rows);
  }

  function renderGuiLine(c) {
    const p = $('gui-line');
    if (!isObj(c)) { p.hidden = true; p.textContent = ''; return; }
    const STATE = { unconfigured: 'not configured', misconfigured: 'misconfigured', unverified: 'not yet checked', unreachable: 'model server unreachable',
      model_missing: 'model not downloaded', no_worker: 'no remote worker attached', active: 'running a task', ready: 'ready' };
    const st = typeof c.state === 'string' ? (STATE[c.state] || c.state) : 'not reported';
    let t = 'GUI model: ' + st;
    if (typeof c.model === 'string' && c.model) t += ' (' + c.model + ')';
    if (typeof c.error === 'string' && c.error) t += '. Last error: ' + c.error;
    p.textContent = t;
    p.hidden = false;
  }

  function renderSpending(o) {
    const card = $('sg-card');
    if (!isObj(o)) { card.hidden = true; return; }
    card.hidden = false;
    const body = $('sg-body');
    body.replaceChildren();
    const per = o.perOrderLimitUsd; const day = o.dailyLimitUsd; const spent = o.spentTodayUsd;
    const on = o.enabled === true;
    const limitsOk = finite(per) && per > 0 && finite(day) && day > 0;
    const row = el('div'); row.append(on ? badge('warn', 'purchases enabled') : badge('off', 'purchases disabled'));
    body.append(row);
    if (!on || !limitsOk) body.append(el('p', 'muted', 'Purchases are disabled until both limits are above 0.'));
    const dl = el('dl', 'kv');
    dl.style.marginTop = '.75rem';
    kv(dl, [['Per-order limit', usdText(per)], ['Daily limit', usdText(day)], ['Spent today', usdText(spent)]]);
    body.append(dl);
    if (finite(spent) && finite(day) && day > 0) {
      const pct = Math.max(0, Math.min(100, Math.round((spent / day) * 100)));
      const m = el('div', 'meter' + (pct >= 100 ? ' full' : pct >= 80 ? ' hot' : ''));
      m.style.marginTop = '.6rem';
      m.setAttribute('role', 'progressbar');
      m.setAttribute('aria-valuemin', '0'); m.setAttribute('aria-valuemax', String(day)); m.setAttribute('aria-valuenow', String(spent));
      m.setAttribute('aria-valuetext', usdText(spent) + ' of ' + usdText(day) + ' spent today');
      m.setAttribute('aria-label', 'Spent today against the daily limit');
      const bar = el('span'); bar.style.width = pct + '%'; m.append(bar);
      body.append(m);
    }
  }

  function renderModels(m) {
    const card = $('models-card');
    if (!isObj(m) || !Array.isArray(m.profiles)) { card.hidden = true; return; }
    card.hidden = false;
    const prob = $('models-problems');
    const probs = Array.isArray(m.problems) ? m.problems.map((x) => (typeof x === 'string' ? x : isObj(x) && typeof x.message === 'string' ? x.message : 'problem reported')) : [];
    prob.textContent = probs.length ? 'Profile problems: ' + probs.join('; ') : '';
    prob.hidden = probs.length === 0;
    const ul = $('models-list');
    ul.replaceChildren();
    if (!m.profiles.length) { ul.append(el('li', null, 'No model profiles configured.')); return; }
    for (const p of m.profiles) {
      if (!isObj(p)) continue;
      const li = el('li', p.remote === true ? 'offbox' : '');
      li.append(el('div', 'nm', (typeof p.name === 'string' && p.name ? p.name : 'profile') + (typeof p.role === 'string' && p.role ? ' (' + p.role + ')' : '')));
      if (p.remote === true) li.append(el('span', 'offbox-label', 'Sends data off this computer'));
      else if (p.remote === false) li.append(el('span', 'tl', 'Runs on this computer'));
      li.append(el('div', null), p.keyConfigured === true ? badge('ok', 'key configured (hidden)') : p.keyConfigured === false ? badge('bad', 'key missing') : badge('off', 'key status not reported'));
      const u = p.usageToday;
      if (isObj(u)) {
        const bits = [];
        if (finite(u.calls)) bits.push(u.calls + ' call' + (u.calls === 1 ? '' : 's'));
        if (finite(u.tokens)) bits.push(u.tokens + ' tokens');
        if (finite(u.usd)) bits.push(usdText(u.usd));
        li.append(el('div', 'tl', 'Today: ' + (bits.length ? bits.join(', ') : 'not reported')));
      }
      ul.append(li);
    }
  }

  const GOOGLE_AUTH_PREFIX = 'https://accounts.google.com/o/oauth2/v2/auth';
  let googleConfigured; // last reported value; the button is only enabled when it is not false
  let googleConnected;  // last reported value; Disconnect needs exactly true
  let gauthBusy = false;
  let gdisBusy = false;
  // aria-disabled keeps the button focusable, so focus is never dropped when its state changes.
  const setOff = (btn, off) => btn.setAttribute('aria-disabled', off ? 'true' : 'false');
  const isOff = (btn) => btn.getAttribute('aria-disabled') === 'true';

  function scopeList(arr) {
    if (!Array.isArray(arr)) return 'not reported';
    if (!arr.length) return 'none';
    const w = el('div', 'taglist');
    for (const s of arr) w.append(el('span', 'tag', String(s)));
    return w;
  }

  function renderGoogleAuth(g) {
    const btn = $('gauth-btn');
    if (!isObj(g)) {
      googleConfigured = undefined;
      googleConnected = undefined;
      kv($('gauth-dl'), [['Status', badge('off', 'not reported')]]);
      setOff(btn, gauthBusy);
      updateDisconnect();
      return;
    }
    googleConfigured = g.configured;
    googleConnected = g.connected;
    const expiry = (() => {
      if (g.expiresAt === undefined || g.expiresAt === null || g.expiresAt === '') return 'not reported';
      const d = new Date(g.expiresAt);
      return isNaN(d) ? 'not reported' : d.toLocaleString() + (d.getTime() < Date.now() ? ' (expired)' : '');
    })();
    const pend = g.pending === true ? badge('warn', 'authorization in progress')
      : g.pending === false ? badge('off', 'none pending')
        : isObj(g.pending) ? badge('warn', 'authorization in progress') : 'not reported';
    const missing = Array.isArray(g.missingScopes) ? g.missingScopes : null;
    kv($('gauth-dl'), [
      ['Configured', g.configured === true ? badge('ok', 'client credentials present') : g.configured === false ? badge('bad', 'not configured') : 'not reported'],
      ['Connected', g.connected === true ? badge('ok', 'connected') : g.connected === false ? badge('off', 'not connected') : 'not reported'],
      ['Refreshable', g.refreshable === true ? badge('ok', 'refresh token held') : g.refreshable === false ? badge('warn', 'no refresh token') : 'not reported'],
      ['Token expiry', expiry],
      ['Granted scopes', scopeList(g.scopes)],
      ['Required scopes', scopeList(g.requiredScopes)],
      ['Missing scopes', missing === null ? 'not reported' : missing.length ? (() => { const w = scopeList(missing); return w; })() : badge('ok', 'none missing')],
      ['Pending', pend],
      ['Last error', typeof g.lastError === 'string' && g.lastError ? g.lastError : g.lastError ? JSON.stringify(g.lastError) : g.lastError === null || g.lastError === '' ? 'none' : 'not reported'],
    ]);
    setOff(btn, gauthBusy || g.configured === false);
    updateDisconnect();
  }

  function updateDisconnect() {
    const b = $('gdis-btn');
    const can = googleConnected === true;
    setOff(b, !can || gdisBusy);
    $('gdis-hint').hidden = can;
    if (!can && !$('gdis-confirm').hidden) closeConfirm(true);
  }

  function closeConfirm(refocus) {
    const box = $('gdis-confirm');
    const had = box.contains(document.activeElement);
    box.hidden = true;
    $('gdis-revoke').checked = false;
    if (refocus || had) $('gdis-btn').focus();
  }

  function openConfirm() {
    if (isOff($('gdis-btn')) || googleConnected !== true) return;
    $('gdis-msg').textContent = '';
    $('gdis-confirm').hidden = false;
    $('gdis-no').focus();
  }

  async function confirmDisconnect() {
    if (gdisBusy || googleConnected !== true) return;
    const revoke = $('gdis-revoke').checked === true;
    gdisBusy = true;
    setOff($('gdis-yes'), true);
    $('gdis-msg').textContent = 'Disconnecting…';
    try {
      const r = await api('POST', '/api/auth/google/disconnect', { revoke });
      const note = isObj(r) && typeof r.message === 'string' ? ' ' + r.message : '';
      $('gdis-msg').textContent = 'Google disconnected' + (revoke ? ' (revoke requested at Google).' : ' (local credentials removed; not revoked at Google).') + note;
      closeConfirm(true);
    } catch (e) {
      if (e.status === 401 || e.status === 403) { signOut('Token rejected by the server.'); return; }
      $('gdis-msg').textContent = 'Could not disconnect: ' + e.message;
      $('gdis-no').focus();
    } finally {
      gdisBusy = false;
      setOff($('gdis-yes'), false);
      updateDisconnect();
      refresh();
    }
  }

  function showGoogleLink(url) {
    const box = $('gauth-link');
    box.replaceChildren();
    let okUrl = false;
    try { const u = new URL(url); okUrl = u.origin + u.pathname === GOOGLE_AUTH_PREFIX && !u.username && !u.password; } catch { /* invalid */ }
    if (!okUrl) {
      box.hidden = true;
      $('gauth-msg').textContent = 'Server returned a link that is not a Google consent URL; it was not shown.';
      return;
    }
    $('gauth-msg').textContent = '';
    const a = el('a', null, url);
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    box.append(el('div', null, 'Open this link to authorize (host: accounts.google.com; opens in a new tab):'), a,
      el('p', 'fine', 'Not opened automatically. Click it yourself after checking the host.'));
    box.hidden = false;
    a.focus();
  }

  async function beginGoogleAuth() {
    const btn = $('gauth-btn');
    if (googleConfigured === false || gauthBusy) return;
    gauthBusy = true;
    setOff(btn, true);
    $('gauth-msg').textContent = '';
    $('gauth-link').hidden = true;
    $('gauth-link').replaceChildren();
    try {
      const r = await api('POST', '/api/auth/google/begin');
      showGoogleLink(isObj(r) ? r.url : undefined);
    } catch (e) {
      if (e.status === 401 || e.status === 403) { signOut('Token rejected by the server.'); return; }
      $('gauth-msg').textContent = 'Could not begin authorization: ' + e.message;
    } finally { gauthBusy = false; setOff(btn, googleConfigured === false); refresh(); }
  }

  function renderConnectors(list) {
    const ul = $('connectors');
    ul.replaceChildren();
    if (!Array.isArray(list) || !list.length) { ul.append(el('li', null, 'No connectors reported.')); return; }
    for (const c of list) {
      const li = el('li');
      if (!isObj(c)) { li.append(el('div', 'nm', String(c))); ul.append(li); continue; }
      const kind = typeof c.kind === 'string' ? c.kind : '';
      li.append(el('div', 'nm', c.name || c.id || 'connector'));
      if (kind === 'oauth') {
        // configured = token present; verified/connected = most recent API call succeeded.
        const verified = c.verified === true || c.connected === true;
        if (c.configured === false) li.append(badge('off', 'no token configured'));
        else if (verified) li.append(badge('ok', 'verified by last API call'));
        else if (c.error) li.append(badge('bad', 'last call failed'));
        else li.append(badge('warn', 'token present, not yet verified'));
      } else if (c.connected === true) {
        li.append(badge('ok', kind === 'local' ? 'built in, enabled' : kind === 'public' ? 'public web, enabled' : 'enabled'));
      } else if (c.connected === false) {
        li.append(badge('off', 'disabled'));
      } else li.append(badge('off', 'unknown'));
      if (kind) li.append(el('div', 'tl', 'Kind: ' + kind));
      if (kind === 'browser' || c.name === 'browser') {
        const st = typeof c.status === 'string' && c.status ? c.status : isObj(c.status) && typeof c.status.text === 'string' ? c.status.text : '';
        li.append(el('div', 'tl', 'Status: ' + (st || 'not reported')));
      }
      if (c.error) li.append(el('div', 'tl', 'Last error: ' + c.error));
      if (c.lastCheckedAt) { const d = new Date(c.lastCheckedAt); if (!isNaN(d)) li.append(el('div', 'tl', 'Last API call: ' + d.toLocaleString())); }
      if (Array.isArray(c.tools) && c.tools.length) li.append(el('div', 'tl', 'Tools: ' + c.tools.map(String).join(', ')));
      ul.append(li);
    }
  }

  const JOB_KIND = { sent: 'ok', queued: 'warn', prepared: 'warn', processing: 'warn', sending: 'warn', failed: 'bad', budget_exceeded: 'bad' };
  const STUCK_MS = 10 * 60 * 1000;
  const REM_KIND = { pending: 'warn', delivering: 'warn', delivered: 'ok', failed: 'bad', cancelled: 'off' };
  const fmtWhen = (v) => { if (v === undefined || v === null || v === '') return '-'; const d = new Date(v); return isNaN(d) ? '-' : d.toLocaleString(); };

  function renderReminders(list) {
    const card = $('rem-card');
    if (!Array.isArray(list)) { card.hidden = true; return; }
    card.hidden = false;
    const body = $('rem-body');
    body.replaceChildren();
    const arr = list.slice(0, 20);
    $('rem-empty').hidden = arr.length > 0;
    $('rem-table').hidden = arr.length === 0;
    for (const r of arr) {
      const o = isObj(r) ? r : {};
      const st = typeof o.status === 'string' && o.status ? o.status : 'unknown';
      const c1 = el('td'); c1.append(badge(REM_KIND[st] || 'off', st));
      const note = [];
      if (st === 'delivering') note.push('interrupted: check before resending');
      if (o.error) note.push(typeof o.error === 'string' ? o.error : JSON.stringify(o.error));
      const tr = el('tr');
      tr.append(c1, el('td', 'mono', fmtWhen(o.dueAt)), el('td', null, o.channel || 'not reported'),
        el('td', null, typeof o.text === 'string' && o.text ? o.text : 'not reported'), el('td', null, note.join('; ')));
      body.append(tr);
    }
  }

  function renderStuck(s) {
    const box = $('stuck');
    const now = Date.now();
    let jobs = 0; let rems = 0;
    if (Array.isArray(s.jobs)) {
      for (const j of s.jobs) {
        if (!isObj(j) || (j.status !== 'processing' && j.status !== 'sending')) continue;
        const d = new Date(j.updatedAt || j.createdAt || j.at);
        if (!isNaN(d) && now - d.getTime() > STUCK_MS) jobs++;
      }
    }
    if (Array.isArray(s.reminders)) rems = s.reminders.filter((r) => isObj(r) && r.status === 'delivering').length;
    const key = jobs + ':' + rems;
    if (box.dataset.key === key) return; // leave the alert untouched so it is not re-announced every poll
    box.dataset.key = key;
    box.replaceChildren();
    box.hidden = !(jobs || rems);
    if (box.hidden) return;
    const what = [];
    if (jobs) what.push(jobs + ' job' + (jobs > 1 ? 's' : '') + ' in processing or sending for over 10 minutes');
    if (rems) what.push(rems + ' reminder' + (rems > 1 ? 's' : '') + ' delivering');
    box.append(el('strong', null, 'Stuck work: ' + what.join('; ')),
      el('span', null, 'These are never retried automatically, because a retry could send a message twice. Check whether the message went out before resending anything. See docs/RECONCILIATION.md.'));
  }

  function renderJobs(list, total) {
    const body = $('jobs-body');
    body.replaceChildren();
    const arr = Array.isArray(list) ? list : [];
    const note = $('jobs-note');
    const shown = Math.min(arr.length, 50);
    if (typeof total === 'number' && isFinite(total) && total > shown) { note.textContent = 'Showing ' + shown + ' of ' + total + ' jobs.'; note.hidden = false; }
    else { note.textContent = ''; note.hidden = true; }
    $('jobs-empty').hidden = arr.length > 0;
    $('jobs-table').hidden = arr.length === 0;
    for (const j of arr.slice(0, 50)) {
      const tr = el('tr');
      const st = isObj(j) ? String(j.status || 'unknown') : 'unknown';
      const c1 = el('td'); c1.append(badge(JOB_KIND[st] || 'off', st));
      const when = isObj(j) && (j.createdAt || j.at) ? new Date(j.createdAt || j.at) : null;
      tr.append(c1,
        el('td', 'mono', when && !isNaN(when) ? when.toLocaleString() : '-'),
        el('td', 'mono', isObj(j) && j.segments !== undefined ? j.segments : '-'),
        el('td', null, isObj(j) ? (j.error || j.detail || '') : ''));
      body.append(tr);
    }
  }

  function renderWarnings(w) {
    const ul = $('warnings');
    ul.replaceChildren();
    const arr = Array.isArray(w) ? w : [];
    ul.hidden = arr.length === 0;
    for (const x of arr) ul.append(el('li', null, typeof x === 'string' ? x : JSON.stringify(x)));
  }

  // ---- Get started card ----
  const START_KEY = 'abliteragent.startExpanded';
  let startPrev = null;
  let proactiveData = null;
  let lastStatus = null;
  let startIsReady = false;
  function startExpanded() {
    if (!startIsReady) return true;
    let v = null;
    try { v = sessionStorage.getItem(START_KEY); } catch { /* storage blocked */ }
    return v === '1';
  }
  function applyStartCollapse() {
    const open = startExpanded();
    $('start-steps').hidden = !open;
    $('start-sum').hidden = open;
    const t = $('start-toggle');
    t.hidden = !startIsReady;
    t.setAttribute('aria-expanded', String(open));
    t.textContent = open ? 'Collapse' : 'Show steps';
  }
  function fillExample(text) {
    setTab('chat');
    const inp = $('chat-input');
    inp.value = text;
    growInput();
    inp.focus();
    inp.setSelectionRange(text.length, text.length);
  }
  function renderGetStarted(s) {
    const base = startSteps(s);
    const steps = base.slice(0, 3).concat(extraSteps(s, proactiveData), base.slice(3));
    startIsReady = startReady(steps);
    const ol = $('start-steps');
    ol.replaceChildren();
    steps.forEach((st, i) => {
      const li = el('li', 'step st-' + st.state + (st.id === 'gmail' || st.id === 'proactive' ? ' extra' : ''));
      const head = el('div', 'step-head');
      head.append(el('span', 'step-n', String(i + 1)), el('h3', null, st.title),
        badge(st.state === 'done' ? 'ok' : st.state === 'action' ? 'warn' : 'off', START_LABEL[st.state]));
      li.append(head, el('p', 'step-detail', st.detail));
      if (st.caps) {
        const tags = el('div', 'taglist');
        for (const c of START_CAPS) tags.append(el('span', 'tag ' + (st.caps.have.includes(c) ? 'cap-on' : 'cap-off'), c + (st.caps.have.includes(c) ? ': yes' : ': no')));
        li.append(tags);
      }
      if (st.command) li.append(el('code', 'cmd', st.command));
      if (st.examples) {
        const ul = el('ul', 'examples');
        for (const ex of st.examples) {
          const b = el('button', 'btn example', ex);
          b.type = 'button';
          b.addEventListener('click', () => fillExample(ex));
          const item = el('li');
          item.append(b);
          ul.append(item);
        }
        li.append(ul);
      }
      ol.append(li);
    });
    $('start-sum').textContent = startIsReady ? 'Everything is ready - message your bot' : '';
    const sub = $('start-sub');
    sub.textContent = startIsReady ? '' : steps.slice(0, 3).filter((x) => x.state === 'done').length + ' of 3 setup steps done';
    $('start-card').classList.toggle('ready', startIsReady);
    applyStartCollapse();
    const changes = startChanges(startPrev, steps);
    if (changes.length) $('start-live').textContent = changes.join('. ') + '.';
    startPrev = steps;
  }
  $('start-toggle').addEventListener('click', () => {
    try { sessionStorage.setItem(START_KEY, startExpanded() ? '0' : '1'); } catch { /* storage blocked */ }
    applyStartCollapse();
  });


  // ---- Live view, activity, approvals, proactive ----
  const SIDE_MS = 4000;
  const LIVE_MS = 1500;
  let liveTimer = null; let sideTimer = null; let liveBusy = false; let sideBusy = false;
  let livePaused = false; let liveBlob = null; let liveDataMode = false; let liveUrl = ''; let liveTakenAt = 0; let liveAbsent = false; let liveFailures = 0;
  let activity = []; let activitySince = '';
  let apprAbsent = false; let apprMode; let apprPending = false; let pageAbsent = false;
  const stopLive = () => { clearTimeout(liveTimer); liveTimer = null; clearInterval(sideTimer); sideTimer = null; };

  async function authedFetch(path, init) {
    return fetch(path, Object.assign({ cache: 'no-store', signal: AbortSignal.timeout(10000) }, init, { headers: Object.assign({ Authorization: 'Bearer ' + token }, (init && init.headers) || {}) }));
  }
  // Like api() but silent in the request log (these poll every few seconds) and tolerant of a missing feature.
  async function quiet(method, path, body) {
    const res = await authedFetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    if (res.status === 401 || res.status === 403) throw Object.assign(new Error('Token rejected.'), { status: res.status });
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) throw Object.assign(new Error(isObj(data) && typeof data.error === 'string' ? data.error : 'HTTP ' + res.status), { status: res.status });
    return data;
  }
  const pageVisible = () => !document.hidden && !$('dash').hidden;
  const liveVisible = () => pageVisible() && paneShown('live');

  function setLiveState(msg, offline) {
    const m = $('live-msg');
    m.textContent = msg;
    $('live-frame').classList.toggle('offline', !!offline);
  }
  function renderLiveAge() {
    if (liveAbsent || !liveTakenAt) return;
    $('live-age').textContent = livePaused ? 'Paused. ' + ageText(liveTakenAt, Date.now()) : ageText(liveTakenAt, Date.now());
  }
  async function liveTick() {
    liveTimer = null;
    if (liveBusy || livePaused || liveAbsent || !token) return;
    if (!liveVisible()) return; // resumed by visibilitychange
    liveBusy = true;
    try {
      const res = await authedFetch('/api/live/screen');
      if (res.status === 401 || res.status === 403) { signOut('Token rejected by the server.'); return; }
      if (res.status === 404) { liveAbsent = true; $('live-card').hidden = true; return; }
      if (!res.ok) {
        liveFailures++;
        setLiveState('The sandbox desktop is offline or not responding. Start the sandbox machine with npm run vm:up. Retrying…', true);
        $('live-age').textContent = liveTakenAt ? 'Last frame: ' + ageText(liveTakenAt, Date.now()).replace('Updated ', '') : '';
      } else {
        const blob = await res.blob();
        if (!/^image\//.test(blob.type)) throw new Error('not an image');
        liveBlob = blob;
        if (liveDataMode) showDataUrl(blob);
        else {
          const next = URL.createObjectURL(blob);
          const old = liveUrl;
          $('live-img').src = next;
          liveUrl = next;
          if (old) URL.revokeObjectURL(old);
        }
        liveTakenAt = Number(res.headers.get('X-Taken-At')) || Date.now();
        liveFailures = 0;
        $('live-img').hidden = false;
        setLiveState('', false);
        renderLiveAge();
      }
    } catch {
      liveFailures++;
      setLiveState('Could not reach the server for a frame. Retrying…', true);
    } finally {
      liveBusy = false;
      if (!livePaused && !liveAbsent && token && liveVisible()) liveTimer = setTimeout(liveTick, Math.min(15000, LIVE_MS * (1 + liveFailures)));
    }
  }
  // If a strict CSP lacks blob: in img-src the object URL fails to load; fall back to a data: URL for the same frame.
  function showDataUrl(blob) {
    const fr = new FileReader();
    fr.onload = () => { if (typeof fr.result === 'string' && blob === liveBlob) $('live-img').src = fr.result; };
    fr.readAsDataURL(blob);
  }
  const sampler = document.createElement('canvas');
  sampler.width = 32; sampler.height = 18;
  function checkIdle() {
    let idle = false;
    try {
      const img = $('live-img');
      const ctx = sampler.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, sampler.width, sampler.height);
      idle = isBlackFrame(ctx.getImageData(0, 0, sampler.width, sampler.height).data);
    } catch { idle = false; /* canvas blocked: no overlay */ }
    $('live-idle').hidden = !idle;
  }
  $('live-img').addEventListener('load', checkIdle);
  $('live-img').addEventListener('error', () => {
    if (!liveDataMode && liveBlob) { liveDataMode = true; showDataUrl(liveBlob); if (liveUrl) { URL.revokeObjectURL(liveUrl); liveUrl = ''; } }
  });
  function kickLive() { if (!liveTimer && !liveBusy && !livePaused && !liveAbsent && liveVisible()) liveTimer = setTimeout(liveTick, 0); }

  function renderActivity() {
    const ul = $('act-list');
    ul.replaceChildren();
    $('act-empty').hidden = activity.length > 0;
    for (const a of activity) {
      const li = el('li', 'act');
      const d = new Date(a.at);
      li.append(el('time', 'act-t', isNaN(d) ? '' : d.toLocaleTimeString()), badge(activityKind(a.type), a.summary));
      ul.append(li);
    }
  }
  function renderApprovals(list, mode) {
    const ul = $('appr-list');
    const prevFocus = ul.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    ul.replaceChildren();
    $('appr-empty').hidden = list.length > 0;
    apprPending = list.length > 0;
    for (const id of ['appr-count', 'tab-count']) { const c = $(id); c.textContent = countText(list.length); c.hidden = !list.length; c.setAttribute('aria-label', list.length + ' waiting'); }
    $('appr-card').classList.toggle('urgent', list.length > 0);
    renderBanner(list);
    for (const a of list) {
      const li = el('li', 'appr');
      li.append(el('div', 'appr-text', a.summary));
      if (a.category || a.tool) li.append(el('div', 'tl', [a.category, a.tool].filter(Boolean).join(' · ')));
      const row = el('div', 'row appr-actions');
      for (const [decision, label, cls] of [['approved', 'Approve', 'btn btn-primary'], ['denied', 'Deny', 'btn btn-danger']]) {
        const b = el('button', cls, label);
        b.type = 'button';
        b.dataset.id = a.id;
        b.setAttribute('aria-label', label + ': ' + a.summary);
        b.addEventListener('click', () => resolveApproval(a.id, decision, row));
        row.append(b);
      }
      li.append(row);
      ul.append(li);
    }
    if (prevFocus) { const b = ul.querySelector('button'); if (b) b.focus(); }
    if (modeValid(mode)) { apprMode = mode; $('appr-mode').value = mode; syncModeUi(); }
  }
  function renderBanner(list) {
    const box = $('appr-banner');
    const key = list.map((a) => a.id).join(',');
    if (box.dataset.key === key) return;
    box.dataset.key = key;
    box.replaceChildren();
    box.hidden = list.length === 0;
    if (!list.length) return;
    box.append(el('strong', null, list.length === 1 ? 'The assistant needs your approval' : list.length + ' actions need your approval'));
    for (const a of list.slice(0, 3)) {
      const item = el('div', 'appr-b-item');
      item.append(el('span', 'appr-text', a.summary));
      const row = el('div', 'appr-actions');
      for (const [decision, label, cls] of [['approved', 'Approve', 'btn btn-primary'], ['denied', 'Deny', 'btn btn-danger']]) {
        const b = el('button', cls, label);
        b.type = 'button';
        b.setAttribute('aria-label', label + ': ' + a.summary);
        b.addEventListener('click', () => resolveApproval(a.id, decision, row));
        row.append(b);
      }
      item.append(row);
      box.append(item);
    }
    if (list.length > 3) box.append(el('span', 'fine', '+ ' + (list.length - 3) + ' more in the Approvals panel'));
  }
  function syncModeUi() {
    const sel = $('appr-mode').value;
    const w = $('appr-warn');
    w.textContent = modeInfo(sel).warn;
    w.hidden = !modeInfo(sel).warn;
    setOff($('appr-apply'), sel === apprMode);
  }
  async function resolveApproval(id, decision, row) {
    for (const b of row.querySelectorAll('button')) setOff(b, true);
    for (const b of document.querySelectorAll('.appr-actions button')) setOff(b, true);
    try {
      await quiet('POST', '/api/approvals/resolve', { id, decision });
      $('appr-msg').textContent = decision === 'approved' ? 'Approved.' : 'Denied.';
    } catch (e) {
      if (e.status === 401 || e.status === 403) { signOut('Token rejected by the server.'); return; }
      $('appr-msg').textContent = 'Could not resolve: ' + e.message;
    }
    $('appr-banner').dataset.key = '';
    sidePoll();
  }
  async function applyMode() {
    const mode = $('appr-mode').value;
    if (!modeValid(mode) || isOff($('appr-apply'))) return;
    setOff($('appr-apply'), true);
    try {
      await quiet('POST', '/api/settings/approval-mode', { mode });
      apprMode = mode;
      $('appr-msg').textContent = 'Approval mode set: ' + modeInfo(mode).label + '.';
    } catch (e) {
      if (e.status === 401 || e.status === 403) { signOut('Token rejected by the server.'); return; }
      $('appr-msg').textContent = 'Could not change the mode: ' + e.message;
    }
    syncModeUi();
  }

  async function sidePoll() {
    if (sideBusy || !token || !pageVisible()) return;
    sideBusy = true;
    try {
      if (!$('act-card').hidden || !$('act-card').dataset.absent) {
        try {
          const r = await quiet('GET', '/api/live/activity' + (activitySince ? '?since=' + encodeURIComponent(activitySince) : ''));
          const items = Array.isArray(r) ? r : isObj(r) && Array.isArray(r.events) ? r.events : isObj(r) && Array.isArray(r.activity) ? r.activity : [];
          activity = mergeActivity(activity, items, 50);
          activitySince = newestAt(activity) || activitySince;
          $('act-card').hidden = false; $('act-card').dataset.absent = '';
          renderActivity();
        } catch (e) { if (e.status === 404) { $('act-card').hidden = true; $('act-card').dataset.absent = '1'; } else if (e.status === 401 || e.status === 403) throw e; }
      }
      if (!pageAbsent && !livePaused && liveVisible()) {
        try {
          const r = await quiet('GET', '/api/live/page');
          const idle = !r || r.idle || !r.text;
          $('page-url').textContent = !idle && r.url ? ' ' + r.url : '';
          $('page-text').textContent = idle ? 'Nothing open yet.' : r.text + (r.truncated ? '\n\n[cut short]' : '');
        } catch (e) { if (e.status === 404) { pageAbsent = true; $('page-card').hidden = true; } else if (e.status === 401 || e.status === 403) throw e; }
      }
      if (!apprAbsent) {
        try {
          const r = await quiet('GET', '/api/approvals');
          $('appr-card').hidden = false;
          renderApprovals(approvalList(r), approvalMode(r, lastStatus));
        } catch (e) { if (e.status === 404) { apprAbsent = true; $('appr-card').hidden = true; $('appr-banner').hidden = true; } else if (e.status === 401 || e.status === 403) throw e; }
      }
    } catch (e) { if (e.status === 401 || e.status === 403) signOut('Token rejected by the server.'); }
    finally { sideBusy = false; }
  }

  let proAbsent = false; let goalsAbsent = false;
  async function loadProactive() {
    let p = null; let g = null;
    if (!proAbsent) { try { p = await quiet('GET', '/api/proactive/status'); } catch (e) { if (e.status === 404) proAbsent = true; else if (e.status === 401 || e.status === 403) return; } }
    if (!goalsAbsent) { try { g = await quiet('GET', '/api/goals'); } catch (e) { if (e.status === 404) goalsAbsent = true; else if (e.status === 401 || e.status === 403) return; } }
    proactiveData = isObj(p) ? p : null;
    const card = $('pro-card');
    if (proAbsent && goalsAbsent) { card.hidden = true; return; }
    if (!isObj(p) && g === null) { card.hidden = true; return; }
    card.hidden = false;
    const sum = proactiveLines(p, g);
    kv($('pro-dl'), sum.lines.length ? sum.lines.map(([k, v]) => [k, k === 'Last check' ? fmtWhen(v) : v]) : [['Proactive', 'not reported']]);
    const ul = $('goals-list');
    ul.replaceChildren();
    $('goals-head').textContent = sum.haveGoals ? 'Goals: ' + sum.openCount + ' open' : '';
    $('goals-head').hidden = !sum.haveGoals;
    for (const x of sum.goals) { const li = el('li'); li.append(el('span', null, x.title + ' '), badge('off', x.status)); ul.append(li); }
    if (sum.haveGoals && !sum.goals.length) ul.append(el('li', 'muted', 'No open goals.'));
    if (lastStatus) renderGetStarted(lastStatus);
  }

  function startLive() {
    liveAbsent = false;
    kickLive();
    if (!sideTimer) { sideTimer = setInterval(sidePoll, SIDE_MS); sidePoll(); }
  }
  function setPaused(p) {
    livePaused = p;
    const b = $('live-pause');
    b.textContent = p ? 'Resume' : 'Pause';
    b.setAttribute('aria-pressed', String(p));
    if (p) { clearTimeout(liveTimer); liveTimer = null; renderLiveAge(); } else kickLive();
  }
  $('live-pause').addEventListener('click', () => setPaused(!livePaused));
  $('live-full').addEventListener('click', () => {
    const f = $('live-frame');
    if (document.fullscreenElement) document.exitFullscreen(); else if (f.requestFullscreen) f.requestFullscreen().catch(() => { $('live-msg').textContent = 'Fullscreen is not available in this browser.'; });
    else $('live-msg').textContent = 'Fullscreen is not available in this browser.';
  });
  $('appr-mode').addEventListener('change', syncModeUi);
  $('appr-apply').addEventListener('click', applyMode);
  document.addEventListener('visibilitychange', () => { if (document.hidden) { clearTimeout(liveTimer); liveTimer = null; } else { kickLive(); sidePoll(); } });
  setInterval(renderLiveAge, 1000);

  function render(s) {
    if (!isObj(s)) throw new Error('Unexpected status response.');
    $('app-name').textContent = typeof s.name === 'string' && s.name ? s.name : '';
    renderWarnings(s.warnings);
    lastStatus = s;
    renderGetStarted(s);
    renderModel(s.model);
    renderSms(s.sms);
    renderUsage(s.usage);
    renderAuto(s.autonomy);
    renderTelegram(s.telegram);
    renderGoogleAuth(s.googleAuth);
    renderConnectors(s.connectors);
    renderRemote(findConn(s.connectors, 'remote'));
    renderGuiLine(findConn(s.connectors, 'gui'));
    renderSpending(s.orders);
    renderModels(s.models);
    renderReminders(s.reminders);
    renderJobs(s.jobs, s.jobsTotal);
    renderStuck(s);
  }

  async function refresh() {
    if (busy || !token) return;
    busy = true;
    try {
      const s = await api('GET', '/api/status');
      render(s);
      const firstLogin = !$('auth-panel').hidden;
      $('auth-panel').hidden = true;
      $('dash').hidden = false;
      $('signout-btn').hidden = false;
      $('refresh-btn').disabled = false;
      setConn('ok', 'Server connected');
      syncLayout();
      loadHistory();
      if (firstLogin) { $('main').focus(); if (wideMq.matches) $('chat-input').focus(); }
      if (!timer) timer = setInterval(refresh, POLL_MS);
      loadProactive();
      startLive();
    } catch (e) {
      if (e.status === 401 || e.status === 403) { signOut('Token rejected by the server.'); }
      else if (e.network) { setConn('bad', 'Server unreachable (data may be stale)'); if ($('dash').hidden) showAuth('Server unreachable. Is it running?'); }
      else { setConn('bad', 'Status error'); if ($('dash').hidden) showAuth('Status failed: ' + e.message); }
    } finally { busy = false; }
  }

  // ---- Chat ----
  let historyLoaded = false; let sending = false;
  const bubbles = () => $('transcript').querySelectorAll('.m:not(.typing)');
  function syncEmpty() {
    const none = bubbles().length === 0;
    $('chat-empty').hidden = !none;
    $('chat-chips').hidden = !none;
  }
  function toBottom() { const t = $('transcript'); t.scrollTop = t.scrollHeight; }
  function bubble(role, text, at) {
    const d = el('div', 'm ' + (role === 'user' ? 'user' : 'bot'));
    d.append(el('div', 'm-text', text));
    const st = stampText(at === undefined ? Date.now() : at, Date.now());
    if (st) {
      const t = el('time', 'm-time', st);
      const dt = new Date(at === undefined ? Date.now() : at);
      if (!isNaN(dt)) t.dateTime = dt.toISOString();
      d.append(t);
    }
    return d;
  }
  function addBubble(role, text, at) {
    const d = bubble(role, text, at);
    const typing = $('transcript').querySelector('.typing');
    if (typing) typing.before(d); else $('transcript').append(d);
    syncEmpty(); toBottom();
    return d;
  }
  function showTyping(on) {
    const t = $('transcript');
    const old = t.querySelector('.typing');
    if (old) old.remove();
    if (!on) return;
    const d = el('div', 'm bot typing');
    d.append(el('span', 'dots'), el('span', 'sr', 'The assistant is typing…'));
    d.firstChild.append(el('i'), el('i'), el('i'));
    t.append(d); toBottom();
  }
  function resetChat() {
    historyLoaded = false; sending = false;
    for (const b of bubbles()) b.remove();
    showTyping(false);
    const t = $('chat-send'); if (t) t.disabled = false;
    syncEmpty();
  }
  async function loadHistory() {
    if (historyLoaded || !token) return;
    historyLoaded = true;
    try {
      const r = await quiet('GET', '/api/chat/history');
      const msgs = historyMessages(r);
      if (bubbles().length || !msgs.length) return;
      const frag = document.createDocumentFragment();
      for (const m of msgs) frag.append(bubble(m.role, m.content, m.at));
      $('transcript').prepend(frag);
      syncEmpty(); toBottom();
    } catch (e) {
      if (e.status === 401 || e.status === 403) signOut('Token rejected by the server.');
      /* 404 or anything else: start with an empty chat */
    }
  }
  function failNote(b, msg, text) {
    b.classList.add('failed');
    const note = el('div', 'm-fail');
    note.append(el('span', null, 'Not delivered: ' + msg + ' '));
    const r = el('button', 'btn btn-retry', 'Retry');
    r.type = 'button';
    r.addEventListener('click', () => { note.remove(); b.classList.remove('failed'); send(text, b); });
    note.append(r);
    b.append(note);
    toBottom();
    r.focus();
  }
  async function send(text, existing) {
    if (sending) return;
    sending = true;
    $('chat-send').disabled = true;
    const b = existing || addBubble('user', text);
    showTyping(true);
    try {
      const r = await api('POST', '/api/chat', { text, conversationId: 'console' });
      showTyping(false);
      if (isObj(r) && typeof r.reply === 'string') addBubble('assistant', r.reply);
      else failNote(b, 'the server returned no reply.', text);
    } catch (e) {
      showTyping(false);
      if (e.status === 401 || e.status === 403) { signOut('Token rejected by the server.'); return; }
      failNote(b, e.message, text);
    } finally {
      sending = false;
      $('chat-send').disabled = false;
      if (!document.activeElement || document.activeElement === document.body) $('chat-input').focus();
      refresh();
    }
  }
  function growInput() { const i = $('chat-input'); i.style.height = 'auto'; i.style.height = Math.min(i.scrollHeight + 2, 160) + 'px'; }

  // ---- Layout: tabs below 1000px, one settings area ----
  const wideMq = window.matchMedia('(min-width:' + WIDE_PX + 'px)');
  const paneShown = (name) => wideMq.matches || $('dash').dataset.tab === name;
  function setSettings(open) {
    const s = $('settings'); const b = $('settings-toggle');
    s.hidden = !open;
    b.setAttribute('aria-expanded', String(open));
    b.textContent = open ? 'Hide status and settings' : 'Status and settings';
  }
  function syncLayout() {
    $('tabbar').hidden = wideMq.matches || $('dash').hidden;
    if (!wideMq.matches) setSettings($('dash').dataset.tab === 'status');
  }
  function setTab(t) {
    if (!tabValid(t)) return;
    $('dash').dataset.tab = t;
    for (const b of document.querySelectorAll('.tab')) { if (b.dataset.tab === t) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
    syncLayout();
    if (t === 'live') { kickLive(); sidePoll(); }
    if (t === 'chat') toBottom();
    window.scrollTo(0, 0);
  }
  for (const b of document.querySelectorAll('.tab')) b.addEventListener('click', () => setTab(b.dataset.tab));
  $('settings-toggle').addEventListener('click', () => setSettings($('settings').hidden));
  wideMq.addEventListener('change', () => { syncLayout(); if (wideMq.matches) kickLive(); });
  for (const ex of START_EXAMPLES) {
    const b = el('button', 'btn chip', ex);
    b.type = 'button';
    b.addEventListener('click', () => fillExample(ex));
    $('chat-chips').append(b);
  }

  $('auth-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const v = $('token-input').value.trim();
    if (!v) return;
    token = v;
    sessionStorage.setItem(KEY, v);
    $('token-input').value = '';
    $('auth-msg').textContent = '';
    setConn('warn', 'Connecting…');
    refresh();
  });
  $('signout-btn').addEventListener('click', () => signOut('Token forgotten.'));
  $('refresh-btn').addEventListener('click', refresh);
  $('gauth-btn').addEventListener('click', beginGoogleAuth);
  $('gdis-btn').addEventListener('click', openConfirm);
  $('gdis-yes').addEventListener('click', confirmDisconnect);
  $('gdis-no').addEventListener('click', () => closeConfirm(true));
  $('gdis-confirm').addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeConfirm(true); });
  $('chat-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const inp = $('chat-input');
    const text = inp.value.trim();
    if (!text || sending) return;
    inp.value = '';
    growInput();
    send(text);
  });
  $('chat-input').addEventListener('input', growInput);
  $('chat-input').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); $('chat-form').requestSubmit(); }
  });
  syncEmpty();

  // "npm run vm:dashboard" opens /#code=...: take it out of the address bar, then trade it for the token.
  const code = new URLSearchParams(location.hash.slice(1)).get('code');
  const begin = (msg) => { if (token) { setConn('warn', 'Connecting…'); refresh(); } else showAuth(msg || ''); };
  if (code) {
    history.replaceState(null, '', location.pathname);
    fetch('/api/login-code/redeem', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('expired'))))
      .then((d) => { token = d.token; sessionStorage.setItem(KEY, token); begin(); })
      .catch(() => begin('That sign-in link has expired. Run npm run vm:dashboard again.'));
  } else begin();
})();

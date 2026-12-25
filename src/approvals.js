import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

// Owner approval gate. connectors/index.js calls gate(name, args, ctx) before every tool runs.
// Modes: sensitive (default) asks for risky categories, all asks for every state-changing tool,
// none never asks (sensitive calls are still audited as approval_skipped).

export const MODES = ['minimal', 'sensitive', 'none', 'all'];
// minimal (default): only things done in your name or with your money: messages and emails, public posts, uploads, purchases.
const MINIMAL_CATEGORIES = new Set(['send', 'money', 'post']);
export const CATEGORIES = ['send', 'money', 'delete', 'shell', 'login', 'calendar', 'post', 'consult', 'tainted'];
export const TAINT_MS = 10 * 60 * 1000;
const MAX_PENDING = 20;
const SUMMARY_MAX = 300;
const SETTINGS_FILE = 'settings.json';
const TAINT_NOTE = 'This follows content from an email or web page (untrusted).';

// ---------- text helpers ----------
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
export function clean(value, max = 200) {
  let s = typeof value === 'string' ? value : value == null ? '' : String(value);
  s = s.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, Math.max(0, max - 1)) + '…' : s;
}
export function redact(text) {
  return String(text)
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(--?(?:password|passwd|pass|pwd|token|secret|api[-_]?key|auth)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi, '$1[REDACTED]')
    .replace(/((?:[A-Za-z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_?KEY|PRIVATE_?KEY)|authorization|cookie)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&|]+)/gi, '$1[REDACTED]')
    .replace(/(:\/\/[^\s:@\/]+:)[^\s@\/]+@/g, '$1[REDACTED]@')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{15,}|xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,})\b/g, '[REDACTED]');
}
const safe = (value, max) => redact(clean(value, max * 2)).slice(0, max);
const SECRET_KEY = /pass(word|wd)?|secret|token|authorization|cookie|api[_-]?key|private[_-]?key|totp|credential/i;

function isPlain(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isPlain(value)) return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
export function hashCall(name, args) {
  return createHash('sha256').update(`${name}\u0000${stable(args ?? {})}`).digest('hex');
}

// ---------- shell command analysis ----------
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'nohup', 'time', 'nice', 'ionice', 'command', 'builtin', 'exec', 'xargs', 'stdbuf', 'setsid', 'timeout', 'busybox']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'eval', 'pwsh', 'powershell', 'cmd']);
const SYSTEM_PATH = /^\/(?:etc|boot|bin|sbin|usr|lib|lib64|sys|proc|var\/lib|dev\/(?:sd|nvme|vd|hd|mmcblk|disk|mem|kmem))/i;

function splitSegments(command) {
  // Split on ; & && || | newlines, $( ) and backticks, respecting nothing fancy: we only need command positions.
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) { cur += c; if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === ';' || c === '\n' || c === '\r' || c === '|' || c === '`' || c === '(' || c === ')' || (c === '&' && command[i + 1] !== '>' && command[i - 1] !== '>')) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map(s => s.trim()).filter(Boolean);
}
const unquote = w => w.replace(/^(["'])(.*)\1$/s, '$2');
function words(segment) { return (segment.match(/"[^"]*"|'[^']*'|\S+/g) || []).map(unquote); }
const baseName = w => w.replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');


// Exfiltration-shaped commands: uploads, raw sockets, inline network code, remote copies.
const INTERPRETERS = /^(python[0-9.]*|py|node|nodejs|deno|bun|perl|ruby|php|lua|pwsh|powershell)$/;
const NET_CODE = /require\(\s*['"](?:node:)?(?:https?|net|tls|dgram|http2)['"]\s*\)|\bimport\s+(?:socket|requests|urllib|http)\b|\b(socket|requests|urllib|http\.client|httplib|httpx|aiohttp|urlopen|net\.connect|net\.socket|createconnection|https?\.(?:request|get|post)|fetch\s*\(|xmlhttprequest|websocket|tcpsocket|net::|lwp|io\.socket|fsockopen|invoke-webrequest|invoke-restmethod|iwr|irm|system\.net|webclient|dgram)/i;
const REMOTE_SPEC = /^(?:[^\/\\\s:@-][^\/\\\s:]*@)?[^\/\\\s:@]+:(?!\/\/)|^[a-z][a-z0-9+.-]*:\/\//i;
function networkReason(cmd, args, lower, segment) {
  if (cmd === 'curl') {
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      const next = args[j + 1] ?? '';
      if (/^(?:-d|--data|--data-binary|--data-raw|--data-urlencode|--json)$/.test(a) && /^@|^[^=]*=@/.test(next)) return 'curl upload of a file (-d @)';
      if (/^(?:--data(?:-binary|-raw|-urlencode)?|--json)=.*@/.test(a) || /^-d@/.test(a)) return 'curl upload of a file (-d @)';
      if (a === '-T' || a === '--upload-file' || /^-T./.test(a) || /^--upload-file=/.test(a)) return 'curl upload (-T)';
      if ((a === '-F' || a === '--form') && /=[@<]/.test(next)) return 'curl form upload of a file (-F)';
      if (/^(?:-F|--form)=?.*=[@<]/.test(a) && a !== '-F' && a !== '--form') return 'curl form upload of a file (-F)';
    }
  }
  if (cmd === 'wget' && lower.some(a => /^--(post-file|body-file|post-data|body-data)\b/.test(a))) return 'wget upload (--post-file)';
  if (['nc', 'ncat', 'netcat', 'nc.traditional', 'socat', 'telnet', 'openssl', 'sftp', 'ftp', 'tftp'].includes(cmd)) {
    if (cmd !== 'openssl' || lower[0] === 's_client') return `network tool (${cmd})`;
  }
  if ((cmd === 'scp' || cmd === 'rsync') && args.some(a => !a.startsWith('-') && REMOTE_SPEC.test(a) && !/^[A-Za-z]:[\\/]/.test(a))) return `${cmd} to a remote host`;
  if (INTERPRETERS.test(cmd)) {
    const inline = lower.some(a => /^-[a-z]*[cerE]$/i.test(a) || a === '-' || a === '-command' || a === '--eval' || a === '-ec');
    const body = args.join(' ');
    if ((inline || /<</.test(segment)) && NET_CODE.test(body)) return `inline ${cmd} code using the network`;
  }
  return null;
}

function segmentReason(segment, depth) {
  const raw = words(segment);
  // Drop leading VAR=val assignments and wrapper commands.
  let i = 0;
  while (i < raw.length) {
    const w = raw[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i++; continue; }
    if (WRAPPERS.has(baseName(w))) {
      i++;
      while (i < raw.length && (raw[i].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw[i]) || (WRAPPERS.has(baseName(raw[i - 1] || '')) && /^\d+[smhd]?$/.test(raw[i])))) i++;
      continue;
    }
    break;
  }
  const rest = raw.slice(i);
  if (!rest.length) return null;
  const cmd = baseName(rest[0]);
  const args = rest.slice(1);
  const lower = args.map(a => a.toLowerCase());
  const flagsOf = a => a.filter(x => /^-/.test(x));

  if (SHELLS.has(cmd) && depth < 3) {
    const idx = args.findIndex(a => /^-[a-z]*c$/i.test(a) || /^-command$/i.test(a) || /^\/c$/i.test(a));
    const inner = idx >= 0 ? args.slice(idx + 1).join(' ') : cmd === 'eval' ? args.join(' ') : '';
    if (inner) { const r = commandReason(inner, depth + 1); if (r) return r; }
  }
  if (cmd === 'rm') {
    if (flagsOf(args).some(f => /^-[a-z]*r[a-z]*$/i.test(f) && !f.startsWith('--') || f === '--recursive')) return 'recursive delete (rm -r)';
  }
  const netReason = networkReason(cmd, args, lower, segment);
  if (netReason) return netReason;
  if (cmd === 'shred') return 'shred files';
  if (cmd === 'find' && lower.includes('-delete')) return 'find -delete';
  if (cmd === 'mkfs' || cmd.startsWith('mkfs.')) return 'format filesystem (mkfs)';
  if (cmd === 'dd' && lower.some(a => a.startsWith('of='))) return 'raw disk write (dd of=)';
  if (cmd === 'format' || cmd === 'format-volume' || cmd === 'diskpart' || cmd === 'fdisk' || cmd === 'parted' || cmd === 'wipefs') return 'format/partition disk';
  if (['shutdown', 'reboot', 'halt', 'poweroff', 'restart-computer', 'stop-computer'].includes(cmd) || (cmd === 'init' && ['0', '6'].includes(lower[0])) || (cmd === 'systemctl' && lower.some(a => ['poweroff', 'reboot', 'halt'].includes(a)))) return 'shutdown/reboot';
  if (cmd === 'chmod' && lower.some(a => /^-[a-z]*r/i.test(a) || a === '--recursive') && lower.includes('777')) return 'chmod -R 777';
  if (cmd === 'git' && lower[0] === 'push' && lower.some(a => a === '-f' || a === '--force' || a.startsWith('--force-with-lease') || /^\+/.test(a))) return 'git force push';
  if (cmd === 'git' && lower[0] === 'clean' && lower.some(a => /^-[a-z]*f/.test(a))) return 'git clean -f';
  if (cmd === 'git' && lower[0] === 'reset' && lower.includes('--hard')) return 'git reset --hard';
  if (cmd === 'killall' || cmd === 'pkill' || cmd === 'taskkill' && lower.some(a => a === '/f' || a === '/im') || cmd === 'stop-process' && lower.some(a => a === '-name' || a === '-force')) return 'mass kill';
  if (cmd === 'kill' && lower.some(a => a === '-1' || a === '1' || a === '0')) return 'mass kill';
  if (cmd === 'remove-item' || cmd === 'ri' || cmd === 'del' || cmd === 'erase' || cmd === 'rd' || cmd === 'rmdir') {
    if (cmd === 'remove-item' || cmd === 'ri') { if (lower.some(a => /^-r(e(c(u(r(se?)?)?)?)?)?$/.test(a))) return 'PowerShell Remove-Item -Recurse'; }
    else if (lower.some(a => a === '/s' || a === '/q')) return 'recursive delete (Windows)';
  }
  if (cmd === 'reg' && ['add', 'delete', 'import', 'load', 'restore', 'copy'].includes(lower[0])) return 'registry edit';
  if (cmd === 'regedit' || cmd === 'regedit32') return 'registry edit';
  if (['set-itemproperty', 'new-itemproperty', 'remove-itemproperty', 'remove-item', 'new-item', 'sp', 'ni'].includes(cmd) && lower.some(a => /^(hklm|hkcu|hkcr|hku|registry::)/i.test(a))) return 'registry edit';
  if ((cmd === 'iex' || cmd === 'invoke-expression') && /\b(iwr|irm|curl|wget|invoke-webrequest|invoke-restmethod|downloadstring)\b/i.test(args.join(' '))) return 'download and execute';
  // Redirect that truncates a system path.
  const redir = /(?:^|[^>0-9&])>{1,2}\|?\s*(["']?)(\/[^\s"';&|]*)/g;
  let m;
  while ((m = redir.exec(segment))) { if (SYSTEM_PATH.test(m[2])) return `redirect overwrites system path ${m[2].slice(0, 40)}`; }
  return null;
}

export function commandReason(command, depth = 0) {
  const text = String(command ?? '');
  if (!text.trim()) return null;
  // Whole-string patterns that span pipes.
  if (/\b(?:curl|wget|fetch|iwr|irm|invoke-webrequest)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i.test(text)) return 'pipe download into shell';
  if (/\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:python[0-9.]*|perl|ruby|node|iex)\b/i.test(text)) return 'pipe download into interpreter';
  if (/\b(?:iex|invoke-expression)\b[^\n]*\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring)\b/i.test(text)) return 'download and execute';
  if (/\/dev\/(?:tcp|udp)\//.test(text)) return 'raw network redirect (/dev/tcp)';
  if (/\b(?:python[0-9.]*|node|nodejs|perl|ruby|php)\b[^\n]*(?:<<|\s-[a-zA-Z]*[ceE]\b|\s-\s*$)/i.test(text) && NET_CODE.test(text)) return 'inline code using the network';
  if (/\bdrop\s+(?:table|database|schema)\b/i.test(text)) return 'SQL DROP';
  if (/\btruncate\s+table\b/i.test(text)) return 'SQL TRUNCATE';
  if (/:\(\)\s*\{\s*:\|:&?\s*\}\s*;?\s*:/.test(text)) return 'fork bomb';
  if (/\bxargs\b[^|;&]*\b(?:rm|kill)\b/.test(text) && /\|\s*xargs\b/.test(text) && /\brm\b[^|;&]*-[a-z]*r/i.test(text)) return 'recursive delete (xargs rm -r)';
  for (const seg of splitSegments(text)) { const r = segmentReason(seg, depth); if (r) return r; }
  return null;
}

// ---------- tool classification ----------
const READ_ONLY = [
  /^memory_(get|search|list)$/, /^workspace_(read|list)$/, /^web_fetch$/, /^(mail|gmail)_(recent|read|search)$/, /^agenda_upcoming$/,
  /^calendar_(list|upcoming)$/, /^remote_fs_(list|read)$/, /^remote_(browser|desktop)_(screenshot|text|ui_tree)$/, /^browser_(screenshot|text)$/,
  /^reminder_list$/, /^goal_list$/, /^task_status$/, /^secrets_list$/, /^github_(list|read)_\w+$/, /^slack_(channels|history)$/, /^notion_(search|read_page)$/,
  /^send_(screenshot|file)$/, /^live_\w+$/,
];
const isReadOnly = name => READ_ONLY.some(r => r.test(name));

const SEND_TOOLS = /^(\w*upload\w*|gmail_send|mail_send|slack_send|slack_post\w*|slack_reply|github_create_issue|github_(create_)?comment\w*|github_add_comment|github_create_pr\w*|github_reply\w*|(sms|telegram|whatsapp|discord|teams|email)_send\w*|send_(email|sms|message|dm)\w*|notion_(create|share)\w*|gmail_(reply|forward|draft_send)\w*|mail_(reply|forward))$/;
const MONEY_TOOLS = /^(order_authorize|order_purchase\w*|\w*purchase\w*|\w*checkout\w*|\w*_pay(ment)?(_\w+)?|book_\w+|buy_\w+|price\w*)$/;
const DELETE_TOOLS = /^(remote_fs_write|remote_fs_(delete|remove|rm|move|rename|mkdir_overwrite)|fs_(delete|remove)\w*|workspace_(delete|remove)\w*|gmail_(trash|delete)\w*|mail_delete\w*|calendar_delete\w*|drive_(delete|trash)\w*|notion_(delete|archive)\w*|memory_forget_all)$/;
const LOGIN_TOOLS = /^(remote_browser_login|remote_type_secret|browser_login|secrets_use)$/;
const CALENDAR_TOOLS = /^calendar_(?!list$|upcoming$|list_\w+$)\w+$/;
const POST_TOOLS = /^(\w*publish\w*|post_\w+|tweet\w*|social_\w+|blog_\w+|public_\w+|github_(create_release|create_gist)\w*|notion_publish\w*)$/;
const CONSULT_TOOLS = /^(consult\w*|ask_(cloud|external|remote|expert)\w*|cloud_(model|llm)\w*|external_(model|llm)\w*|remote_model\w*)$/;
const SHELL_TOOLS = /^(shell_run|remote_shell)$/;
// Tools that can carry data out. While a conversation is tainted (it just read mail, a web page, ...) they need approval.
const OUTBOUND_TOOLS = /^(web_fetch|remote_browser_open|remote_browser_type|remote_desktop_type|remote_shell|shell_run|goal_create|goal_update|task_background|mail_send|gmail_send|slack_\w+|github_(?!list|read)\w+|notion_(?!search$|read_page$)\w+)$/;
export function isOutbound(name, args) {
  if (OUTBOUND_TOOLS.test(name) && !/^slack_(channels|history)$/.test(name)) return true;
  if (name === 'memory_set') return isPlain(args) && String(args.value ?? '').length > 200;
  return false;
}

function commandOf(args) {
  if (!isPlain(args)) return '';
  for (const k of ['command', 'cmd', 'script']) if (typeof args[k] === 'string') return args[k];
  return '';
}
const field = (args, ...keys) => { for (const k of keys) if (isPlain(args) && args[k] != null && typeof args[k] !== 'object') return args[k]; return ''; };

function genericSummary(name, args, max) {
  const parts = [];
  if (isPlain(args)) for (const [k, v] of Object.entries(args)) {
    if (SECRET_KEY.test(k)) { parts.push(`${clean(k, 30)}=[hidden]`); continue; }
    if (v == null || typeof v === 'object') continue;
    parts.push(`${clean(k, 30)}=${safe(v, 60)}`);
    if (parts.length >= 6) break;
  }
  return `${name}${parts.length ? ' ' + parts.join(', ') : ''}`.slice(0, max);
}

function summarize(name, args, category, extra = {}) {
  let text;
  switch (category) {
    case 'send': {
      const to = field(args, 'to', 'recipient', 'channel', 'repo', 'chat', 'number', 'phone');
      const subject = field(args, 'subject', 'title');
      const body = field(args, 'body', 'text', 'message', 'content');
      text = `${name}: to ${safe(to || '(unspecified)', 80)}${subject ? ` | subject: ${safe(subject, 80)}` : ''}${body ? ` | "${safe(body, 120)}${String(body).length > 120 ? '…' : ''}"` : ''}`;
      break;
    }
    case 'money': {
      const p = isPlain(args?.purchase) ? args.purchase : args;
      text = `${name}: ${safe(field(p, 'merchant', 'vendor', 'site') || '(unknown merchant)', 60)} $${safe(field(p, 'amountUsd', 'amount', 'price', 'total') || '?', 20)} ${safe(field(p, 'description', 'item') || '', 120)}`.trim();
      break;
    }
    case 'delete': {
      const content = isPlain(args) && typeof args.content === 'string' ? ` (writes ${args.content.length} chars, replaces existing)` : '';
      text = `${name}: ${safe(field(args, 'path', 'file', 'target') || '(no path)', 160)}${content}`;
      break;
    }
    case 'shell':
      text = `${name}: ${safe(commandOf(args), 200)}${extra.reason ? ` [${extra.reason}]` : ''}`;
      break;
    case 'login': {
      let host = '';
      try { host = field(args, 'url') ? new URL(String(field(args, 'url'))).host : ''; } catch { /* ignore */ }
      if (name === 'remote_type_secret') { text = `${name}: type the ${safe(field(args, 'field') || '?', 20)} of saved secret "${safe(field(args, 'secret', 'name') || '(unspecified)', 60)}" into the focused remote window`; break; }
      text = `${name}: log in with saved secret "${safe(field(args, 'secret', 'name') || '(unspecified)', 60)}"${host ? ` at ${safe(host, 80)}` : ''}`;
      break;
    }
    case 'calendar':
      text = `${name}: ${safe(field(args, 'summary', 'title') || '(untitled)', 100)} ${safe(field(args, 'start'), 40)} → ${safe(field(args, 'end'), 40)}`.trim();
      break;
    default:
      text = genericSummary(name, args, SUMMARY_MAX);
  }
  return text.length > SUMMARY_MAX ? text.slice(0, SUMMARY_MAX - 1) + '…' : text;
}

export function classify(name, args = {}) {
  name = typeof name === 'string' ? name : '';
  let category = null;
  let extra = {};
  if (SHELL_TOOLS.test(name)) {
    const reason = commandReason(commandOf(args));
    if (reason) { category = 'shell'; extra = { reason }; }
  } else if (LOGIN_TOOLS.test(name)) category = 'login';
  else if (SEND_TOOLS.test(name)) category = 'send';
  else if (MONEY_TOOLS.test(name) && !/^order_report$/.test(name)) category = 'money';
  else if (name === 'remote_browser_click' && isPlain(args) && isPlain(args.purchase)) category = 'money';
  else if (DELETE_TOOLS.test(name)) category = 'delete';
  else if (CALENDAR_TOOLS.test(name)) category = 'calendar';
  else if (POST_TOOLS.test(name)) category = 'post';
  else if (CONSULT_TOOLS.test(name)) category = 'consult';
  const sensitive = category !== null;
  const changesState = sensitive || !isReadOnly(name);
  return { sensitive, category, summary: summarize(name, args, category, extra), changesState, ...(extra.reason ? { reason: extra.reason } : {}) };
}

// ---------- settings persistence ----------
function readSettings(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return isPlain(parsed) ? parsed : {};
  } catch { return {}; }
}
function writeSettings(dir, path, settings) {
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) { try { unlinkSync(tmp); } catch { /* ignore */ } throw error; }
}

export function createApprovals({ config = {}, store, askOwner, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const dir = config.dataDir || null;
  const settingsPath = dir ? join(dir, SETTINGS_FILE) : null;
  const timeoutMs = Number.isFinite(config.approvalTimeoutMs) && config.approvalTimeoutMs > 0 ? config.approvalTimeoutMs : 600000;
  const fallback = MODES.includes(config.approvalMode) ? config.approvalMode : 'minimal';
  let persistError = null;
  let currentMode = fallback;
  if (settingsPath) {
    const saved = readSettings(settingsPath).approvalMode;
    if (MODES.includes(saved)) currentMode = saved;
  }
  const pendingMap = new Map(); // id -> entry
  const recentlyResolved = new Map();
  const counts = { requested: 0, approved: 0, denied: 0, timedOut: 0, skipped: 0, undelivered: 0, rejectedFull: 0 };

  async function audit(event) {
    try { await store?.audit?.(event); } catch { /* auditing must never break the gate */ }
  }
  const newId = () => { let id; do { id = randomBytes(4).toString('hex'); } while (pendingMap.has(id) || recentlyResolved.has(id)); return id; };

  function finish(entry, decision, reason, by) {
    if (entry.done) return false;
    entry.done = true;
    clearTimer(entry.timer);
    pendingMap.delete(entry.id);
    recentlyResolved.set(entry.id, decision);
    if (recentlyResolved.size > 200) recentlyResolved.delete(recentlyResolved.keys().next().value);
    entry.settle(decision === 'approved' ? { allowed: true } : { allowed: false, reason });
    return true;
  }

  const tainted = new Map(); // conversation key -> expiry (ms)
  const keyOf = id => (id == null || id === '' ? '_' : String(id));
  function isTainted(id) {
    const k = keyOf(id);
    const until = tainted.get(k);
    if (until === undefined) return false;
    if (now() >= until) { tainted.delete(k); return false; }
    return true;
  }
  function noteUntrusted(conversationId) {
    if (tainted.size > 500) for (const [k, v] of tainted) if (now() >= v) tainted.delete(k);
    tainted.set(keyOf(conversationId), now() + TAINT_MS);
  }
  function noteOwnerMessage(conversationId) { tainted.delete(keyOf(conversationId)); }

  async function gate(name, args, ctx = {}) {
    const info = classify(name, args);
    const mode = currentMode;
    const taintHit = (mode === 'sensitive' || mode === 'all') && isTainted(ctx?.conversationId) && isOutbound(name, args);
    let needsApproval = mode === 'all' ? info.changesState : mode === 'sensitive' ? info.sensitive : mode === 'minimal' ? MINIMAL_CATEGORIES.has(info.category) : false;
    if (taintHit) needsApproval = true;
    if (!needsApproval) {
      if (mode === 'none' && info.sensitive) { counts.skipped++; await audit({ type: 'approval_skipped', tool: name, conversationId: ctx?.conversationId, reason: info.category }); }
      return { allowed: true, hash: hashCall(name, args) };
    }
    if (pendingMap.size >= MAX_PENDING) {
      counts.rejectedFull++;
      await audit({ type: 'approval_denied', tool: name, conversationId: ctx?.conversationId, reason: 'too many pending' });
      return { allowed: false, reason: 'Too many approval requests are already waiting for the owner; denied.' };
    }
    const id = newId();
    const createdAt = now();
    const category = info.category || (taintHit ? 'tainted' : 'state-change');
    const summary = taintHit ? `${TAINT_NOTE} ${info.summary}`.slice(0, SUMMARY_MAX + TAINT_NOTE.length + 1) : info.summary;
    const entry = {
      id, tool: name, category, summary, conversationId: ctx?.conversationId ?? null, tainted: taintHit,
      createdAt, expiresAt: createdAt + timeoutMs, hash: hashCall(name, args), done: false, delivered: false,
    };
    counts.requested++;
    const settled = new Promise(resolveOutcome => { entry.settle = resolveOutcome; });
    // The approval is bound to the exact arguments that were shown: re-hash at execution time.
    const outcome = settled.then(async verdict => {
      if (verdict.allowed && hashCall(name, args) !== entry.hash) {
        await audit({ type: 'approval_denied', tool: name, conversationId: entry.conversationId, reason: 'arguments changed after approval' });
        return { allowed: false, reason: 'The arguments changed after the owner approved; denied.' };
      }
      return verdict.allowed ? { allowed: true, hash: entry.hash } : verdict;
    });
    pendingMap.set(id, entry);
    entry.timer = setTimer(() => {
      if (finish(entry, 'denied', 'The owner did not respond to the approval request (timed out).')) {
        counts.timedOut++;
        audit({ type: 'approval_timeout', tool: name, conversationId: entry.conversationId, reason: entry.category });
      }
    }, timeoutMs);
    entry.timer?.unref?.();
    await audit({ type: 'approval_requested', tool: name, conversationId: entry.conversationId, reason: entry.category });
    try {
      const src = entry.conversationId ? `\nFrom ${safe(entry.conversationId, 40)}` : '';
      // The owner approves what they can read: a longer message is shown whole under the summary.
      const full = entry.category === 'send' ? String(args?.body ?? args?.text ?? args?.message ?? '') : '';
      const whole = full.length > 120 ? `\n\nThe whole message:\n${redact(full).slice(0, 3000)}${full.length > 3000 ? `\n(cut off: ${full.length} characters in all)` : ''}\n` : '';
      const text = `I need your OK before I do this:\n${entry.summary}${whole}${src}\n(Tap a button below. This request expires in ${Math.round(timeoutMs / 60000) || '<1'} min.)`;
      entry.delivered = Boolean(await askOwner?.({ id, text }));
    } catch { entry.delivered = false; }
    if (!entry.delivered) counts.undelivered++;
    ctx?.hold?.();
    return outcome.finally(() => ctx?.resume?.());
  }

  function resolve(id, decision, { by, hash } = {}) {
    if (decision !== 'approved' && decision !== 'denied') return { ok: false, reason: 'decision must be approved or denied' };
    const entry = pendingMap.get(String(id));
    if (!entry) return { ok: false, reason: recentlyResolved.has(String(id)) ? 'already resolved' : 'unknown request' };
    if (hash && !String(entry.hash).startsWith(String(hash))) return { ok: false, reason: 'hash mismatch' };
    const who = safe(by || 'owner', 64);
    if (finish(entry, decision, 'The owner denied this action.', who)) {
      if (decision === 'approved') counts.approved++; else counts.denied++;
      audit({ type: decision === 'approved' ? 'approval_approved' : 'approval_denied', tool: entry.tool, conversationId: entry.conversationId, reason: `${entry.category} by ${who}` });
      return { ok: true, id: entry.id, decision };
    }
    return { ok: false, reason: 'already resolved' };
  }

  function pending() {
    return [...pendingMap.values()].map(e => ({ id: e.id, tool: e.tool, category: e.category, summary: e.summary, conversationId: e.conversationId, createdAt: e.createdAt, expiresAt: e.expiresAt, delivered: e.delivered, hash: e.hash.slice(0, 12), tainted: e.tainted === true }));
  }

  function setMode(mode) {
    const next = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
    if (!MODES.includes(next)) throw new Error(`Approval mode must be one of: ${MODES.join(', ')}`);
    currentMode = next;
    persistError = null;
    if (settingsPath) {
      try { writeSettings(dir, settingsPath, { ...readSettings(settingsPath), approvalMode: next }); }
      catch (error) { persistError = clean(error?.code || 'write failed', 40); }
    }
    return currentMode;
  }

  return {
    gate, classify, pending, resolve, setMode, noteUntrusted, noteOwnerMessage, isTainted,
    mode: () => currentMode,
    status: () => ({ mode: currentMode, modes: MODES, pending: pending(), counts: { ...counts }, timeoutMs, persisted: Boolean(settingsPath) && !persistError, ...(persistError ? { persistError } : {}) }),
  };
}

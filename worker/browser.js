// Worker browser module: drives the operator's Edge/Chrome in the disposable VM over CDP.
// Standalone on purpose: it must not import anything from src/.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const TEXT_LIMIT = 16000;
const SHOT_LIMIT = 16 * 1024 * 1024;
const URL_LIMIT = 4096;
const SELECTOR_LIMIT = 1000;
const TYPE_LIMIT = 20000;
const ALLOWED_SCHEMES = ['http:', 'https:'];

const fail = message => { throw new Error(message); };
const clamp = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isFinite(n) && value !== '' && value !== null && value !== undefined ? Math.max(min, Math.min(Math.trunc(n), max)) : fallback;
};

/** Edge first (ships with Windows), then Chrome; override must be an existing absolute path. */
export function detectBrowser({ env = process.env, exists = existsSync, platform = process.platform, override } = {}) {
  if (override) return path.isAbsolute(override) && exists(override) ? override : null;
  const candidates = [];
  if (platform === 'win32') {
    for (const base of [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean)) {
      candidates.push(path.win32.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), path.win32.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  } else if (platform === 'darwin') {
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    candidates.push('/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  return candidates.find(candidate => exists(candidate)) ?? null;
}

function killTreeSync(pid) {
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(pid, 'SIGKILL');
  } catch { /* already gone */ }
}

function killTree(child) {
  return new Promise(resolve => {
    if (!child.pid || child.exitCode !== null) return resolve();
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.once('error', () => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(); });
      killer.once('close', () => resolve());
    } else { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }
  });
}

/** Default launcher: persistent profile, loopback-only OS-assigned debugging port. */
/** WORKER_BROWSER_PROXY -> Chromium --proxy-server. Only scheme://host:port (or host:port) is accepted. */
export function proxyArg(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const v = String(value).trim();
  if (!/^((https?|socks4|socks5h?):\/\/)?[A-Za-z0-9._\-]+(:\d{1,5})?$|^((https?|socks4|socks5h?):\/\/)?\[[0-9a-fA-F:]+\](:\d{1,5})?$/.test(v)) return null;
  return `--proxy-server=${v}`;
}

export function createLauncher({ executable, startupMs = 30000, headed = process.env.WORKER_BROWSER_HEADED === 'true', proxy = process.env.WORKER_BROWSER_PROXY } = {}) {
  const proxyFlag = proxyArg(proxy);
  return {
    detect: () => executable ?? null,
    async launch({ userDataDir }) {
      if (!executable) fail('No browser available');
      if (proxy !== undefined && proxy !== null && String(proxy).trim() !== '' && !proxyFlag) fail('WORKER_BROWSER_PROXY is invalid (use scheme://host:port)');
      await fs.rm(path.join(userDataDir, 'DevToolsActivePort'), { force: true }).catch(() => {});
      const args = [
        ...(headed ? ['--window-position=0,0', '--window-size=1280,800'] : ['--headless=new']), '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${userDataDir}`,
        ...(proxyFlag ? [proxyFlag] : []), '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--mute-audio',
        // Keep Chromium small: no GPU process, few renderers, no background extras.
        '--disable-gpu', '--disable-extensions', '--disable-sync', '--disable-translate', '--disable-default-apps', '--disable-features=TranslateUI,MediaRouter,OptimizationHints', '--renderer-process-limit=2', '--js-flags=--max-old-space-size=512', '--disk-cache-size=33554432',
        // The container is the sandbox; Chromium's own sandbox needs user namespaces the container does not grant.
        ...(process.env.WORKER_BROWSER_NO_SANDBOX === 'true' ? ['--no-sandbox', '--disable-dev-shm-usage', '--test-type', '--hide-crash-restore-bubble', '--disable-session-crashed-bubble', '--disable-infobars'] : []), 'about:blank',
      ];
      const child = spawn(executable, args, { stdio: 'ignore', windowsHide: true });
      let exited = false;
      const exitedPromise = new Promise(resolve => { child.once('exit', () => { exited = true; resolve(true); }); child.once('error', () => { exited = true; resolve(true); }); });
      const handle = { pid: child.pid, exited: ms => Promise.race([exitedPromise, new Promise(resolve => setTimeout(() => resolve(false), ms).unref?.())]), kill: () => killTree(child), killSync: () => child.pid && killTreeSync(child.pid) };
      const deadline = Date.now() + startupMs;
      try {
        while (Date.now() < deadline) {
          if (exited) fail('Browser exited during startup');
          try {
            const [port, endpointPath] = (await fs.readFile(path.join(userDataDir, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
            if (Number(port) > 0 && Number(port) < 65536 && /^\/devtools\/browser\/[\w-]+$/.test(endpointPath || '')) {
              return { ...handle, endpoint: `ws://127.0.0.1:${Number(port)}${endpointPath}` };
            }
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        fail('Browser startup timed out');
      } catch (error) { await handle.kill(); throw error; }
    },
  };
}

/** Minimal CDP client over the global WebSocket. */
class Cdp {
  constructor(ws, onEvent) {
    this.ws = ws; this.nextId = 1; this.pending = new Map(); this.waiters = []; this.closed = false; this.onEvent = onEvent;
    ws.addEventListener('message', event => this.#message(event.data));
    ws.addEventListener('close', () => this.#shutdown('Browser connection closed'));
    ws.addEventListener('error', () => this.#shutdown('Browser connection failed'));
  }
  static connect(endpoint, onEvent, timeoutMs) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(endpoint);
      const timer = setTimeout(() => { try { ws.close(); } catch { /* closing */ } reject(new Error('Browser connection timed out')); }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(new Cdp(ws, onEvent)); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Browser connection failed')); }, { once: true });
    });
  }
  #message(data) {
    let msg;
    try { msg = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')); } catch { return; }
    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id); clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(`Browser command failed (${entry.method})`)); else entry.resolve(msg.result ?? {});
      return;
    }
    if (!msg.method) return;
    for (const waiter of [...this.waiters]) {
      if (waiter.method === msg.method && (!waiter.sessionId || waiter.sessionId === msg.sessionId)) { this.waiters.splice(this.waiters.indexOf(waiter), 1); waiter.resolve(msg.params ?? {}); }
    }
    try { this.onEvent(msg); } catch { /* handlers must never break the reader */ }
  }
  #shutdown(reason) {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new Error(reason)); }
    for (const waiter of this.waiters) waiter.reject(new Error(reason));
    this.pending.clear(); this.waiters = [];
  }
  send(method, params = {}, sessionId, timeoutMs = 20000) {
    if (this.closed) return Promise.reject(new Error('Browser connection closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Browser command timed out (${method})`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
      catch { this.pending.delete(id); clearTimeout(timer); reject(new Error('Browser connection failed')); }
    });
  }
  waitFor(method, sessionId) { return new Promise((resolve, reject) => { if (this.closed) return reject(new Error('Browser connection closed')); this.waiters.push({ method, sessionId, resolve, reject }); }); }
  close() { this.#shutdown('Browser connection closed'); try { this.ws.close(); } catch { /* closing */ } }
}

function str(args, key, limit, { required = true } = {}) {
  const value = args?.[key];
  if (value === undefined || value === null) { if (required) fail(`Missing required argument: ${key}`); return undefined; }
  if (typeof value !== 'string' || !value.length || value.length > limit) fail(`Invalid argument: ${key}`);
  return value;
}

/** Throws unless the URL is plain http(s). Any host is allowed: this runs in the operator's VM. */
export function checkUrl(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > URL_LIMIT) fail('Invalid URL');
  let url;
  try { url = new URL(input.trim()); } catch { fail('Invalid URL'); }
  if (!ALLOWED_SCHEMES.includes(url.protocol)) fail('Only http and https URLs are allowed');
  if (!url.hostname) fail('Invalid URL');
  return url.href;
}

// ---- login page scripts. Each starts with a marker comment (also used by the test fake) and returns booleans/coordinates only: never field values. ----
const LOGIN_PRELUDE = `const docs=[document];try{for(const f of document.querySelectorAll('iframe')){try{if(f.contentDocument&&docs.length<6)docs.push(f.contentDocument)}catch(_){}}}catch(_){}
// Sites built from web components keep the fields inside shadow roots.
try{for(let i=0;i<docs.length&&docs.length<40;i++){for(const h of docs[i].querySelectorAll('*'))if(h.shadowRoot&&docs.length<40)docs.push(h.shadowRoot)}}catch(_){}
const vis=e=>{try{const r=e.getBoundingClientRect();if(r.width<2||r.height<2)return false;const cs=e.ownerDocument.defaultView.getComputedStyle(e);return cs.visibility!=='hidden'&&cs.display!=='none'&&cs.opacity!=='0'&&r.right+(e.ownerDocument.defaultView.scrollX||0)>0&&r.bottom+(e.ownerDocument.defaultView.scrollY||0)>0&&e.getAttribute('aria-hidden')!=='true'&&!e.disabled}catch(_){return false}};
const all=sel=>docs.flatMap(d=>[...d.querySelectorAll(sel)]).filter(vis);`;
const LOGIN_PROBE = `/*wl:probe*/(()=>{try{${LOGIN_PRELUDE}
for(const d of docs)for(const e of d.querySelectorAll('[data-wl]'))e.removeAttribute('data-wl');
const hint=e=>[e.name,e.id,e.getAttribute('autocomplete'),e.getAttribute('aria-label'),e.getAttribute('placeholder')].join(' ').toLowerCase();
const OTP=/otp|totp|one.?time|verification.?code|security.?code|2fa|mfa|authenticator|\\bpin\\b|approvals_code/;
// A "create account" form often sits next to the sign-in one: prefer the box that is for signing in.
const signup=e=>(/new-password|confirm/.test(hint(e))?2:0)+(e.form&&/create (an |your )?account|sign ?up|register|join (now|free)/i.test(e.form.innerText||'')&&!/sign ?in|log ?in/i.test(e.form.innerText||'')?1:0);
const pass=all('input[type=password]').filter(e=>!(e.maxLength===1)).sort((a,b)=>signup(a)-signup(b))[0];
const texty=all('input').filter(e=>['text','email','tel','number',''].includes((e.type||'').toLowerCase()));
const isOtp=e=>/one-time-code/.test(hint(e))||OTP.test(hint(e));
// A code split into one box per digit.
const boxes=all('input').filter(e=>e.maxLength===1&&['text','tel','number','password',''].includes((e.type||'').toLowerCase()));
const split=boxes.length>=4&&boxes.length<=8;
const otp=split?boxes[0]:texty.find(isOtp);
const strong=e=>!isOtp(e)&&!/search|query|coupon|zip|postal/.test(hint(e))&&(/user|e-?mail|login|identifier|account|phone|session\\[/.test(hint(e))||['email','tel'].includes((e.type||'').toLowerCase()));
const news=e=>!!(e.form&&/subscribe|newsletter|mailing list/i.test((e.form.innerText||'')+' '+(e.form.action||'')));
let user=(pass&&pass.form&&texty.find(e=>e.form===pass.form&&strong(e)))||texty.find(e=>strong(e)&&!news(e));
if(!user&&pass){user=texty.filter(e=>!isOtp(e)&&(e.compareDocumentPosition(pass)&4)).pop()}
if(user&&pass&&!(user.compareDocumentPosition(pass)&4))user=undefined;
const target=otp&&!pass?otp:(pass||user||otp);
const form=target&&target.form;
const subs=all('button,input[type=submit],[role=button]');
const label=b=>((b.innerText||b.value||b.getAttribute('aria-label')||'')+'').trim().toLowerCase();
// With no <form>, the button belongs after the fields: a "Log in" in the page header is not it.
const later=target?subs.filter(b=>target.compareDocumentPosition(b)&4):[];
const go=/^(sign ?in|log ?in|login|next|continue|submit|verify|confirm)$/;
const submit=(form&&[...form.querySelectorAll('button[type=submit],input[type=submit],button:not([type])')].find(vis))||(form&&[...form.querySelectorAll('a')].find(a=>vis(a)&&go.test(label(a))))||later.find(b=>go.test(label(b)))||subs.find(b=>go.test(label(b)))||subs.find(b=>/^(sign ?in|log ?in|login|next|continue|submit|verify|confirm)\\b/.test(label(b))&&!/\\b(with|using|via)\\b/.test(label(b)));
// Screens that stand in front of the form: a password option, a method or account chooser.
const alt=!pass&&all('button,a,[role=button],[role=link]').find(b=>{const l=label(b);return /^(use|sign ?in with|log ?in with|enter|try)( (a|my|your))? password( instead)?$/.test(l)||/^use (another|a different) account$/.test(l)||/^use (your )?(e-?mail|username)( address)?( instead)?$/.test(l)||(!user&&/^(continue|sign ?in|log ?in) with (your )?(e-?mail|username)( address)?$/.test(l))});
docs.forEach(d=>d.querySelectorAll('[data-wl="stay"]').forEach(e=>e.removeAttribute('data-wl')));
const stay=!pass&&!user&&!otp&&/stay signed in\?/.test(((document.body&&document.body.innerText)||'').toLowerCase().slice(0,500))&&subs.find(b=>label(b)==='yes');
docs.forEach(d=>d.querySelectorAll('[data-wl]').forEach(e=>e.removeAttribute('data-wl')));if(alt)alt.setAttribute('data-wl','alt');if(stay)stay.setAttribute('data-wl','stay');
if(split)boxes.forEach((e,i)=>e.setAttribute('data-wl',i?'otp'+i:'otp'));
if(user&&!(split&&boxes.includes(user)))user.setAttribute('data-wl','user');if(pass)pass.setAttribute('data-wl','pass');if(otp)otp.setAttribute('data-wl','otp');if(submit)submit.setAttribute('data-wl','submit');
const text=((document.body&&document.body.innerText)||'').toLowerCase();const head=(document.title+' '+text.slice(0,500)).toLowerCase();
const captcha=!!all('iframe').find(f=>/recaptcha|hcaptcha|captcha|turnstile|arkose|funcaptcha/i.test((f.src||'')+(f.title||''))&&!f.closest('.grecaptcha-badge'))||!!all('.g-recaptcha,.h-captcha,.cf-turnstile,[data-sitekey]').find(e=>!e.closest('.grecaptcha-badge'))||/verify (that )?you.?re (a )?human|not a robot|complete the captcha|type the (characters|text) (you see|shown)|security check/.test(head);
const signedIn=!!all('a,button,[role=button],[role=menuitem]').find(b=>/^(log ?out|sign ?out)$/.test(label(b)));
const link=all('a[href],button,[role=button],[role=link]').find(b=>/^(log ?in|sign ?in)$/.test(label(b))&&!(form&&form.contains(b)));
docs.forEach(d=>d.querySelectorAll('[data-wl="link"]').forEach(e=>e.removeAttribute('data-wl')));if(link&&!pass&&!otp&&!(user&&submit))link.setAttribute('data-wl','link');
return{ok:true,hasLink:!!(link&&!pass&&!otp&&!(user&&submit)),signedIn,host:location.hostname,otpBoxes:split?boxes.length:0,hasUser:!!user&&!(split&&boxes.includes(user)),hasPass:!!pass,hasOtp:!!otp,hasSubmit:!!submit,hasAlt:!!alt,hasStay:!!stay,captcha,twofa:/2-step|two-step|two-factor|2fa|multi-factor|authenticator app|verification code|security code|enter the code|check your (phone|email)|approve (the |this )?(sign-in|request)|passkey|security key/.test(head),unusual:/unusual (sign-in|activity|traffic)|suspicious|couldn.?t sign you in|may not be secure|verify it.?s you|account (is )?(locked|disabled)|temporarily blocked/.test(head),wrong:/wrong password|(login|log ?in|sign.?in|authentication) (has )?failed|(incorrect|invalid|wrong) (e-?mail|password|credentials|username|login)|(password|credentials|e-?mail|username)[^.\\n]{0,40}(is |are |was )?(incorrect|invalid|not recogni[sz]ed|not correct|(do|does)(n.?t| not) match)|couldn.?t find your/.test(head)}}catch(x){return{ok:false}}})()`;
const loginFocus = kind => `/*wl:focus:${kind}*/(()=>{try{${LOGIN_PRELUDE}
const e=docs.flatMap(d=>[...d.querySelectorAll('[data-wl="${kind}"]')])[0];if(!e)return{found:false};e.scrollIntoView({block:'center'});e.focus();if(e.select)e.select();return{found:true,host:location.hostname}}catch(x){return{found:false}}})()`;
const loginClick = kind => `/*wl:click:${kind}*/(()=>{try{${LOGIN_PRELUDE}
const e=docs.flatMap(d=>[...d.querySelectorAll('[data-wl="${kind}"]')])[0];if(!e)return{found:false};e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();let x=r.left+r.width/2,y=r.top+r.height/2;let w=e.ownerDocument.defaultView;while(w&&w!==w.top&&w.frameElement){const f=w.frameElement.getBoundingClientRect();x+=f.left;y+=f.top;w=w.parent}const o=e.getBoundingClientRect();const hit=e.ownerDocument.elementFromPoint(o.left+o.width/2,o.top+o.height/2);if(hit&&hit!==e&&!e.contains(hit)){e.click();return{found:true,clicked:true}}e.addEventListener('click',()=>e.setAttribute('data-wl-hit','1'),{once:true});return{found:true,x,y}}catch(x){return{found:false}}})()`;

export function hostAllowed(hostname, hosts) {
  const h = String(hostname).toLowerCase().replace(/\.$/, '');
  return hosts.some(a => h === a || h.endsWith(`.${a}`));
}

export function createModule({ config = {}, log, launcher, options = {} } = {}) {
  const root = config.WORKER_ROOT || path.join(os.homedir(), 'worker-files');
  const profileDir = config.WORKER_BROWSER_PROFILE || path.join(root, 'browser-profile');
  const screensDir = path.join(root, 'screens');
  const idleMs = clamp(options.idleMs, 5 * 60 * 1000, 10, 3600000);
  const maxActions = clamp(options.maxActions, 200, 1, 5000);
  const actionTimeoutMs = clamp(options.actionTimeoutMs, 30000, 10, 120000);
  const startupMs = clamp(options.startupMs, 30000, 10, 120000);
  const settleMs = clamp(options.settleMs, 400, 0, 5000);
  const loginSettleMs = clamp(options.loginSettleMs ?? options.settleMs, 1500, 0, 10000);
  const executable = launcher ? null : detectBrowser({ override: config.WORKER_BROWSER_PATH });
  const activeLauncher = launcher ?? createLauncher({ executable, startupMs, headed: config.WORKER_BROWSER_HEADED === 'true' || config.WORKER_BROWSER_HEADED === true || process.env.WORKER_BROWSER_HEADED === 'true' });
  const available = () => Boolean(launcher ? (typeof launcher.detect === 'function' ? launcher.detect() : true) : executable);

  let session = null, closing = null, queue = Promise.resolve(), shotCounter = 0;

  const note = entry => { try { log?.(entry); } catch { /* logging must not break actions */ } };

  function touch(s) {
    clearTimeout(s.idleTimer);
    s.idleTimer = setTimeout(() => { closeSession('idle timeout'); }, idleMs);
    s.idleTimer.unref?.();
  }

  function closeSession(reason) {
    const s = session;
    if (!s) return closing ?? Promise.resolve();
    session = null;
    clearTimeout(s.idleTimer);
    process.removeListener('exit', s.onExit);
    closing = (async () => {
      // Ask the browser to quit so it flushes cookies to the profile; a hard kill alone loses them.
      if (s.cdp && !s.cdp.closed && typeof s.handle?.exited === 'function' && reason !== 'action timeout' && reason !== 'page crashed') {
        try { await s.cdp.send('Browser.close', {}, undefined, 3000); await s.handle.exited(5000); } catch { /* fall back to kill */ }
      }
      try { s.cdp?.close(); } catch { /* closing */ }
      try { await s.handle?.kill(); } catch { /* exit hook retries */ }
      note({ event: 'browser_session_closed', reason });
    })().finally(() => { closing = null; });
    return closing;
  }

  const isInternal = href => href === 'about:blank' || /^chrome-error:/i.test(href);

  function onEvent(s, msg) {
    if (session !== s || msg.sessionId !== s.sessionId) return;
    if (msg.method === 'Page.frameNavigated' && !msg.params?.frame?.parentId) {
      const href = msg.params.frame?.url ?? '';
      s.url = href;
      if (href && !isInternal(href) && !/^https?:/i.test(href)) {
        s.blocked = 'Only http and https URLs are allowed';
        s.cdp.send('Page.navigate', { url: 'about:blank' }, s.sessionId, actionTimeoutMs).catch(() => {});
      }
    } else if (msg.method === 'Page.javascriptDialogOpening') {
      s.cdp.send('Page.handleJavaScriptDialog', { accept: false }, s.sessionId, actionTimeoutMs).catch(() => {});
    } else if (msg.method === 'Inspector.targetCrashed') {
      closeSession('page crashed');
    }
  }

  async function startSession() {
    await closing;
    await fs.mkdir(profileDir, { recursive: true, mode: 0o700 });
    const s = { startedAt: Date.now(), actions: 0, url: 'about:blank', blocked: null, handle: null, cdp: null, sessionId: null, targetId: null };
    s.onExit = () => { try { s.handle?.killSync?.(); } catch { /* exiting */ } };
    session = s;
    process.once('exit', s.onExit);
    try {
      s.handle = await activeLauncher.launch({ userDataDir: profileDir, executable: available() && executable });
      const endpoint = new URL(s.handle.endpoint);
      if (endpoint.protocol !== 'ws:' || !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)) fail('Browser debugging endpoint is not loopback');
      s.cdp = await Cdp.connect(endpoint.href, msg => onEvent(s, msg), startupMs);
      const send = (method, params, sessionId) => s.cdp.send(method, params, sessionId, actionTimeoutMs);
      const { targetInfos = [] } = await send('Target.getTargets');
      s.targetId = targetInfos.find(t => t.type === 'page')?.targetId ?? (await send('Target.createTarget', { url: 'about:blank' })).targetId;
      s.sessionId = (await send('Target.attachToTarget', { targetId: s.targetId, flatten: true })).sessionId;
      await send('Page.enable', {}, s.sessionId);
      touch(s);
      return s;
    } catch (error) {
      await closeSession('startup failed');
      throw new Error(`Browser failed to start: ${error.message}`.slice(0, 200));
    }
  }

  const cmd = (s, method, params) => s.cdp.send(method, params, s.sessionId, actionTimeoutMs);
  const evaluate = async (s, expression) => {
    const result = await cmd(s, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false, ...(s.contextId ? { contextId: s.contextId } : {}) });
    if (result.exceptionDetails) fail('Page script failed');
    return result.result?.value;
  };
  const requireSession = () => session ?? fail('No browser session; call open first');
  function assertPageAllowed(s) {
    if (s.blocked) fail(`Navigation blocked: ${s.blocked}`);
    if (!isInternal(s.url) && !/^https?:/i.test(s.url)) fail('Navigation blocked: Only http and https URLs are allowed');
  }

  const pointExpr = body => `(()=>{try{${body}}catch(x){return{found:false,invalid:true}}})()`;
  const centre = 'e.scrollIntoView({block:"center"});const r=e.getBoundingClientRect();return{found:true,x:r.left+r.width/2,y:r.top+r.height/2}';
  const bySelector = selector => pointExpr(`const e=document.querySelector(${JSON.stringify(selector)});if(!e)return{found:false};${centre}`);
  const byText = text => pointExpr(`const t=${JSON.stringify(text)}.trim().toLowerCase();const label=n=>((n.innerText||n.value||n.getAttribute('aria-label')||n.title||'')+'').replace(/\\s+/g,' ').trim().toLowerCase();const all=[...document.querySelectorAll('a,button,input[type=submit],input[type=button],[role=button],[role=link],summary,label,li,span,div')].filter(n=>n.offsetParent!==null||n.getClientRects().length);let e=all.find(n=>label(n)===t);if(!e)e=all.filter(n=>label(n).includes(t)).sort((a,b)=>label(a).length-label(b).length)[0];if(!e)return{found:false};${centre}`);

  const handlers = {
    async open(args) {
      const target = checkUrl(args?.url);
      const s = session ?? await startSession();
      s.blocked = null;
      const loaded = s.cdp.waitFor('Page.loadEventFired', s.sessionId);
      loaded.catch(() => {});
      const nav = await cmd(s, 'Page.navigate', { url: target });
      if (nav.errorText) fail(`Navigation failed: ${String(nav.errorText).slice(0, 100)}`);
      await loaded;
      assertPageAllowed(s);
      const title = String(await evaluate(s, 'document.title') ?? '').slice(0, 300);
      return { url: s.url, title };
    },
    async text() {
      const s = requireSession(); assertPageAllowed(s);
      const raw = String(await evaluate(s, '(document.body?document.body.innerText:"")') ?? '');
      const text = raw.replace(/[ \t\f\v]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      return { text: text.slice(0, TEXT_LIMIT), url: s.url, truncated: text.length > TEXT_LIMIT };
    },
    async click(args) {
      const selector = str(args, 'selector', SELECTOR_LIMIT, { required: false });
      const text = str(args, 'text', SELECTOR_LIMIT, { required: false });
      if (!selector && !text) fail('Provide selector or text');
      const s = requireSession(); assertPageAllowed(s);
      const point = await evaluate(s, selector ? bySelector(selector) : byText(text));
      if (!point?.found) fail(point?.invalid ? 'Invalid selector' : selector ? 'No element matches selector' : 'No element with that text');
      for (const [type, extra] of [['mouseMoved', {}], ['mousePressed', { button: 'left', clickCount: 1 }], ['mouseReleased', { button: 'left', clickCount: 1 }]]) {
        await cmd(s, 'Input.dispatchMouseEvent', { type, x: point.x, y: point.y, ...extra });
      }
      if (settleMs) await new Promise(resolve => setTimeout(resolve, settleMs));
      if (s.blocked) fail(`Navigation blocked: ${s.blocked}`);
      return { clicked: true };
    },
    async type(args) {
      const selector = str(args, 'selector', SELECTOR_LIMIT);
      const text = str(args, 'text', TYPE_LIMIT);
      const s = requireSession(); assertPageAllowed(s);
      const found = await evaluate(s, pointExpr(`const e=document.querySelector(${JSON.stringify(selector)});if(!e)return{found:false};e.focus();return{found:true}`));
      if (!found?.found) fail(found?.invalid ? 'Invalid selector' : 'No element matches selector');
      await cmd(s, 'Input.insertText', { text });
      if (args.submit === true) {
        await cmd(s, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
        await cmd(s, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        if (settleMs) await new Promise(resolve => setTimeout(resolve, settleMs));
      }
      return { typed: true };
    },
    /** Fill a login form from credentials supplied by the agent. Returns only { loggedIn, title, url, needs }; never echoes any value. */
    async login(args) {
      const username = str(args, 'username', 1024), password = str(args, 'password', 1024);
      const totp = str(args, 'totp', 16, { required: false });
      if (totp !== undefined && !/^\d{4,8}$/.test(totp)) fail('Invalid argument: totp');
      const allow = args.allowHosts === undefined ? null : (Array.isArray(args.allowHosts) && args.allowHosts.length && args.allowHosts.length <= 20 && args.allowHosts.every(h => typeof h === 'string' && /^[a-z0-9][a-z0-9.-]{0,252}$/i.test(h)) ? args.allowHosts.map(h => h.toLowerCase()) : fail('Invalid argument: allowHosts'));
      if (args.submit !== undefined && typeof args.submit !== 'boolean') fail('Invalid argument: submit');
      const doSubmit = args.submit !== false;
      if (args.url !== undefined) {
        const target = new URL(checkUrl(args.url));
        if (allow && !hostAllowed(target.hostname, allow)) fail('Login refused: url host is not allowed for these credentials');
        await handlers.open({ url: target.href });
      }
      const s = requireSession(); assertPageAllowed(s);
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      // Some sites (Apple among them) put the form in a frame from another address. Such a frame is used only when
      // these credentials name the hosts they may go to, and its own address is checked before anything is typed.
      let frame = null; // where the form lives when it is in such a frame
      const attached = new Map();
      const inForm = () => (frame ? { ...s, ...frame } : s);
      const framed = async () => {
        if (!allow) return null;
        const usable = async where => {
          const p = await evaluate({ ...s, ...where }, LOGIN_PROBE);
          return p?.ok && (p.hasUser || p.hasPass || p.hasOtp) && hostAllowed(p.host, allow) ? { p, where } : null;
        };
        // A sister domain (idmsa.apple.com inside account.apple.com) shares the page's process: look in its frames.
        const tree = await cmd(s, 'Page.getFrameTree', {}).catch(() => null);
        const inner = [];
        const walk = node => { for (const child of node?.childFrames ?? []) { inner.push(child.frame.id); walk(child); } };
        walk(tree?.frameTree);
        for (const frameId of inner.slice(0, 8)) {
          try {
            const { executionContextId } = await cmd(s, 'Page.createIsolatedWorld', { frameId });
            const hit = await usable({ contextId: executionContextId });
            if (hit) return hit;
          } catch { /* the frame went away, or lives in its own process */ }
        }
        // A wholly different site gets its own process, reached as its own target.
        const { targetInfos = [] } = await s.cdp.send('Target.getTargets', {}, undefined, actionTimeoutMs).catch(() => ({}));
        for (const target of targetInfos.filter(t => t.type === 'iframe').slice(0, 6)) {
          try {
            if (!attached.has(target.targetId)) attached.set(target.targetId, (await s.cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, undefined, actionTimeoutMs)).sessionId);
            const hit = await usable({ sessionId: attached.get(target.targetId), contextId: undefined });
            if (hit) return hit;
          } catch { /* the frame went away */ }
        }
        return null;
      };
      const probe = async () => {
        for (let i = 0; i < 4; i++) {
          let p; try { p = await evaluate(s, LOGIN_PROBE); } catch { p = null; }
          if (p?.ok) {
            const inner = p.hasUser || p.hasPass || p.hasOtp || p.captcha ? null : await framed();
            frame = inner?.where ?? null;
            return inner?.p ?? p;
          }
          await sleep(Math.max(loginSettleMs, 50));
        }
        fail('Page could not be inspected');
      };
      const settle = async () => {
        if (loginSettleMs) await sleep(loginSettleMs);
        for (let i = 0; i < 40; i++) {
          let ready = false; try { ready = (await evaluate(s, 'document.readyState')) === 'complete'; } catch { /* mid-navigation */ }
          if (ready) break;
          await sleep(200);
        }
        if (loginSettleMs) await sleep(Math.min(loginSettleMs, 400));
        assertPageAllowed(s);
      };
      const guard = p => { if (allow && !hostAllowed(p.host, allow)) fail(`Login refused: ${p.host} is not allowed for these credentials`); };
      const fill = async (kind, value) => {
        const f = await evaluate(inForm(), loginFocus(kind));
        if (!f?.found) fail('Login field disappeared');
        if (allow && !hostAllowed(f.host, allow)) fail(`Login refused: ${f.host} is not allowed for these credentials`);
        await cmd(inForm(), 'Input.insertText', { text: value });
      };
      const press = async kind => {
        const pt = await evaluate(inForm(), loginClick(kind));
        if (!pt?.found) return false;
        if (pt.clicked) return true;
        // Screen positions inside another address's frame are not the page's, so the button is clicked directly.
        if (frame) { await evaluate(inForm(), `(()=>{const e=document.querySelector('[data-wl="${kind}"]');if(e)e.click()})()`); return true; }
        for (const [type, extra] of [['mouseMoved', {}], ['mousePressed', { button: 'left', clickCount: 1 }], ['mouseReleased', { button: 'left', clickCount: 1 }]]) await cmd(s, 'Input.dispatchMouseEvent', { type, x: pt.x, y: pt.y, ...extra });
        // A late ad or banner can move the button between aiming and clicking. Click it again only if it never got the click.
        await evaluate(s, `(()=>{const e=document.querySelector('[data-wl="${kind}"]');if(e&&!e.hasAttribute('data-wl-hit'))e.click()})()`).catch(() => {});
        return true;
      };
      const submit = async () => {
        // Look again after typing: many sites only enable the button once there is something in the fields.
        const p = await probe();
        if (p.hasSubmit && await press('submit')) return;
        await cmd(inForm(), 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
        await cmd(inForm(), 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      };

      // Most sites sign in with a script, seconds after the button: wait until the form actually changes (about 12 s at most).
      const shape = x => [x.host, x.hasUser, x.hasPass, x.hasAlt, x.hasOtp, x.captcha, x.wrong, x.unusual, x.twofa].join();
      const awaitChange = async before => {
        for (let i = 0; i < (loginSettleMs ? 20 : 0); i++) {
          let now = await probe();
          if (shape(now) !== shape(before)) {
            // A form that just vanished may be a spinner before the next step, so look once more.
            if (!(now.hasUser || now.hasPass || now.hasOtp)) await sleep(loginSettleMs);
            return;
          }
          await sleep(500);
        }
      };

      const done = { user: false, pass: false, totp: false };
      let chose = 0;
      const hasForm = p => p.hasUser || p.hasPass || p.hasOtp || p.hasAlt || p.captcha;
      // Some sites draw their form seconds after the page loads: wait for one before giving up (about 8 s at most).
      for (let i = 0; args.url !== undefined && i < (loginSettleMs ? 40 : 0); i++) {
        const p = await probe();
        if (hasForm(p) || (p.hasLink && i >= 8)) break; // a page offering "Sign in" and no form after 4 s is a home page
        await sleep(500);
      }
      // A home page usually has only a "Sign in" link: follow it once to reach the form. The host is still checked before typing.
      if (args.url !== undefined) {
        const home = await probe();
        if (home.hasLink && !home.captcha && await press('link')) {
          await settle();
          for (let i = 0; i < (loginSettleMs ? 24 : 2); i++) { const p = await probe(); if (p.hasPass || p.hasOtp || p.captcha || (p.hasUser && p.hasSubmit)) break; await sleep(500); }
        }
      }
      // Only look: says whether a form is there and on which host, and types nothing.
      if (args.check === true) { const p = await probe(); return { found: hasForm(p) && !p.captcha, captcha: !!p.captcha, framed: !!frame, host: p.host }; }
      let stopped = null;
      for (let step = 0; step < 6; step++) {
        const p = await probe();
        if (p.captcha) { stopped = 'captcha'; break; }
        if (p.hasUser || p.hasPass || p.hasOtp) guard(p);
        let acted = false;
        // Code-first sites keep the password behind a second button.
        if (p.hasAlt && !done.pass && chose < 2 && doSubmit) {
          chose++; guard(p);
          if (await press('alt')) { await settle(); await awaitChange(p); continue; }
        }
        // "Stay signed in?" after the password: yes, so later tasks find the session.
        if (p.hasStay && done.pass && doSubmit) { guard(p); if (await press('stay')) { await settle(); continue; } }
        if (p.hasOtp) {
          if (done.totp || totp === undefined) { stopped = '2fa'; break; }
          if (p.otpBoxes) for (let i = 0; i < Math.min(p.otpBoxes, totp.length); i++) await fill(i ? `otp${i}` : 'otp', totp[i]);
          else await fill('otp', totp);
          done.totp = true; acted = true;
        } else if (p.hasPass && !done.pass) {
          if (p.hasUser && !done.user) { await fill('user', username); done.user = true; }
          await fill('pass', password); done.pass = true; acted = true;
        } else if (p.hasUser && !done.user && !done.pass) {
          await fill('user', username); done.user = true; acted = true;
        }
        if (!acted) break;
        if (!doSubmit) return { loggedIn: false, title: '', url: '', needs: 'none' };
        await submit();
        await settle();
        await awaitChange(p);
      }

      const f = await probe();
      let needs = 'none', loggedIn = false;
      // A log-out control settles it: a dashboard may well mention two-factor or suspicious mail.
      if (f.signedIn && !f.hasPass && !f.wrong && !f.hasOtp && (done.user || done.pass || done.totp || args.resume === true)) loggedIn = true;
      else if (stopped === 'captcha' || f.captcha) needs = 'captcha';
      else if (f.hasOtp || stopped === '2fa' || (f.twofa && !f.hasUser && !f.hasPass)) needs = '2fa';
      else if (f.wrong) needs = 'wrong_password'; // say so, rather than "something went wrong"
      else if (f.unusual || f.hasPass || f.hasUser || (!(done.user || done.pass || done.totp) && args.resume !== true)) needs = 'unknown';
      else loggedIn = true;
      let href = ''; try { const u = new URL(s.url); href = `${u.origin}${u.pathname}`; } catch { /* internal page */ }
      const title = String(await evaluate(s, 'document.title').catch(() => '') ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 300);
      return { loggedIn, title, url: href, needs };
    },
    async screenshot() {
      const s = requireSession(); assertPageAllowed(s);
      const { data } = await cmd(s, 'Page.captureScreenshot', { format: 'png' });
      if (typeof data !== 'string' || !data.length) fail('Screenshot unavailable');
      const bytes = Buffer.from(data, 'base64');
      if (!bytes.length || bytes.length > SHOT_LIMIT) fail('Screenshot unavailable or too large');
      await fs.mkdir(screensDir, { recursive: true });
      const file = path.join(screensDir, `browser-${Date.now()}-${++shotCounter}.png`);
      await fs.writeFile(file, bytes);
      return { path: file, bytes: bytes.length };
    },
    async close() {
      await closeSession('requested');
      return { closed: true };
    },
  };

  const enqueue = task => { const run = queue.then(task); queue = run.catch(() => {}); return run; };

  async function runAction(name, args) {
    if (name !== 'close' && session && session.actions >= maxActions) {
      await closeSession('action limit reached');
      fail('Browser action limit reached; session closed');
    }
    if (session && name !== 'close') { session.actions++; touch(session); }
    const starting = !session;
    const budget = actionTimeoutMs * (name === 'login' ? 4 : 1) + ((name === 'open' || name === 'login') && starting ? startupMs : 0);
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => { closeSession('action timeout'); reject(new Error('Browser action timed out; session closed')); }, budget); });
    try {
      const result = await Promise.race([handlers[name](args), timeout]);
      if (session && name !== 'close') { if (starting) session.actions++; touch(session); }
      return result;
    } finally { clearTimeout(timer); }
  }

  const route = name => async (args = {}) => {
    if (!available()) fail('Browser not available: no Microsoft Edge or Google Chrome found');
    if (!args || typeof args !== 'object' || Array.isArray(args)) fail('Arguments must be an object');
    if (name === 'login') return loginRoute(args);
    // Typed text may be a password: record only its length.
    note({ event: 'browser_action', op: name, ...(name === 'type' && typeof args.text === 'string' ? { typedLength: args.text.length } : {}), ...(name === 'open' && typeof args.url === 'string' ? { host: (() => { try { return new URL(args.url).host; } catch { return null; } })() } : {}) });
    return enqueue(() => runAction(name, args));
  };

  // Credentials: the caller's args object is scrubbed in place (the worker server logs it after we return),
  // and the JSONL note carries only field names plus one truncated digest. Values never reach a log or an error.
  async function loginRoute(args) {
    const real = { ...args };
    for (const k of ['username', 'password', 'totp']) if (Object.hasOwn(args, k)) args[k] = '[redacted]';
    const digest = createHash('sha256').update(JSON.stringify(real, Object.keys(real).sort()), 'utf8').digest('hex').slice(0, 16);
    args.sha256 = digest; // the worker server logs this object after we return: field names + digest only
    note({ event: 'browser_login', fields: Object.keys(real).sort(), sha256: digest });
    return enqueue(() => runAction('login', real));
  }

  const routes = Object.fromEntries(Object.keys(handlers).filter(name => name !== 'login').map(name => [name, route(name)]));
  // Non-enumerable so consumers that list routes keep their view; the worker server resolves it with Object.hasOwn.
  Object.defineProperty(routes, 'login', { value: route('login'), enumerable: false });

  return {
    name: 'browser',
    get capable() { return available(); },
    profileDir,
    routes,
    async close() { await queue.catch(() => {}); await closeSession('requested'); },
  };
}

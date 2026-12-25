// Real-browser sign-in against page shapes large sites use. Loopback pages and made-up credentials only.
// Skipped unless WORKER_E2E=1 and a browser exists.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createModule, detectBrowser } from '../worker/browser.js';

const skip = process.env.WORKER_E2E === '1' && detectBrowser() ? false : 'set WORKER_E2E=1 with Edge or Chrome installed';
const USER = 'someone@example.com', PASS = 'not-a-real-password';
// Signing in works only when both exact values arrive.
const check = `function ok(){const v=[...deep('input')].map(i=>i.value);if(v.includes('${USER}')&&v.includes('${PASS}')){document.title='Home';document.body.innerHTML='<a href="#">Log out</a> Welcome'}}
function deep(s,root=document){return [...root.querySelectorAll(s),...[...root.querySelectorAll('*')].filter(e=>e.shadowRoot).flatMap(e=>deep(s,e.shadowRoot))]}`;
const form = (button = '<button type="button" onclick="ok()">Sign in</button>') => `<input type="email" autocomplete="username"><input type="password">${button}`;
const PAGES = {
  'cookie-banner': `${form()}<div style="position:fixed;inset:0;background:#0008"><div style="background:#fff;padding:20px">We use cookies <button onclick="this.closest('div[style]').parentNode.remove()">Accept all</button><button onclick="this.closest('div[style]').parentNode.remove()">Reject all</button></div></div>`,
  'search-box-first': `<input type="text" name="q" placeholder="Search"><input type="text" name="userid" placeholder="User ID"><input type="password"><button type="button" onclick="ok()">Log in</button>`,
  'div-button': form('<div role="button" tabindex="0" onclick="ok()">Continue</div>'),
  'enter-only': `<input type="email"><input type="password" onkeydown="if(event.key==='Enter')ok()">`,
  'password-instead': `<div id="box"><input type="email"><button type="button" onclick="box.innerHTML='Check your email for a link. <a href=#pw onclick=&quot;full();return false&quot;>Use password instead</a>'">Continue</button></div><script>function full(){box.innerHTML='${'<input type="email" value="' + USER + '"><input type="password"><button type="button" onclick="ok()">Sign in</button>'}'}</script>`,
  'modal': `<header><button type="button" onclick="m.hidden=false">Log in</button></header><h1>Shop</h1><div id="m" hidden>${form()}</div>`,
  'shadow': `<x-login></x-login><script>customElements.define('x-login',class extends HTMLElement{connectedCallback(){const r=this.attachShadow({mode:'open'});r.innerHTML='<input type="email"><input type="password"><button type="button">Sign in</button>';r.querySelector('button').onclick=()=>ok()}})</script>`,
  'disabled-until-typed': `<input type="email" oninput="g()"><input type="password" oninput="g()"><button id="b" type="button" disabled onclick="ok()">Sign in</button><script>function g(){b.disabled=![...document.querySelectorAll('input')].every(i=>i.value)}</script>`,
};

// A screen in front of the form, or one after it.
const reveal = (label, extra = '') => `<div id="box">${extra}<button type="button" onclick="box.innerHTML=window.t">${label}</button></div><script>window.t='<input type=email><input type=password><button type=button onclick=ok()>Sign in</button>'</script>`;
PAGES['continue-with-email'] = reveal('Continue with email', '<button type="button">Continue with Google</button><button type="button">Continue with Apple</button>');
PAGES['another-account'] = reveal('Use another account', '<div role="button">old@example.org</div>');
PAGES['sign-in-with-email'] = reveal('Sign in with email', '<button type="button">Sign in with Google</button>');
PAGES['phone-or-email'] = reveal('Use email instead', '<input type="tel" placeholder="Phone number"><button type="button">Send code</button>');
PAGES['stay-signed-in'] = `<div id="box">${form('<button type="button" onclick="box.innerHTML=\'<h1>Stay signed in?</h1><button type=button onclick=done()>Yes</button><button type=button onclick=done()>No</button>\'">Sign in</button>')}</div><script>function done(){document.title='Home';document.body.innerHTML='Welcome'}</script>`;

// A button that is really a link, and one that moves the moment the pointer arrives (late-loading ads do this).
PAGES['link-button'] = `<form><input type="email"><input type="password"><a href="#" onclick="ok();return false">Sign in</a></form>`;
PAGES['moving-button'] = `${form('<div id="pad"></div><button type="button" onclick="ok()" onmouseover="">Sign in</button>')}<script>addEventListener('mousemove',()=>{pad.style.height='300px'})</script>`;

// Pages where signing in cannot finish: the answer must say what is needed, never claim success.
const STOPS = {
  'wrong-password': [`${form('<button type="button" onclick="m.textContent=\'Incorrect password. Try again.\'">Sign in</button>')}<p id="m"></p>`, 'wrong_password'],
  'emailed-code': [`<div id="box">${form('<button type="button" onclick="box.innerHTML=\'<p>Check your email for a verification code</p><input autocomplete=one-time-code>\'">Sign in</button>')}</div>`, '2fa'],
  'human-check': [`${form()}<div class="g-recaptcha" style="width:300px;height:80px">check</div>`, 'captcha'],
};
// A second step with an authenticator code, and a sign-up form sitting above the sign-in one.
PAGES['totp-step'] = `<div id="box">${form('<button type="button" onclick="box.innerHTML=\'<p>Enter the code from your authenticator app</p><input autocomplete=one-time-code><button type=button onclick=code()>Verify</button>\'">Sign in</button>')}</div><script>function code(){if(/^\\d{6}$/.test(document.querySelector('input').value)){document.title='Home';document.body.innerHTML='<a href="#">Log out</a>'}}</script>`;
PAGES['signup-first'] = `<form onsubmit="return false"><h2>Create an account</h2><input type="email"><input type="password" autocomplete="new-password"><button>Sign up</button></form><form onsubmit="ok();return false"><h2>Sign in</h2><input type="email"><input type="password"><button>Sign in</button></form>`;

let tmp, server, base, mod, r;
before(async () => {
  if (skip) return;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wshapes-'));
  server = http.createServer((req, res) => {
    const name = req.url.slice(1).split('#')[0];
    const body = PAGES[name] ?? STOPS[name]?.[0];
    res.setHeader('content-type', 'text/html');
    res.end(body ? `<title>Sign in</title><body><script>${check}</script>${body}</body>` : '<title>None</title>');
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${server.address().port}`;
  mod = await createModule({ env: { ...process.env, WORKER_ROOT: tmp, WORKER_BROWSER_PROFILE: path.join(tmp, 'profile') } });
  r = mod.routes ?? mod;
});
after(async () => {
  if (skip) return;
  await r.close?.({});
  server.closeAllConnections?.(); server.close();
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

for (const name of Object.keys(PAGES)) {
  test(`real browser: signs in through ${name}`, { skip }, async () => {
    const out = await r.login({ url: `${base}/${name}`, username: USER, password: PASS, ...(name === 'totp-step' ? { totp: '123456' } : {}) });
    assert.deepEqual([out.loggedIn, out.title], [true, 'Home'], JSON.stringify(out).slice(0, 300));
  });
}
for (const [name, [, needs]] of Object.entries(STOPS)) {
  test(`real browser: reports ${needs} on ${name}`, { skip }, async () => {
    const out = await r.login({ url: `${base}/${name}`, username: USER, password: PASS });
    assert.deepEqual([out.loggedIn, out.needs], [false, needs], JSON.stringify(out).slice(0, 300));
  });
}

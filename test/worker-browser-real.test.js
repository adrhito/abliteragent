// Real-browser end-to-end test for worker/browser.js. Skipped unless WORKER_E2E=1 and a browser exists.
// Headless, throwaway profile under os.tmpdir, loopback pages only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createModule, detectBrowser } from '../worker/browser.js';

const enabled = process.env.WORKER_E2E === '1' && Boolean(detectBrowser());
const skip = enabled ? false : 'set WORKER_E2E=1 with Edge or Chrome installed';

let tmp, pageDir, server, sister, base, mod, r;
const posts = [];
const hits = [];

function profileProcesses(dir) {
  if (process.platform === 'win32') {
    const needle = dir.replace(/'/g, "''");
    const out = spawnSync('powershell', ['-NoProfile', '-Command',
      `(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('--user-data-dir=${needle}') } | Measure-Object).Count`], { encoding: 'utf8' });
    return Number(String(out.stdout).trim() || 0);
  }
  const out = spawnSync('pgrep', ['-f', '--user-data-dir=' + dir], { encoding: 'utf8' });
  return String(out.stdout).split('\n').filter(Boolean).length;
}

before(async () => {
  if (!enabled) return;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wbrowser-e2e-'));
  pageDir = path.join(tmp, 'site');
  await fs.mkdir(pageDir);
  await fs.writeFile(path.join(pageDir, 'index.html'), `<!doctype html><html><head><title>E2E Home</title></head><body>
<h1>Hello Loopback</h1><p>Some body text</p>
<button id="b1" onclick="document.getElementById('out').textContent='selector-clicked'">First</button>
<button onclick="document.getElementById('out').textContent='text-clicked'">Visible Label</button>
<div id="out">idle</div>
<form action="/submit" method="post"><input name="q" id="q" type="text"><input type="submit" value="Go"></form>
</body></html>`);
  server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.method === 'POST' && req.url === '/submit') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => { posts.push(body); res.setHeader('content-type', 'text/html'); res.end('<title>Done</title><body>Submitted OK</body>'); });
    } else if (req.url === '/cookie') {
      res.setHeader('set-cookie', 'wk=persist123; Max-Age=86400; Path=/');
      res.setHeader('content-type', 'text/html'); res.end('<title>Cookie</title><body>cookie set</body>');
    } else if (req.url === '/whoami') {
      res.setHeader('content-type', 'text/html'); res.end(`<title>Who</title><body>cookie=${req.headers.cookie || 'none'}</body>`);
    } else if (req.url === '/framed') {
      // The form lives in a frame from another address (localhost inside 127.0.0.1), as some large sites do it.
      res.setHeader('content-type', 'text/html');
      res.end(`<title>Sign in</title><body><h1>Welcome back</h1><iframe width="500" height="300" src="http://localhost:${server.address().port}/frame-inner"></iframe><script>addEventListener('message',()=>{document.title='Home';document.body.innerHTML='Signed in'})</script></body>`);
    } else if (req.url === '/framed-sister') {
      // Same site, different address: the frame shares the page's process.
      res.setHeader('content-type', 'text/html');
      res.end(`<title>Sign in</title><body><h1>Welcome back</h1><iframe width="500" height="300" src="http://127.0.0.1:${sister.address().port}/frame-inner"></iframe><script>addEventListener('message',()=>{document.title='Home';document.body.innerHTML='Signed in'})</script></body>`);
    } else if (req.url === '/home-page') {
      res.setHeader('content-type', 'text/html');
      res.end('<title>Shop</title><body><nav><a href="/slow-login">Sign in</a></nav><h1>Deals</h1></body>');
    } else if (req.url === '/frame-inner') {
      res.setHeader('content-type', 'text/html');
      res.end(`<body><input type="email" id="u"><input type="password" id="p"><button type="button" onclick="if(document.getElementById('p').value)parent.postMessage('ok','*')">Sign in</button></body>`);
    } else if (req.url === '/six-boxes') {
      res.setHeader('content-type', 'text/html');
      res.end(`<title>Code</title><body><h1>Enter your code</h1>${'<input inputmode="numeric" maxlength="1">'.repeat(6)}<button type="button" onclick="if([...document.querySelectorAll('input')].map(i=>i.value).join('')==='123456'){document.title='Home';document.body.innerHTML='Welcome'}">Verify</button></body>`);
    } else if (req.url.startsWith('/slow-login')) {
      // A script-driven sign-in: the page changes only seconds after the button, like most large sites.
      const twoStep = req.url.endsWith('-two-step');
      res.setHeader('content-type', 'text/html');
      res.end(`<title>Sign in</title><body><div id="box">${twoStep ? '<input type="email" id="u"><button type="button" id="next">Next</button>' : '<input type="email" id="u"><input type="password" id="p"><button type="button" id="go">Sign in</button>'}</div>
<script>
const box = document.getElementById('box');
const finish = () => { document.getElementById('go').onclick = () => setTimeout(() => { document.title = 'Home'; box.innerHTML = 'Welcome'; }, 4000); };
${twoStep ? `document.getElementById('next').onclick = () => setTimeout(() => { box.innerHTML = '<input type="password" id="p"><button type="button" id="go">Sign in</button>'; finish(); }, 3500);` : 'finish();'}
</script></body>`);
    } else if (req.url.startsWith('/tricky/')) {
      const done = "document.title='Home';document.body.innerHTML='Welcome'";
      const email = '<input type="email" id="u" autocomplete="username">', pw = '<input type="password" id="p">';
      const pages = {
        // Code-first sites offer the password as a second choice.
        'code-first': `${email}<button type="button" onclick="codeStep()">Continue</button><script>
function codeStep(){document.body.innerHTML='<h1>Enter the code we sent</h1><input inputmode="numeric" name="code"><button type="button">Verify</button><button type="button" onclick="passwordStep()">Use a password instead</button>'}
function passwordStep(){document.body.innerHTML='<input type="password"><button type="button" onclick="finish()">Sign in</button>'}
function finish(){document.title='Home';document.body.innerHTML='Welcome'}
</script>`,
        // The password box exists from the start but is invisible until the email is in.
        'hidden-password': `${email}<input type="password" id="p" style="opacity:0;position:absolute;left:-9999px"><button type="button" onclick="const p=document.getElementById('p');if(p.style.opacity==='0'){p.style.cssText=''}else if(p.value){${done}}">Next</button>`,
        // A banner lies over the button, so a mouse click lands on the banner.
        'covered-button': `<form onsubmit="${done};return false">${email}${pw}<button>Sign in</button></form><div style="position:fixed;inset:0;background:rgba(0,0,0,.4)">We use cookies</div>`,
        // The button stays off until the page sees typing.
        'disabled-button': `${email}${pw}<button type="button" id="b" disabled onclick="${done}">Sign in</button><script>document.addEventListener('input',()=>{document.getElementById('b').disabled=!(u.value&&p.value)})</script>`,
        // Other sign-in choices sit above the real button.
        'social-first': `<button type="button" onclick="document.title='Google'">Continue with Google</button><button type="button" onclick="document.title='Apple'">Sign in with Apple</button>${email}${pw}<div role="button" onclick="${done}">Log in</div>`,
      };
      pages['late-form'] = `<script>setTimeout(() => { document.body.innerHTML = '<input type="email"><input type="password"><button type="button" onclick="finish()">Sign in</button>'; }, 5000); function finish(){document.title='Home';document.body.innerHTML='Welcome'}</script>`;
      res.setHeader('content-type', 'text/html');
      res.end(`<title>Sign in</title><body>${pages[req.url.slice('/tricky/'.length)] ?? ''}</body>`);
    } else if (req.url === '/redirect-file') {
      res.statusCode = 302; res.setHeader('location', 'file:///C:/Windows/win.ini'); res.end();
    } else {
      fs.readFile(path.join(pageDir, 'index.html')).then(b => { res.setHeader('content-type', 'text/html'); res.end(b); }).catch(() => { res.statusCode = 404; res.end(); });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  sister = http.createServer((req, res) => server.emit('request', req, res));
  await new Promise(resolve => sister.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  mod = createModule({ config: { WORKER_ROOT: path.join(tmp, 'root'), WORKER_BROWSER_PROFILE: path.join(tmp, 'profile') } });
  r = mod.routes;
});

after(async () => {
  if (!enabled) return;
  await mod?.close();
  for (const one of [server, sister]) await new Promise(resolve => { if (!one) return resolve(); one.closeAllConnections?.(); one.close(resolve); });
  await new Promise(resolve => setTimeout(resolve, 500));
  if (tmp) await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('real browser: open, read, click, type, submit', { skip }, async () => {
  const opened = await r.open({ url: `${base}/` });
  assert.equal(opened.title, 'E2E Home');
  const t = await r.text({});
  assert.match(t.text, /Hello Loopback/);
  assert.match(t.text, /Some body text/);

  await r.click({ selector: '#b1' });
  assert.match((await r.text({})).text, /selector-clicked/);
  await r.click({ text: 'visible label' });
  assert.match((await r.text({})).text, /text-clicked/);

  await r.type({ selector: '#q', text: 'hello world' });
  const submitted = await r.click({ selector: 'input[type=submit]' });
  assert.deepEqual(submitted, { clicked: true });
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal(posts.length, 1);
  assert.equal(posts[0], 'q=hello+world');
  assert.match((await r.text({})).text, /Submitted OK/);

  // Enter-key submit path
  await r.open({ url: `${base}/` });
  await r.type({ selector: '#q', text: 'enter key', submit: true });
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal(posts.length, 2);
  assert.equal(posts[1], 'q=enter+key');
});

test('real browser: screenshot is a PNG', { skip }, async () => {
  await r.open({ url: `${base}/` });
  const shot = await r.screenshot({});
  const bytes = await fs.readFile(shot.path);
  assert.equal(bytes.length, shot.bytes);
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
});

test('real browser: cookies persist across close and reopen', { skip }, async () => {
  await r.open({ url: `${base}/cookie` });
  await r.close({});
  await r.open({ url: `${base}/whoami` });
  assert.match((await r.text({})).text, /cookie=wk=persist123/);
});

test('real browser: file://, chrome:// and redirect to file:// are refused', { skip }, async () => {
  await r.open({ url: `${base}/` });
  await assert.rejects(r.open({ url: 'file:///C:/Windows/win.ini' }), /Only http and https/);
  await assert.rejects(r.open({ url: 'chrome://settings' }), /Only http and https/);
  await assert.rejects(r.open({ url: `${base}/redirect-file` }), /Navigation (blocked|failed)/);
  // the page must not have ended up on file://
  const t = await r.text({}).catch(e => ({ error: e.message }));
  assert.ok(t.error || !/^file:/i.test(t.url), 'page is not on file://');
  assert.ok(!(t.text ?? '').includes('[fonts]'), 'win.ini content never read');
  // a fresh open still works afterwards
  assert.equal((await r.open({ url: `${base}/` })).title, 'E2E Home');
});

test('real browser: a sign-in that finishes seconds later counts as signed in', { skip }, async () => {
  for (const route of ['/slow-login', '/slow-login-two-step']) {
    const out = await r.login({ url: `${base}${route}`, username: 'someone@example.com', password: 'not-a-real-password' });
    assert.equal(out.loggedIn, true, `${route}: ${out.needs}`);
    assert.equal(out.title, 'Home');
  }
});

for (const route of ['code-first', 'hidden-password', 'covered-button', 'disabled-button', 'social-first', 'late-form']) {
  test(`real browser: sign-in pattern ${route}`, { skip }, async () => {
    const out = await r.login({ url: `${base}/tricky/${route}`, username: 'someone@example.com', password: 'not-a-real-password' });
    assert.deepEqual([out.loggedIn, out.needs, out.title], [true, 'none', 'Home']);
  });
}

test('real browser: a code split into six boxes gets one digit each', { skip }, async () => {
  const out = await r.login({ url: `${base}/six-boxes`, username: 'someone@example.com', password: 'not-a-real-password', totp: '123456' });
  assert.deepEqual([out.loggedIn, out.title], [true, 'Home']);
});

test('real browser: a form inside another address\'s frame, only for allowed hosts', { skip }, async () => {
  const creds = { url: `${base}/framed`, username: 'someone@example.com', password: 'not-a-real-password' };
  assert.equal((await r.login({ ...creds, allowHosts: ['127.0.0.1'] })).loggedIn, false);
  const out = await r.login({ ...creds, allowHosts: ['127.0.0.1', 'localhost'] });
  assert.deepEqual([out.loggedIn, out.title], [true, 'Home']);
});

test('real browser: a form in a sister address frame', { skip }, async () => {
  const out = await r.login({ url: `${base}/framed-sister`, username: 'someone@example.com', password: 'not-a-real-password', allowHosts: ['127.0.0.1'] });
  assert.deepEqual([out.loggedIn, out.title], [true, 'Home']);
});

test('real browser: a home page with only a sign-in link leads to the form', { skip }, async () => {
  const out = await r.login({ url: `${base}/home-page`, username: 'someone@example.com', password: 'not-a-real-password' });
  assert.deepEqual([out.loggedIn, out.title], [true, 'Home']);
});

test('real browser: process tree is gone after close', { skip }, async () => {
  await r.close({});
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(profileProcesses(path.join(tmp, 'profile')), 0, 'no browser processes left using the profile');
});

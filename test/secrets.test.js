import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createSecrets, createSecretsConnector, totpCode, base32Decode } from '../src/secrets.js';
import { runSecretCli } from '../scripts/secret.js';
import { commands, hooks } from '../scripts/vm-lib.js';

const KEY = 'k'.repeat(40);
const PW = 'Sup3r-Secret-Pw!9';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-'));
const mk = (dir, key = KEY) => createSecrets({ dataDir: dir, env: { SECRETS_KEY: key } });
const rec = { username: 'Alice@Example.com', password: PW, url: 'https://accounts.google.com/', totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' };

test('vault round trip; file is encrypted, 0600, and set works while running', () => {
  const dir = tmp(); const s = mk(dir);
  assert.deepEqual(s.list(), []);
  s.set('Gmail', rec); // normalised
  assert.deepEqual(s.list().map(x => x.name), ['gmail']);
  assert.equal(s.get('GMAIL').password, PW);
  assert.ok(s.has('gmail') && !s.has('nope'));
  const raw = fs.readFileSync(s.file, 'utf8');
  for (const v of [PW, 'Alice', 'google', 'GEZDGN']) assert.ok(!raw.includes(v));
  if (process.platform !== 'win32') assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
  // a second process (the CLI) writing is seen by the running instance without restart
  mk(dir).set('github', { username: 'bob', password: 'pw-pw-pw-1', url: 'https://github.com/' });
  assert.deepEqual(s.list().map(x => x.name), ['gmail', 'github'].sort());
  assert.ok(s.has('github'));
  assert.equal(s.remove('github'), true);
  assert.equal(mk(dir).has('github'), false);
  assert.equal(mk(dir).use('gmail').username, 'Alice@Example.com');
});

test('names are normalised and validated', () => {
  const s = mk(tmp());
  for (const bad of ['', 'a b', '../x', 'x'.repeat(41), '-x', 'ä', 5, null]) assert.throws(() => s.set(bad, rec), /Invalid secret name/);
  s.set('  My.Mail_1  '.replace('_', '-'), rec);
  assert.equal(s.list()[0].name, 'my.mail-1');
});

test('wrong key, missing key, corrupt and tampered files; never overwritten', () => {
  const dir = tmp(); mk(dir).set('gmail', rec);
  const wrong = mk(dir, 'w'.repeat(40));
  assert.throws(() => wrong.list(), /cannot be decrypted/);
  assert.throws(() => wrong.set('x', rec), /refusing to overwrite/);
  assert.equal(wrong.status().connected, false);
  assert.equal(mk(dir).has('gmail'), true); // untouched
  assert.throws(() => mk(dir, 'short').list(), /SECRETS_KEY/);
  assert.equal(createSecrets({ dataDir: tmp(), env: {} }).configured, false);
  assert.throws(() => createSecrets({ dataDir: tmp(), env: {} }).set('a', rec), /SECRETS_KEY/);

  const file = mk(dir).file;
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const flipped = Buffer.from(doc.data, 'base64'); flipped[0] ^= 1;
  fs.writeFileSync(file, JSON.stringify({ ...doc, data: flipped.toString('base64') }));
  assert.throws(() => mk(dir).list(), /cannot be decrypted/);
  fs.writeFileSync(file, '{not json');
  const corrupt = mk(dir);
  assert.throws(() => corrupt.list(), /corrupt/);
  assert.throws(() => corrupt.set('x', rec), /refusing to overwrite/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{not json');
  assert.doesNotThrow(() => mk(dir).status()); // boot never throws
});

test('TOTP matches RFC 6238 vectors (SHA1, secret 12345678901234567890)', () => {
  const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(base32Decode(seed).toString(), '12345678901234567890');
  const v = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']];
  for (const [t, code] of v) {
    assert.equal(totpCode(seed, t * 1000, { digits: 8 }), code);
    assert.equal(totpCode(seed, t * 1000), code.slice(-6));
  }
  assert.throws(() => totpCode('not base32!', 0), /Invalid TOTP/);
  assert.equal(mkWith().totp('gmail', 59000), '287082');
  function mkWith() { const s = mk(tmp()); s.set('gmail', rec); return s; }
});

function fakeRemote({ fail } = {}) {
  const calls = [];
  return {
    calls,
    definitions: () => [{ function: { name: 'remote_browser_open' } }, { function: { name: 'remote_desktop_type' } }],
    async raw(route, body) {
      calls.push({ route, body });
      if (fail) throw new Error(`Remote worker error: bad ${body.password ?? body.text} for ${body.username ?? ''}`);
      if (route === '/v1/browser/login') return { loggedIn: true, title: `Inbox ${PW}`, url: 'https://mail.google.com/mail?token=abc', needs: 'none' };
      return { typed: true };
    },
  };
}

test('connector tools never leak the password, username or totp', async () => {
  const s = mk(tmp()); s.set('gmail', rec);
  const remote = fakeRemote();
  const c = createSecretsConnector({ secrets: s, remote, now: () => 59000 });
  assert.deepEqual(c.definitions().map(d => d.function.name).sort(), ['credentials_request', 'remote_browser_login', 'remote_type_secret', 'secrets_list', 'web_mail_inbox']);
  const outputs = [];
  outputs.push(await c.execute('secrets_list', {}));
  outputs.push(await c.execute('remote_browser_login', { secret: 'gmail' }));
  outputs.push(await c.execute('remote_browser_login', { secret: 'gmail', url: 'https://accounts.google.com/signin' }));
  for (const field of ['username', 'password', 'totp']) outputs.push(await c.execute('remote_type_secret', { secret: 'gmail', field }));
  outputs.push(await c.execute('credentials_request', { name: 'Work-Mail', why: 'read inbox' }));
  const dump = JSON.stringify(outputs.slice(1)); // secrets_list may show usernames by design
  for (const leak of [PW, 'Alice@Example.com', 'GEZDGN', '287082']) assert.ok(!dump.includes(leak), `leaked ${leak}`);
  assert.deepEqual(outputs[0].secrets, [{ name: 'gmail', username: 'Alice@Example.com', url: 'https://accounts.google.com/', hasTotp: true }]);
  assert.ok(!JSON.stringify(outputs[0]).includes(PW));
  assert.deepEqual(outputs[1], { loggedIn: true, title: 'Inbox [REDACTED]', url: 'https://mail.google.com/mail', needs: 'none', untrusted: true, source: 'remote_worker' });
  const login = remote.calls.find(x => x.route === '/v1/browser/login').body;
  assert.equal(login.password, PW); assert.equal(login.totp, '287082'); assert.deepEqual(login.allowHosts, ['accounts.google.com']);
  assert.deepEqual(remote.calls.filter(x => x.route === '/v1/desktop/type').map(x => x.body.text), ['Alice@Example.com', PW, '287082']);
  assert.equal(outputs.at(-1).needsOwner, true);
  assert.match(outputs.at(-1).message, /\/addaccount work-mail/);
  assert.match(outputs.at(-1).message, /Do not ask them to type the password in the conversation/);
});

test('connector refuses unbound sites, unknown secrets, bad args and redacts errors', async () => {
  const s = mk(tmp()); s.set('gmail', rec); s.set('nosite', { username: 'u', password: 'pw-pw-pw-2' });
  const c = createSecretsConnector({ secrets: s, remote: fakeRemote() });
  await assert.rejects(c.execute('remote_browser_login', { secret: 'gmail', url: 'https://evil.test/' }), /not a site this secret is bound to/);
  await assert.rejects(c.execute('remote_browser_login', { secret: 'gmail', url: 'https://accounts.google.com.evil.test/' }), /not a site/);
  await assert.rejects(c.execute('remote_browser_login', { secret: 'nosite' }), /no bound site/);
  await assert.rejects(c.execute('remote_browser_login', { secret: 'ghost' }), /Unknown secret/);
  await assert.rejects(c.execute('remote_browser_login', { secret: 'gmail', extra: 1 }), /Unknown argument/);
  await assert.rejects(c.execute('remote_type_secret', { secret: 'gmail', field: 'pin' }), /Invalid/);
  await assert.rejects(c.execute('remote_type_secret', { secret: 'nosite', field: 'totp' }), /no bound site/);
  s.set('plain', { username: 'u', password: 'pw-pw-pw-3', url: 'https://plain.example/' });
  await assert.rejects(c.execute('remote_type_secret', { secret: 'plain', field: 'totp' }), /no TOTP/);
  const bad = createSecretsConnector({ secrets: s, remote: fakeRemote({ fail: true }) });
  for (const args of [['remote_browser_login', { secret: 'gmail' }], ['remote_type_secret', { secret: 'gmail', field: 'password' }]]) {
    await assert.rejects(bad.execute(...args), err => { assert.ok(!err.message.includes(PW) && !err.message.includes('Alice@Example.com')); return true; });
  }
  assert.deepEqual(createSecretsConnector({ secrets: createSecrets({ dataDir: tmp(), env: {} }), remote: fakeRemote() }).definitions().map(d => d.function.name), ['credentials_request']);
});

test('CLI: values come only from hidden prompts, never arguments', async () => {
  const s = mk(tmp()); const out = []; const answers = ['https://github.com/', 'bob']; const secretsIn = [PW, PW, 'GEZDGNBVGY3TQOJQ'];
  await runSecretCli(['set', 'GitHub'], { secrets: s, out: m => out.push(m), visible: async () => answers.shift() ?? '', hidden: async () => secretsIn.shift() });
  assert.equal(s.get('github').password, PW);
  assert.ok(!out.join('\n').includes(PW));
  await runSecretCli(['list'], { secrets: s, out: m => out.push(m) });
  assert.ok(out.join('\n').includes('github\tbob'));
  assert.ok(!out.join('\n').includes('GEZDGN'));
  await assert.rejects(runSecretCli(['set', 'x', PW], { secrets: s }), /extra arguments/);
  await assert.rejects(runSecretCli(['set', 'x'], { secrets: s, visible: async () => '', hidden: (() => { const a = ['one', 'two']; return async () => a.shift(); })() }), /do not match/);
  await runSecretCli(['remove', 'github'], { secrets: s, out: m => out.push(m) });
  assert.equal(s.has('github'), false);
});

test('vm secret command runs docker compose exec in the agent and rejects bad usage', () => {
  const calls = [];
  const saved = { spawnSync: hooks.spawnSync };
  hooks.spawnSync = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return cmd === 'docker' && args[0] === 'info' ? { status: 0, stdout: '' } : cmd === 'nvidia-smi' ? { status: 1 } : { status: 0 }; };
  try {
    commands.secret(['set', 'gmail']);
    const exec = calls.find(c => c.args.includes('exec'));
    assert.ok(exec.args.join(' ').endsWith('exec agent node scripts/secret.js set gmail'));
    assert.ok(!exec.args.includes('-T'));
    assert.equal(exec.opts.stdio, 'inherit');
    for (const bad of [[], ['set'], ['list', 'x'], ['remove'], ['set', 'a', 'pw'], ['set', '../x'], ['nuke', 'x']]) assert.throws(() => commands.secret(bad), /Usage/);
  } finally { hooks.spawnSync = saved.spawnSync; }
});

test('remote_type_secret refuses when the focused window shows another site, types when it matches or cannot be told', async () => {
  const s = mk(tmp()); s.set('gmail', rec);
  const mkRemote = tree => { const calls = []; return { calls, definitions: () => [{ function: { name: 'remote_browser_open' } }, { function: { name: 'remote_desktop_type' } }], async raw(route, body) { calls.push(route); if (route === '/v1/desktop/ui_tree') { if (tree instanceof Error) throw tree; return tree; } return { typed: true }; } }; };
  const evil = mkRemote({ text: 'Address: https://evil.example/login  Sign in' });
  await assert.rejects(createSecretsConnector({ secrets: s, remote: evil }).execute('remote_type_secret', { secret: 'gmail', field: 'password' }), /does not show a site/);
  assert.ok(!evil.calls.includes('/v1/desktop/type'));
  const good = mkRemote({ text: 'https://accounts.google.com/signin' });
  assert.equal((await createSecretsConnector({ secrets: s, remote: good }).execute('remote_type_secret', { secret: 'gmail', field: 'password' })).typed, true);
  for (const tree of [{ text: 'no urls here' }, new Error('no tree')]) {
    const r = mkRemote(tree);
    const out = await createSecretsConnector({ secrets: s, remote: r }).execute('remote_type_secret', { secret: 'gmail', field: 'username' });
    assert.deepEqual(Object.keys(out).sort(), ['field', 'source', 'typed', 'untrusted']);
    assert.ok(r.calls.includes('/v1/desktop/type'));
  }
});

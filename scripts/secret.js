#!/usr/bin/env node
// Vault CLI, meant to run INSIDE the agent container (npm run vm:secret -- set <name>).
// Passwords are read from a hidden terminal prompt: never from arguments, never echoed, never logged.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSecrets, validateName } from '../src/secrets.js';

/** Read one line from a TTY with echo off. */
export function promptHidden(question, { stdin = process.stdin, stdout = process.stdout } = {}) {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') return reject(new Error('A terminal is required to type secrets (run through npm run vm:secret)'));
    stdout.write(question);
    let buf = '';
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    const done = (err, value) => { stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', onData); stdout.write('\n'); err ? reject(err) : resolve(value); };
    const onData = chunk => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(null, buf);
        if (ch === '\u0003') return done(new Error('Cancelled'));
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
        else if (ch >= ' ') buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

export function promptVisible(question, { stdin = process.stdin, stdout = process.stdout } = {}) {
  return new Promise((resolve, reject) => {
    stdout.write(question);
    let buf = '';
    stdin.resume(); stdin.setEncoding('utf8');
    const onData = chunk => { buf += chunk; const i = buf.search(/\r|\n/); if (i >= 0) { stdin.removeListener('data', onData); stdin.pause(); resolve(buf.slice(0, i)); } };
    stdin.on('data', onData); stdin.once('end', () => reject(new Error('Input closed')));
  });
}

export async function runSecretCli(argv, { secrets, out = console.log, hidden = promptHidden, visible = promptVisible } = {}) {
  const [cmd, name, ...extra] = argv;
  if (extra.length) throw new Error('Unexpected extra arguments (passwords are never passed as arguments)');
  if (cmd === 'list') {
    const rows = secrets.list();
    if (!rows.length) out('No secrets stored.');
    for (const r of rows) out(`${r.name}\t${r.username}${r.url ? `\t${r.url}` : ''}${r.hasTotp ? '\t[totp]' : ''}`);
    return;
  }
  if (cmd === 'remove') {
    if (!name) throw new Error('Usage: secret remove <name>');
    out(secrets.remove(name) ? `Removed ${validateName(name)}.` : 'No such secret.');
    return;
  }
  if (cmd === 'set') {
    if (!name) throw new Error('Usage: secret set <name>');
    const n = validateName(name);
    if (!secrets.configured) throw new Error('SECRETS_KEY is not set in the agent container (at least 32 characters). See docs/SECRETS.md.');
    const url = (await visible('Site url the login is bound to (e.g. https://accounts.google.com/): ')).trim();
    const username = (await visible('Username / email: ')).trim();
    const password = await hidden('Password (hidden): ');
    const again = await hidden('Repeat password: ');
    if (password !== again) throw new Error('Passwords do not match; nothing saved');
    const totpSecret = (await hidden('TOTP seed, base32 (hidden, optional, Enter to skip): ')).trim();
    const hosts = (await visible('Extra allowed hostnames, comma separated (optional): ')).split(',').map(h => h.trim()).filter(Boolean);
    secrets.set(n, { username, password, url: url || undefined, ...(totpSecret ? { totpSecret } : {}), ...(hosts.length ? { hosts } : {}) });
    out(`Saved ${n}.`);
    return;
  }
  throw new Error('Usage: secret set <name> | list | remove <name>');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dataDir = path.resolve(process.env.DATA_DIR || './data');
  try { await runSecretCli(process.argv.slice(2), { secrets: createSecrets({ dataDir }) }); }
  catch (e) { console.error(`Error: ${e.message}`); process.exit(1); }
}

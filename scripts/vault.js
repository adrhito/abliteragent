// Manage encrypted API keys for model profiles. Keys are read from a hidden prompt (never argv, never echoed).
//   VAULT_PASSPHRASE=... node scripts/vault.js set <name>     (prompts for the key)
//   VAULT_PASSPHRASE=... node scripts/vault.js list | delete <name>
import { createVault } from '../src/models.js';
import path from 'node:path';

const [command, name] = process.argv.slice(2);
const dataDir = path.resolve(process.env.DATA_DIR || './data');
const passphrase = process.env.VAULT_PASSPHRASE;
if (!passphrase || passphrase.length < 12) { console.error('Set VAULT_PASSPHRASE (at least 12 characters) in your environment first.'); process.exit(2); }
const vault = createVault({ dataDir, passphraseProvider: () => passphrase });

function readHidden(prompt) {
  return new Promise(resolve => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume(); stdin.setEncoding('utf8');
    let value = '';
    stdin.on('data', function onData(chunk) {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { if (stdin.isTTY) stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); process.stdout.write('\n'); return resolve(value); }
        if (ch === '\u0003') process.exit(130);
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1); else value += ch;
      }
    });
  });
}

try {
  if (command === 'list') console.log((await vault.list()).join('\n') || '(empty)');
  else if (command === 'delete' && name) { await vault.delete(name); console.log(`Deleted ${name}.`); }
  else if (command === 'set' && name) {
    const key = (await readHidden(`API key for ${name} (hidden): `)).trim();
    if (!key) throw new Error('Empty key.');
    await vault.set(name, key); console.log(`Stored ${name} (encrypted).`);
  } else { console.error('Usage: node scripts/vault.js set <name> | list | delete <name>'); process.exit(2); }
} catch (error) { console.error(error.message); process.exit(1); }

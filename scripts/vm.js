#!/usr/bin/env node
// Launcher for the sandboxed Linux machine. Usage: node scripts/vm.js <command> [options]  (see docs/VM.md)
// Logic lives in vm-lib.js so the setup wizard can import it without a circular top-level await.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commands } from './vm-lib.js';
export * from './vm-lib.js';

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd = 'help', ...argv] = process.argv.slice(2);
  if (!commands[cmd]) { console.log('Commands: setup (guided), check [--json], telegram (connect and pair your phone), up [--model <preset|tag>] [--gpu auto|on|off], dashboard (open it signed in), window, add <name|file.gguf>, down, status, logs, token, models, model <preset|tag> [--chat], shell, secret set <name>|list|remove <name>, sms [telnyx|off] (text-message setup), lite (cap sandbox RAM and CPU), reset --yes'); process.exit(cmd === 'help' ? 0 : 1); }
  try { await commands[cmd](argv); } catch (e) { console.error(`\nError: ${e.message}`); process.exit(1); }
}

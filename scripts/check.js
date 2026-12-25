// What is ready and what to do next, for a person or a setup agent. Never prints a secret.
import { statfsSync } from 'node:fs';
import os from 'node:os';

export function summarize({ nodeVersion, docker, env, running, ramGb, diskGb }) {
  const nodeOk = Number(String(nodeVersion).replace(/^v/, '').split('.')[0]) >= 24;
  const telegram = env.get('TELEGRAM_ENABLED') === 'true' && Boolean(env.get('TELEGRAM_BOT_TOKEN')) && Boolean(env.get('TELEGRAM_OWNER_IDS'));
  const warnings = [];
  if (ramGb < 15) warnings.push(`This computer has ${ramGb} GB of memory. 16 GB is recommended; use the "tiny" model.`);
  if (diskGb !== null && diskGb < 15) warnings.push(`Only ${diskGb} GB of disk is free. The first install needs about 15 GB.`);
  if (docker.ok && !docker.gpu) warnings.push('No NVIDIA GPU was found, so replies will be slow.');
  const next = !nodeOk ? 'Install Node.js 24 or newer from https://nodejs.org'
    : !docker.ok ? docker.why
    : !running ? 'npm run go   (or without questions: node scripts/vm.js setup --yes --no-telegram --no-mail)'
    : !telegram ? 'npm run vm:telegram   (the person runs this: it asks for the bot token and pairs their phone)'
    : 'Done. Send the bot a message in Telegram.';
  return { node: { ok: nodeOk, version: nodeVersion }, docker: { ok: docker.ok, gpu: Boolean(docker.gpu), problem: docker.ok ? null : docker.why }, memoryGb: ramGb, freeDiskGb: diskGb, model: env.get('MODEL_NAME') || null, running, telegram, warnings, next };
}

export function machine(dir) {
  let diskGb = null;
  try { const s = statfsSync(dir); diskGb = Math.round(s.bavail * s.bsize / 2 ** 30); } catch { /* unknown */ }
  return { nodeVersion: process.version, ramGb: Math.round(os.totalmem() / 2 ** 30), diskGb };
}

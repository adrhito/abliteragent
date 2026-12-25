// Library for the sandboxed Linux machine. Usage: node scripts/vm.js <command> [options]
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { viewKey } from '../src/view-key.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Test seam: tests swap these for fakes so nothing touches Docker or the real .env.
export const hooks = { spawn, spawnSync, fetch: (...a) => globalThis.fetch(...a), envPath: path.join(root, '.env'), platform: process.platform, healthMs: 120000, sleepMs: ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) };
const presets = JSON.parse(readFileSync(path.join(root, 'src', 'presets.json'), 'utf8'));
const OLLAMA_TAG = /^[A-Za-z0-9][A-Za-z0-9._\-/]*(:[A-Za-z0-9._\-]+)?$/;

export function resolveModel(input, table = presets) {
  const key = String(input ?? table.default).trim();
  const tag = table.presets[key]?.tag ?? key;
  if (!OLLAMA_TAG.test(tag) || tag.length > 200) throw new Error(`"${key}" is not a preset or a valid Ollama model tag`);
  return tag;
}

export function parseEnv(text) {
  const out = new Map();
  for (const line of text.split(/\r?\n/)) { const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line); if (m) out.set(m[1], m[2].trim()); }
  return out;
}

export function setEnvKey(text, key, value) {
  const lines = text.split(/\r?\n/);
  const re = new RegExp(`^\\s*${key}\\s*=`);
  const i = lines.findIndex(l => re.test(l));
  if (i >= 0) lines[i] = `${key}=${value}`; else { if (lines.length && lines[lines.length - 1] === '') lines.pop(); lines.push(`${key}=${value}`, ''); }
  return lines.join('\n');
}

export function loadEnv() { return existsSync(hooks.envPath) ? readFileSync(hooks.envPath, 'utf8') : ''; }
// Atomic: write a private temp file next to .env, then rename over it, so a crash never leaves a truncated .env.
export function saveEnv(text) {
  const target = hooks.envPath, tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* best effort (Windows) */ }
    renameSync(tmp, target);
  } catch (e) { try { rmSync(tmp, { force: true }); } catch { /* ignore */ } throw e; }
}

function ensureSecrets(model) {
  let text = loadEnv(); const env = parseEnv(text); let changed = false;
  for (const [k, bytes] of [['ADMIN_TOKEN', 24], ['WORKER_TOKEN', 24]]) {
    if (!env.get(k) || env.get(k).length < 32) { text = setEnvKey(text, k, randomBytes(bytes).toString('hex')); changed = true; }
  }
  if (model) { text = setEnvKey(text, 'MODEL_NAME', model); changed = true; } else if (!env.get('MODEL_NAME')) { text = setEnvKey(text, 'MODEL_NAME', resolveModel()); changed = true; }
  if (changed) saveEnv(text);
  return parseEnv(text);
}

function run(cmd, args, opts = {}) {
  const r = hooks.spawnSync(cmd, args, { cwd: root, stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', encoding: 'utf8', shell: false });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  return r;
}

// Turns the result of `docker info` into a clear, actionable state.
export function classifyDockerInfo(r, platform = process.platform) {
  const text = `${r.stderr ?? ''} ${r.error?.message ?? ''}`;
  if (r.error?.code === 'ENOENT') return { ok: false, kind: 'not-installed', why: 'Docker is not installed. Install Docker Desktop (Windows/macOS) or Docker Engine (Linux): https://docs.docker.com/get-docker/' };
  if (r.error?.code === 'ETIMEDOUT' || (r.signal && !r.status) || /starting|initializ|not ready|503/i.test(text)) return { ok: false, kind: 'starting', why: 'Docker is still starting (it did not answer in time). Wait until the Docker Desktop whale says "running", then run this again.' };
  if (r.error) return { ok: false, kind: 'error', why: `Could not run docker: ${r.error.message}` };
  if (r.status !== 0) {
    if (/permission denied/i.test(text)) return { ok: false, kind: 'permission', why: platform === 'linux' ? 'Docker is running but your user may not use it (permission denied). Add yourself to the docker group, then log out and back in:\n  sudo usermod -aG docker $USER' : 'Docker refused access (permission denied). Run this from a user that is allowed to use Docker.' };
    return { ok: false, kind: 'daemon-down', why: 'Docker is installed but the daemon is not running. Start Docker Desktop (or: sudo systemctl start docker) and run this again.' };
  }
  return { ok: true };
}

export function dockerReady() {
  const r = hooks.spawnSync('docker', ['info', '--format', '{{json .Runtimes}}'], { encoding: 'utf8', timeout: 15000 });
  const c = classifyDockerInfo(r, hooks.platform);
  if (!c.ok) return c;
  let gpu = /nvidia/i.test(r.stdout ?? '');
  // Docker Desktop + WSL2 may not list the nvidia runtime; a working nvidia-smi on the host also counts.
  if (!gpu) { const n = hooks.spawnSync('nvidia-smi', ['-L'], { encoding: 'utf8', timeout: 10000 }); gpu = !n.error && n.status === 0 && /GPU/i.test(n.stdout ?? ''); }
  return { ok: true, gpu };
}

// The GPU choice `up` saved in .env wins over re-detection, so every command uses the same compose files.
export function gpuFromEnv(envText, detected = false) {
  const files = parseEnv(envText).get('COMPOSE_FILE');
  if (!files) return !!detected;
  return /docker-compose\.gpu\.yml/.test(files);
}
const currentGpu = d => gpuFromEnv(loadEnv(), d.gpu);

// Opt-in add-ons (docker/compose.tunnel.yml, compose.webhook.yml, ...) live in COMPOSE_FILE in .env; explicit -f flags would otherwise hide them.
function composeExtras() {
  const raw = parseEnv(loadEnv()).get('COMPOSE_FILE') || '';
  return raw.split(/[,;]/).map(x => x.trim().replace(/\\/g, '/')).filter(x => /^docker\/compose\.[a-z0-9-]+\.yml$/.test(x));
}
function composeArgs(gpu) {
  const files = ['-f', 'docker-compose.yml'];
  if (gpu) files.push('-f', 'docker-compose.gpu.yml');
  for (const f of composeExtras()) files.push('-f', f);
  return ['compose', ...files];
}

async function waitHealthy(port, ms = hooks.healthMs) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await hooks.fetch(`http://127.0.0.1:${port}/healthz`); if (r.ok) return true; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 1500));
  }
  return false;
}

function waitOllama(gpu, ms = 90000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = hooks.spawnSync('docker', [...composeArgs(gpu), 'exec', '-T', 'ollama', 'ollama', 'list'], { cwd: root, encoding: 'utf8' });
    if (r.status === 0) return;
    hooks.sleepMs(1500);
  }
  throw new Error('The model server (ollama) did not start. Run: npm run vm:logs -- ollama');
}

function pullModel(gpu, tag) {
  waitOllama(gpu);
  console.log(`Pulling ${tag} into the sandbox (one time; kept in a Docker volume)...`);
  const r = run('docker', [...composeArgs(gpu), 'exec', '-T', 'ollama', 'ollama', 'pull', tag]);
  if (r.status !== 0) throw new Error(`Could not pull ${tag}. Check the tag exists on ollama.com/library or the huihui_ai profile.`);
}

function parseFlags(argv) {
  const flags = { model: undefined, gpu: 'auto', chat: false, rest: [] };
  const value = (name, i) => { const v = argv[i + 1]; if (v === undefined || v === '' || v.startsWith('--')) throw new Error(`${name} needs a value`); return v; };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--model') flags.model = value('--model', i++);
    else if (argv[i] === '--gpu') flags.gpu = value('--gpu', i++);
    else if (argv[i] === '--chat') flags.chat = true;
    else flags.rest.push(argv[i]);
  }
  if (!['auto', 'on', 'off'].includes(flags.gpu)) throw new Error('--gpu must be auto, on or off');
  return flags;
}

const GPU_HINT = '\nA GPU was enabled. If Docker could not use it, retry without: npm run vm:up -- --gpu off';

export const commands = {
  async setup(argv) { const { runSetup } = await import('./setup-vm.js'); await runSetup(argv); },
  async go(argv) { return commands.setup(argv); },
  async check(argv) {
    const { summarize, machine } = await import('./check.js');
    const env = parseEnv(loadEnv()), docker = dockerReady();
    let running = false;
    try { running = (await hooks.fetch(`http://127.0.0.1:${env.get('DASHBOARD_PORT') || '3210'}/healthz`)).ok; } catch { /* not running */ }
    const report = summarize({ ...machine(root), docker, env, running });
    if (argv.includes('--json')) { console.log(JSON.stringify(report, null, 2)); return; }
    console.log(`Node ${report.node.version}: ${report.node.ok ? 'ok' : 'too old'}\nDocker: ${report.docker.ok ? 'ok' : report.docker.problem}\nAssistant: ${report.running ? 'running' : 'not running'}\nTelegram: ${report.telegram ? 'set up' : 'not set up'}${report.warnings.map(w => `\nWarning: ${w}`).join('')}\nNext: ${report.next}`);
  },
  /** Connect Telegram: the token is typed at a hidden prompt, then the phone is paired with a one-time code. */
  async telegram() {
    const { buildDefaultIo, validateBotToken } = await import('./setup-vm.js');
    const { pairOwner } = await import('./pair.js');
    const d = dockerReady(); if (!d.ok) throw new Error(d.why);
    if (!process.stdin.isTTY) throw new Error('Run this yourself in a terminal: it asks for your bot token at a hidden prompt.');
    const io = await buildDefaultIo();
    console.log('In Telegram, open @BotFather, send /newbot, answer its questions and copy the token.');
    const saved = parseEnv(loadEnv()).get('TELEGRAM_BOT_TOKEN') || '';
    const token = String(await io.askHidden(`Bot token (hidden${saved ? ', Enter keeps the saved one' : ''}): `) ?? '').trim() || saved;
    const check = await validateBotToken(token, io.fetch);
    if (!check.ok) throw new Error(check.why);
    run('docker', [...composeArgs(currentGpu(d)), 'stop', 'agent']); // two readers of one bot conflict
    const owner = await pairOwner({ token, username: check.username, fetchImpl: hooks.fetch });
    if (!owner) throw new Error('No code arrived. Run npm run vm:telegram again when you are ready.');
    let text = loadEnv();
    for (const [k, v] of [['TELEGRAM_ENABLED', 'true'], ['TELEGRAM_BOT_TOKEN', token], ['TELEGRAM_OWNER_IDS', owner]]) text = setEnvKey(text, k, v);
    saveEnv(text);
    await commands.up([]);
    console.log(`\nSend hi to @${check.username}.`);
  },
  async up(argv) {
    const flags = parseFlags(argv); const d = dockerReady();
    if (!d.ok) throw new Error(d.why);
    // "auto" keeps an earlier choice: someone who turned the GPU off to fix a failure stays off.
    const chosen = /^COMPOSE_FILE=(.*)$/m.exec(loadEnv())?.[1];
    const gpu = flags.gpu === 'on' || (flags.gpu === 'auto' && d.gpu && (!chosen || chosen.includes('gpu')));
    const model = flags.model ? resolveModel(flags.model) : undefined;
    const env = ensureSecrets(model);
    // Remember the GPU choice so a plain `docker compose ...` (or a later run) cannot silently recreate the model server on CPU.
    { let t = loadEnv(); t = setEnvKey(t, 'COMPOSE_PATH_SEPARATOR', ','); t = setEnvKey(t, 'COMPOSE_FILE', [ 'docker-compose.yml', ...(gpu ? ['docker-compose.gpu.yml'] : []), ...composeExtras() ].join(',')); saveEnv(t); }
    const tag = env.get('MODEL_NAME');
    console.log(`Sandbox GPU: ${gpu ? 'NVIDIA enabled' : 'off (CPU)'}   Model: ${tag}`);
    let r = run('docker', [...composeArgs(gpu), 'up', '-d', '--build', 'ollama', 'worker']);
    if (r.status !== 0) throw new Error(`docker compose failed to start the base services${gpu ? GPU_HINT : ''}`);
    pullModel(gpu, tag);
    r = run('docker', [...composeArgs(gpu), 'up', '-d', '--build', 'agent']);
    if (r.status !== 0) throw new Error(`docker compose failed to start the agent${gpu ? GPU_HINT : ''}`);
    const port = process.env.DASHBOARD_PORT || env.get('DASHBOARD_PORT') || '3210';
    if (!(await waitHealthy(port))) throw new Error(`The agent did not become healthy. Run: npm run vm:logs`);
    console.log(`\nReady. Dashboard: http://127.0.0.1:${port}\nTo open it signed in: npm run vm:dashboard`);
  },
  down() { const d = dockerReady(); if (!d.ok) throw new Error(d.why); run('docker', [...composeArgs(currentGpu(d)), 'down']); },
  status() {
    const d = dockerReady(); if (!d.ok) throw new Error(d.why);
    run('docker', [...composeArgs(currentGpu(d)), 'ps']);
  },
  logs(argv) { const d = dockerReady(); if (!d.ok) throw new Error(d.why); run('docker', [...composeArgs(currentGpu(d)), 'logs', '--tail', '100', ...argv]); },
  token() { const t = parseEnv(loadEnv()).get('ADMIN_TOKEN'); if (!t) throw new Error('No token yet; run npm run vm:up'); console.log(t); },
  /** Open the dashboard already signed in, with a one-time code so the token never reaches the address bar. */
  async dashboard() {
    const env = parseEnv(loadEnv()); const token = env.get('ADMIN_TOKEN');
    if (!token) throw new Error('No token yet; run npm run vm:up');
    const base = `http://127.0.0.1:${env.get('DASHBOARD_PORT') || '3210'}`;
    let code;
    try {
      const r = await hooks.fetch(`${base}/api/login-code`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
      if (r.ok) code = (await r.json()).code;
    } catch { /* not running */ }
    if (!/^[0-9a-f]{64}$/.test(code ?? '')) throw new Error('The agent did not answer. Start it with npm run vm:up, then try again.');
    const url = `${base}/#code=${code}`;
    const [cmd, args] = hooks.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : [hooks.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
    const child = hooks.spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on?.('error', () => console.error(`Could not open a browser. Open ${base} and use npm run vm:token.`));
    child.unref();
    console.log('Opening the dashboard. The sign-in link works once and expires in a minute.');
  },
  /** Open a small window on this computer that shows the conversation as it happens. */
  window() {
    const env = parseEnv(loadEnv()); const token = env.get('ADMIN_TOKEN');
    if (!token) throw new Error('No token yet; run npm run vm:up');
    const url = `http://127.0.0.1:${env.get('DASHBOARD_PORT') || '3210'}/window#k=${viewKey(token)}`;
    const app = [`--app=${url}`, '--window-size=420,720'];
    const tries = hooks.platform === 'win32'
      ? ['ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA'].flatMap(v => process.env[v] ? [[path.join(process.env[v], 'Microsoft/Edge/Application/msedge.exe'), app], [path.join(process.env[v], 'Google/Chrome/Application/chrome.exe'), app]] : []).filter(([exe]) => existsSync(exe))
      : hooks.platform === 'darwin' ? [['open', [url]]] : [['xdg-open', [url]]];
    if (!tries.length) throw new Error('No Edge or Chrome found. Open http://127.0.0.1:3210 instead.');
    hooks.spawn(tries[0][0], tries[0][1], { detached: true, stdio: 'ignore' }).unref();
    console.log('Opened the conversation window.');
  },
  /** Download a model, or import a local .gguf file, without switching to it. Pick it later with /model. */
  add(argv) {
    const input = String(argv[0] ?? '').trim();
    if (!input) throw new Error('Give a model name, a hf.co link or a path to a .gguf file.');
    const d = dockerReady(); if (!d.ok) throw new Error(d.why);
    const gpu = currentGpu(d);
    const exec = args => run('docker', [...composeArgs(gpu), 'exec', '-T', 'ollama', ...args]).status;
    if (!/\.gguf$/i.test(input)) {
      const tag = resolveModel(input.replace(/^https?:\/\//i, '').replace(/^huggingface\.co\//i, 'hf.co/'));
      pullModel(gpu, tag);
      console.log(`Added ${tag}. Send /model to the bot to switch to it.`);
      return;
    }
    const file = path.resolve(input);
    if (!existsSync(file)) throw new Error(`No such file: ${file}`);
    const name = path.basename(file).replace(/\.gguf$/i, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 60) || 'my-model';
    waitOllama(gpu);
    if (run('docker', [...composeArgs(gpu), 'cp', file, 'ollama:/tmp/import.gguf']).status !== 0) throw new Error('Could not copy the file into the model server.');
    const status = exec(['sh', '-c', `printf 'FROM /tmp/import.gguf\\n' > /tmp/Modelfile && ollama create ${name} -f /tmp/Modelfile`]);
    exec(['rm', '-f', '/tmp/import.gguf', '/tmp/Modelfile']);
    if (status !== 0) throw new Error('The model server could not import that file.');
    console.log(`Added ${name}. Send /model to the bot to switch to it.`);
  },
  models() {
    for (const [k, v] of Object.entries(presets.presets)) console.log(`${k.padEnd(15)} ${v.tag}${k === presets.default ? '  (default)' : ''}\n        ${v.note}`);
    console.log(`\n${presets.custom}`);
  },
  async model(argv) {
    const flags = parseFlags(argv);
    const input = flags.rest[0]; if (!input) { commands.models(); return; }
    const tag = resolveModel(input);
    if (!flags.chat && tag === presets.presets.vision?.tag) {
      console.log(`${tag} is the vision model: it reads screenshots and belongs in GUI_MODEL, not as the chat model.\nNothing was changed. To really use it as the chat model, add --chat:  npm run vm:model -- ${input} --chat`);
      return;
    }
    const d = dockerReady(); if (!d.ok) throw new Error(d.why);
    const gpu = currentGpu(d);
    const previous = parseEnv(loadEnv()).get('MODEL_NAME');
    const env = ensureSecrets(tag);
    const rollback = () => { if (previous !== undefined && previous !== tag) { try { saveEnv(setEnvKey(loadEnv(), 'MODEL_NAME', previous)); } catch { /* best effort */ } } };
    try {
      let r = run('docker', [...composeArgs(gpu), 'up', '-d', 'ollama']);
      if (r.status !== 0) throw new Error(`docker compose failed to start the model server${gpu ? GPU_HINT : ''}`);
      pullModel(gpu, tag);
      r = run('docker', [...composeArgs(gpu), 'up', '-d', '--force-recreate', 'agent']);
      if (r.status !== 0) throw new Error('docker compose failed to restart the agent with the new model');
      const port = process.env.DASHBOARD_PORT || env.get('DASHBOARD_PORT') || '3210';
      if (!(await waitHealthy(port))) throw new Error('The agent did not become healthy with the new model. Run: npm run vm:logs');
    } catch (e) { rollback(); throw e; }
    console.log(`Now using ${tag}`);
  },
  // Runs the vault CLI inside the agent container with a TTY so passwords are typed at hidden prompts, never as arguments.
  secret(argv) {
    const [sub, name, ...extra] = argv;
    if (!['set', 'list', 'remove'].includes(sub) || extra.length || (sub === 'list') !== (name === undefined) || (name !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(name))) {
      throw new Error('Usage: npm run vm:secret -- set <name> | list | remove <name>   (names: letters, digits, . _ - ; max 40)');
    }
    const d = dockerReady(); if (!d.ok) throw new Error(d.why);
    const r = run('docker', [...composeArgs(currentGpu(d)), 'exec', 'agent', 'node', 'scripts/secret.js', sub, ...(name ? [name] : [])]);
    if (r.status !== 0) throw new Error('The secret command failed. Is the agent running (npm run vm:up) and SECRETS_KEY set in .env?');
  },
  /** Text-message (SMS) setup through Twilio: saves the account in .env, adds the free tunnel, and the agent wires the webhook itself. */
  async sms(argv) {
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const q = async (t, hidden = false) => {
      if (!hidden) return (await rl.question(t)).trim();
      const w = rl.output.write.bind(rl.output); process.stdout.write(t); rl.output.write = () => true;
      try { return (await rl.question('')).trim(); } finally { rl.output.write = w; process.stdout.write('\n'); }
    };
    try {
      if (argv[0] === 'off') { let t = loadEnv(); t = setEnvKey(t, 'SMS_ENABLED', 'false'); t = setEnvKey(t, 'TELNYX_ENABLED', 'false'); saveEnv(t); console.log('SMS is off. Run npm run vm:up to apply.'); return; }
      if (argv[0] === 'telnyx') {
        console.log('Text messages through a Telnyx number (docs/TELNYX.md).\nYou need from portal.telnyx.com: an API key, the public key, your Telnyx number and its messaging profile ID.\n');
        const key = await q('API key (hidden): ', true);
        const pub = await q('Public key: ');
        const profile = await q('Messaging profile ID: ');
        const number = await q('Your Telnyx number, like +15551234567: ');
        const mine = await q('Your own phone number, like +15557654321: ');
        if (!key || Buffer.from(pub, 'base64').length !== 32 || !/^[0-9a-f-]{36}$/i.test(profile)) throw new Error('The API key, public key or profile ID does not look right.');
        if (!/^\+[1-9]\d{6,14}$/.test(number) || !/^\+[1-9]\d{6,14}$/.test(mine)) throw new Error('Phone numbers must look like +15551234567.');
        let env = loadEnv();
        for (const [k, v] of [['TELNYX_ENABLED', 'true'], ['TELNYX_API_KEY', key], ['TELNYX_PUBLIC_KEY', pub], ['TELNYX_MESSAGING_PROFILE_ID', profile], ['TELNYX_PHONE_NUMBER', number], ['OWNER_PHONES', mine], ['SMS_ENABLED', 'false']]) env = setEnvKey(env, k, v);
        const list = new Set((parseEnv(env).get('COMPOSE_FILE') || 'docker-compose.yml').split(/[,;]/).filter(Boolean));
        list.add('docker/compose.webhook.yml'); list.add('docker/compose.tunnel.yml');
        env = setEnvKey(env, 'COMPOSE_PATH_SEPARATOR', ','); env = setEnvKey(env, 'COMPOSE_FILE', [...list].join(','));
        saveEnv(env);
        const docker = dockerReady(); if (!docker.ok) { console.log('Saved. Docker is not running; run npm run vm:up later.'); return; }
        if (run('docker', [...composeArgs(currentGpu(docker)), 'up', '-d', '--build', 'tunnel', 'agent']).status !== 0) throw new Error('docker compose failed; run npm run vm:logs');
        console.log('\nDone. Within about a minute the assistant points your messaging profile at itself. Then text your Telnyx number.');
        return;
      }
      console.log('Text messages use a Twilio phone number (twilio.com, a trial account works to start).\nYou need: Account SID and Auth Token (Twilio console home), your Twilio number, and your own mobile number.\n');
      const sid = await q('Account SID (starts with AC): ');
      if (!/^AC[0-9a-fA-F]{32}$/.test(sid)) throw new Error('That does not look like an Account SID (AC plus 32 characters).');
      const token = await q('Auth Token (hidden): ', true);
      if (token.length < 16) throw new Error('That Auth Token looks too short.');
      const from = await q('Your Twilio number, like +15551234567: ');
      const me = await q('Your own phone number, like +15557654321: ');
      if (!/^\+[1-9]\d{6,14}$/.test(from) || !/^\+[1-9]\d{6,14}$/.test(me)) throw new Error('Phone numbers must look like +15551234567.');
      let t = loadEnv();
      for (const [k, v] of [['SMS_ENABLED', 'true'], ['TWILIO_ACCOUNT_SID', sid], ['TWILIO_AUTH_TOKEN', token], ['TWILIO_PHONE_NUMBER', from], ['OWNER_PHONES', me]]) t = setEnvKey(t, k, v);
      const files = new Set((parseEnv(t).get('COMPOSE_FILE') || 'docker-compose.yml').split(/[,;]/).filter(Boolean));
      files.add('docker/compose.webhook.yml'); files.add('docker/compose.tunnel.yml');
      t = setEnvKey(t, 'COMPOSE_PATH_SEPARATOR', ','); t = setEnvKey(t, 'COMPOSE_FILE', [...files].join(','));
      saveEnv(t);
      console.log('\nSaved. Applying it now (this restarts the assistant for a few seconds)...');
      const d = dockerReady(); if (!d.ok) { console.log('Docker is not running; run npm run vm:up later and SMS will start with it.'); return; }
      const r = run('docker', [...composeArgs(currentGpu(d)), 'up', '-d', '--build', 'tunnel', 'agent']);
      if (r.status !== 0) throw new Error('docker compose failed; run npm run vm:logs');
      console.log('\nDone. Within about a minute the assistant connects the tunnel and points your Twilio number at it. Then text your Twilio number from your phone.\nTrial accounts can only text numbers you verified in Twilio, which is fine here since it only answers your own number.');
    } finally { rl.close(); }
  },
  /** Cap how much of the computer the Linux sandbox may use, so the PC stays usable (Windows: writes .wslconfig for Docker's WSL2 VM). */
  async lite(argv) {
    const os = await import('node:os');
    const totalGb = os.totalmem() / 2 ** 30, cores = os.cpus().length;
    const mem = Math.max(3, Math.min(6, Math.floor(totalGb * 0.4))), cpu = Math.max(2, Math.floor(cores / 2));
    const body = `[wsl2]\nmemory=${mem}GB\nprocessors=${cpu}\nswap=2GB\n\n[experimental]\nautoMemoryReclaim=gradual\nsparseVhd=true\n`;
    if (hooks.platform !== 'win32') { console.log(`On Linux the compose limits already apply (worker 2 GB, agent 384 MB, model server 6 GB, CPU weights low). Nothing else to do.`); return; }
    const file = path.join(process.env.USERPROFILE || os.homedir(), '.wslconfig');
    if (existsSync(file) && !argv.includes('--force')) { console.log(`You already have ${file}. I did not change it. Suggested lines for its [wsl2] section:\n\n${body}\nRe-run with --force to replace it (a .bak copy is kept).`); return; }
    if (existsSync(file)) writeFileSync(`${file}.bak`, readFileSync(file));
    writeFileSync(file, body);
    console.log(`Wrote ${file}: Docker's Linux VM may use at most ${mem} GB RAM and ${cpu} of your ${cores} CPU threads, and hands unused memory back to Windows.\nTo apply it: close Docker Desktop, run "wsl --shutdown", then start Docker and npm run vm:up.`);
  },
  shell() { const d = dockerReady(); if (!d.ok) throw new Error(d.why); run('docker', [...composeArgs(currentGpu(d)), 'exec', 'worker', 'bash']); },
  reset(argv) {
    if (!argv.includes('--yes')) throw new Error('This deletes the sandbox disk, browser logins, agent memory and downloaded models. Re-run with --yes to confirm.');
    const d = dockerReady(); if (!d.ok) throw new Error(d.why); run('docker', [...composeArgs(currentGpu(d)), 'down', '-v']);
  }
};


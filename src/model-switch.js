// Switch between local Ollama models from chat, with no restart. Works with any model tag: nothing here is specific to one family.
import { readFileSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const TAG = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,160}(:[A-Za-z0-9._-]{1,60})?$/;

function loadPresets() {
  try { return JSON.parse(readFileSync(new URL('./presets.json', import.meta.url), 'utf8')).presets; } catch { return {}; }
}

// "/model x", "/models", "switch to gemma", "use the qwen3:8b model". Everything else is left to the assistant.
export function parseModelCommand(text, presets = {}) {
  const t = String(text ?? '').trim();
  if (!t || t.length > 200) return null;
  if (/^(?:\/model\s+speed|how\s+fast\s+(?:is\s+(?:this|the)\s+model|are\s+you))\??$/i.test(t)) return { action: 'speed' };
  let m = /^\/models?(?:@\w+)?(?:\s+(pull|download|add|use))?(?:\s+(\S+))?$/i.exec(t);
  if (m) return !m[2] ? { action: 'list' } : { action: /pull|download|add/i.test(m[1] ?? '') ? 'pull' : 'use', name: m[2].replace(/^https?:\/\//i, '').replace(/^huggingface\.co\//i, 'hf.co/') };
  if (/^(?:what|which)\s+(?:ai\s+|llm\s+)?models?(?:\s+(?:is (?:this|that|running|loaded|in use)|are (?:you\b.{0,20}|we using|there|available|installed|running)|am i (?:using|talking to)|do (?:you|i) have|you(?:'re| are)? (?:using|running)))?(?:\s+(?:now|right now|currently))?\s*\??$/i.test(t) || /^(?:list|show)(?:\s+me)?(?:\s+the)?\s+models\??$/i.test(t)) return { action: 'list' };
  m = /^(?:please\s+)?(switch|change|swap|use)\s+(?:(the\s+)?model\s+)?(?:to\s+)?(?:the\s+)?(\S+?)(\s+model)?[.!]?$/i.exec(t);
  if (!m) return null;
  const name = m[3];
  // Plain words only count when they clearly name a model, so "switch to dark mode" is not captured.
  const named = presets[name.toLowerCase()] || /^(?:[a-z][\w.-]*\/)*[a-z][\w.-]*:[\w.-]+$|^hf\.co\/|^[\w-]{3,}\/[\w.-]*\d[\w.-]*$/i.test(name) || /^(qwen|llama|gemma|mistral|phi|deepseek|granite|smollm)/i.test(name) || Boolean(m[4]) || /\bmodel\b/i.test(t);
  return named && TAG.test(name) ? { action: 'use', name } : null;
}

export function matchModel(name, installed, presets = {}) {
  const want = String(name).toLowerCase();
  const preset = presets[want]?.tag;
  if (preset) return { tag: preset, installed: installed.includes(preset) };
  const exact = installed.find(i => i.toLowerCase() === want || i.toLowerCase() === `${want}:latest`);
  if (exact) return { tag: exact, installed: true };
  const partial = installed.filter(i => i.toLowerCase().includes(want));
  if (partial.length === 1) return { tag: partial[0], installed: true };
  if (partial.length > 1) return { ambiguous: partial };
  return { tag: name, installed: false };
}

export function createModelSwitch({ config, fetchImpl = fetch, presets = loadPresets() }) {
  const envModel = config.modelName;
  const envMode = config.modelToolMode;
  const file = path.join(config.dataDir, 'active-model.json');
  const base = () => config.modelBaseUrl.replace(/\/(v1\/?)?$/, '');
  const api = async (route, body, ms = 10000) => {
    const res = await fetchImpl(`${base()}${route}`, { ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(ms) });
    if (!res.ok) throw new Error(`model server answered HTTP ${res.status}`);
    return res.json();
  };
  // Speed is measured on this machine, not quoted: the same model can be many times faster on another computer.
  const speedFile = path.join(config.dataDir, 'model-speeds.json');
  const speeds = async () => { try { return JSON.parse(await readFile(speedFile, 'utf8')); } catch { return {}; } };
  const describe = s => (s ? `${s.tps} tokens a second, a short reply takes about ${Math.max(1, Math.round(60 / s.tps))} s` : 'not timed yet');
  async function measure(tag) {
    const out = await api('/api/generate', { model: tag, prompt: 'Count from one to thirty in words.', stream: false, options: { num_predict: 60, num_ctx: 12288 } }, 5 * 60 * 1000);
    if (!out.eval_count || !out.eval_duration) throw new Error('the model server reported no timing');
    const result = { tps: Math.round(out.eval_count / (out.eval_duration / 1e9)), loadSeconds: Math.round((out.load_duration ?? 0) / 1e9) };
    const all = await speeds(); all[tag] = result;
    await mkdir(path.dirname(speedFile), { recursive: true });
    await writeFile(speedFile, JSON.stringify(all), { mode: 0o600 });
    return `${tag}: ${describe(result)}${result.loadSeconds >= 2 ? ` (first one after a break adds about ${result.loadSeconds} s to load it)` : ''}.`;
  }
  const installed = async () => ((await api('/api/tags')).models ?? []).map(m => m.name);

  // Some models cannot call tools natively; those get the JSON protocol instead, so every model can still act.
  async function toolModeFor(tag) {
    if (envMode === 'json') return 'json';
    try {
      const caps = (await api('/api/show', { model: tag })).capabilities;
      return Array.isArray(caps) && !caps.includes('tools') ? 'json' : 'native';
    } catch { return envMode; }
  }
  async function activate(tag) {
    config.modelToolMode = await toolModeFor(tag);
    config.modelName = tag;
  }
  // The chat choice survives restarts, until the owner changes MODEL_NAME in .env (which then wins).
  async function restore() {
    let saved = null;
    try { saved = JSON.parse(await readFile(file, 'utf8')); } catch { /* none yet */ }
    await activate(saved && saved.envModel === envModel && TAG.test(saved.model ?? '') ? saved.model : envModel);
  }
  // Loads and times a model before switching to it: a download can be complete and still not run here.
  async function switchTo(name) {
    const have = await installed();
    const picked = /^\d{1,2}$/.test(name) ? have[Number(name) - 1] : null;
    const found = matchModel(picked ?? name, have, presets);
    if (!found.installed || found.ambiguous) return use(name);
    let timing;
    try { timing = await measure(found.tag); }
    catch (e) { return `${found.tag} will not load on this computer (${String(e?.message ?? e).slice(0, 80)}). Still using ${config.modelName}.`; }
    return `${await use(found.tag)}${/adds about/.test(timing) ? ` It takes about ${timing.match(/adds about (\d+) s/)[1]} s to load after a break.` : ''}`;
  }
  async function use(name) {
    const have = await installed();
    const picked = /^\d{1,2}$/.test(name) ? have[Number(name) - 1] : null;
    if (/^\d{1,2}$/.test(name) && !picked) return `There is no model number ${name}. Send /model to see the list.`;
    const found = matchModel(picked ?? name, have, presets);
    if (found.ambiguous) return `Which one: ${found.ambiguous.join(', ')}?`;
    if (!found.installed) return `${found.tag} is not downloaded yet. Send /model pull ${found.tag} to get it.`;
    await activate(found.tag);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ model: found.tag, envModel }), { mode: 0o600 });
    const known = (await speeds())[found.tag];
    return `Now using ${found.tag}.${known ? ` ${describe(known)}.` : ''}`;
  }
  async function list() {
    const have = await installed();
    const extra = Object.entries(presets).filter(([key, p]) => key !== 'vision' && !have.includes(p.tag)).map(([key, p]) => `${key} - ${p.tag}`);
    const timed = await speeds();
    const lines = have.map((n, i) => `${i + 1}. ${n}${n === config.modelName ? ' (in use)' : ''}\n   ${describe(timed[n])}`);
    return [`Current: ${config.modelName}`, '', 'Downloaded:', ...(lines.length ? lines : ['none']), '', 'Switch with /model <number or name>. Add your own with /model add <Ollama name or hf.co link>. Time the current one with /model speed.',
      ...(extra.length ? ['', 'Can download with /model pull <name>:', ...extra, 'or any other Ollama tag.'] : [])].join('\n');
  }
  async function pull(name) {
    const tag = presets[String(name).toLowerCase()]?.tag ?? name;
    if (!TAG.test(tag)) throw new Error('That is not a valid model name');
    const out = await api('/api/pull', { model: tag, stream: false }, 45 * 60 * 1000);
    if (out?.error) throw new Error(String(out.error).slice(0, 120));
    return tag;
  }
  const timed = async tag => Boolean((await speeds())[tag]);
  return { presets, restore, use, switchTo, list, pull, measure, timed };
}

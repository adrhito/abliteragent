import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LOG_NAME = 'worker-ops.jsonl';

// Build a redactor that removes the known secrets plus common secret-looking shapes.
export function createRedactor(secrets = []) {
  const known = secrets.filter(s => typeof s === 'string' && s.length >= 8);
  return function redact(text) {
    let out = String(text ?? '');
    for (const secret of known) out = out.split(secret).join('[REDACTED]');
    out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+\/=-]{8,}/gi, '$1[REDACTED]');
    out = out.replace(/((?:token|secret|password|passwd|api[_-]?key|authorization|credential)s?["']?\s*[:=]\s*["']?)[^\s"',;&]{4,}/gi, '$1[REDACTED]');
    out = out.replace(/\b(?:sk|pk|ghp|gho|xox[a-z])[-_][A-Za-z0-9_-]{16,}/g, '[REDACTED]');
    return out;
  };
}

export function sha256(text) { return createHash('sha256').update(String(text), 'utf8').digest('hex'); }

// JSONL operation log. Never throws: logging must not break an operation.
export function createLog({ dir, redact }) {
  let ready = false;
  const file = dir ? path.join(dir, LOG_NAME) : null;
  async function record({ op, args, outcome, durationMs }) {
    if (!file) return false;
    try {
      if (!ready) { await fs.promises.mkdir(dir, { recursive: true }); ready = true; }
      let serialized;
      try { serialized = JSON.stringify(args ?? null) ?? 'null'; } catch { serialized = '[unserializable]'; }
      const entry = {
        time: new Date().toISOString(), op,
        argsSha256: sha256(serialized),
        args: redact(serialized).slice(0, 200),
        outcome, durationMs
      };
      await fs.promises.appendFile(file, JSON.stringify(entry) + '\n', 'utf8');
      return true;
    } catch { return false; }
  }
  return { record, file };
}

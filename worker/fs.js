import fs from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 1024 * 1024;
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i;

const fail = (status, message) => Object.assign(new Error(message), { status });
const inside = (root, target) => {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
};

export function createModule({ config }) {
  const rootInput = path.resolve(config.root);
  fs.mkdirSync(rootInput, { recursive: true });
  const realRoot = fs.realpathSync(rootInput);

  function lexical(input) {
    if (typeof input !== 'string' || !input.length) throw fail(400, 'path must be a non-empty string');
    if (input.includes('\0')) throw fail(400, 'Invalid path');
    // Absolute paths are allowed only when they land inside the root.
    const abs = path.resolve(rootInput, input);
    if (!inside(rootInput, abs) && !inside(realRoot, abs)) throw fail(403, 'Path escapes the worker root');
    const base = inside(rootInput, abs) ? rootInput : realRoot;
    const rel = path.relative(base, abs);
    for (const segment of rel.split(path.sep).filter(Boolean)) {
      if (segment.includes(':')) throw fail(400, 'Invalid path (stream or drive syntax)');
      if (/[<>"|?*]/.test(segment)) throw fail(400, 'Invalid path characters');
      if (/[. ]$/.test(segment)) throw fail(400, 'Invalid path (trailing dot or space)');
      if (RESERVED.test(segment)) throw fail(400, 'Invalid path (reserved name)');
    }
    return path.join(realRoot, rel);
  }

  // Resolve symlinks of the deepest existing ancestor and require it stays inside the root.
  async function confine(input) {
    const target = lexical(input);
    let probe = target;
    for (;;) {
      try {
        const real = await fs.promises.realpath(probe);
        if (!inside(realRoot, real)) throw fail(403, 'Path escapes the worker root');
        return target;
      } catch (error) {
        if (error.status) throw error;
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw fail(400, 'Path is not accessible');
        const parent = path.dirname(probe);
        if (parent === probe) throw fail(400, 'Path is not accessible');
        probe = parent;
      }
    }
  }

  const routes = {
    async list({ path: p } = {}) {
      const dir = await confine(p ?? '.');
      let names;
      try { names = await fs.promises.readdir(dir, { withFileTypes: true }); }
      catch (error) { throw fail(error.code === 'ENOENT' ? 404 : 400, error.code === 'ENOENT' ? 'Not found' : 'Not a directory'); }
      const entries = [];
      for (const entry of names.slice(0, 2000)) {
        let size = 0, type = entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other';
        if (entry.isFile()) { try { size = (await fs.promises.lstat(path.join(dir, entry.name))).size; } catch {} }
        entries.push({ name: entry.name, type, size });
      }
      return { entries };
    },
    async read({ path: p } = {}) {
      const file = await confine(p);
      let handle;
      try {
        handle = await fs.promises.open(file, 'r');
        const stat = await handle.stat();
        if (!stat.isFile()) throw fail(400, 'Not a file');
        const length = Math.min(stat.size, MAX_BYTES);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, 0);
        let text = buffer.subarray(0, bytesRead).toString('utf8');
        // A cut inside a multi-byte character leaves a replacement char at the end.
        if (stat.size > MAX_BYTES) text = text.replace(/\uFFFD$/, '');
        return { content: text, truncated: stat.size > MAX_BYTES };
      } catch (error) {
        if (error.status) throw error;
        throw fail(error.code === 'ENOENT' ? 404 : 400, error.code === 'ENOENT' ? 'Not found' : 'Cannot read file');
      } finally { await handle?.close(); }
    },
    // Binary-safe read for screenshots and other small binary files (<= 6 MiB), returned base64.
    async read_base64({ path: p } = {}) {
      const file = await confine(p);
      let handle;
      try {
        handle = await fs.promises.open(file, 'r');
        const stat = await handle.stat();
        if (!stat.isFile()) throw fail(400, 'Not a file');
        if (stat.size > 6 * 1024 * 1024) throw fail(413, 'File exceeds 6 MiB');
        const buffer = Buffer.alloc(stat.size);
        const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
        return { base64: buffer.subarray(0, bytesRead).toString('base64'), bytes: bytesRead };
      } catch (error) {
        if (error.status) throw error;
        throw fail(error.code === 'ENOENT' ? 404 : 400, error.code === 'ENOENT' ? 'Not found' : 'Cannot read file');
      } finally { await handle?.close(); }
    },
    async write({ path: p, content } = {}) {
      if (typeof content !== 'string') throw fail(400, 'content must be a string');
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > MAX_BYTES) throw fail(413, 'content exceeds 1 MiB');
      const file = await confine(p);
      if (file === realRoot) throw fail(400, 'Cannot write the root');
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await confine(p); // re-check after parents were created
        await fs.promises.writeFile(file, content, 'utf8');
      } catch (error) {
        if (error.status) throw error;
        throw fail(400, 'Cannot write file');
      }
      return { written: true, bytes };
    }
  };
  return { name: 'fs', routes };
}

import { randomBytes } from 'node:crypto';
// One-time sign-in codes for "npm run vm:dashboard". The code travels in the address bar instead of the
// admin token, so what is left in browser history or a process list is already spent or soon expires.
export function createLoginCodes({ ttlMs = 60000, max = 5, now = Date.now } = {}) {
  const codes = new Map(); // code -> expiry
  const prune = () => { for (const [code, expires] of codes) if (expires <= now()) codes.delete(code); };
  return {
    issue() {
      prune(); while (codes.size >= max) codes.delete(codes.keys().next().value);
      const code = randomBytes(32).toString('hex'); codes.set(code, now() + ttlMs); return code;
    },
    redeem(code) { prune(); return typeof code === 'string' && codes.delete(code); },
  };
}

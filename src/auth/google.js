import { mkdir, lstat, open, rename, unlink, chmod } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

// Google installed-app OAuth / PKCE and refresh contract:
// https://developers.google.com/identity/protocols/oauth2/native-app
export const GOOGLE_SCOPES = Object.freeze([
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/calendar.events',
]);
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const MAX_BYTES = 65536;
const validToken = value => typeof value === 'string' && value.length > 0 && value.length <= 16384 && !/[\s\x00-\x1f\x7f]/.test(value);
const scopesOf = value => typeof value === 'string' ? [...new Set(value.split(/\s+/).filter(scope => GOOGLE_SCOPES.includes(scope)))] : [];
const inside = (root, target) => { const relative = path.relative(root, target); return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative); };

function failure(message) { return new Error(message); }

const sameSet = (a, b) => a.length === b.length && a.every(item => b.includes(item));

// Decide which scopes an authorization-code token response granted.
// RFC 6749 section 5.1: `scope` is OPTIONAL in a successful response if it is identical to
// the scope the client requested, and REQUIRED otherwise. So an omitted `scope` means
// "granted == requested", and that inference is sound only for the request we actually made.
// Google's current docs add that granular consent can make the response differ from the
// request, and tell apps to compare the response against what they need. We therefore treat
// omission as the requested set ONLY when that requested set is identical to the set this
// module requires (GOOGLE_SCOPES); for any other request an omitted scope is unknown and
// yields no granted scopes, which fails closed (every connector reports a missing scope).
// A present `scope` is always authoritative, filtered to scopes this module knows.
export function resolveGrantedScope({ responseScope, requestedScopes }) {
  if (responseScope !== undefined) return scopesOf(responseScope).join(' ');
  const requested = [...new Set(requestedScopes || [])];
  return sameSet(requested, [...GOOGLE_SCOPES]) ? requested.join(' ') : '';
}

export async function createGoogleAuth({ config, fetchImpl = fetch, now = Date.now }) {
  let clientId = config.googleClientId || '';
  let clientSecret = config.googleClientSecret || '';
  const connectListeners = [];
  const redirectUri = config.googleRedirectUri || 'http://127.0.0.1:3210/oauth/google/callback';
  let redirect;
  try { redirect = new URL(redirectUri); } catch { throw failure('Invalid Google OAuth redirect configuration.'); }
  if (redirect.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(redirect.hostname) || redirect.username || redirect.password || redirect.search || redirect.hash || redirect.pathname !== '/oauth/google/callback') throw failure('Google OAuth redirect must use the local callback endpoint.');
  if (typeof clientId !== 'string' || clientId.length > 512 || /[\s\x00-\x1f]/.test(clientId) || typeof clientSecret !== 'string' || clientSecret.length > 512 || /[\s\x00-\x1f]/.test(clientSecret)) throw failure('Invalid Google OAuth client configuration.');
  const directory = path.resolve(config.dataDir || './data');
  const filename = path.resolve(config.googleTokenPath || path.join(directory, 'auth', 'google.json'));
  if (!inside(directory, filename)) throw failure('Google OAuth token storage must be inside the data directory.');
  let tokens = null, pending = null, lastError = null, generation = 0;
  let abortController = new AbortController(); // aborted by disconnect to cancel in-flight token requests
  let queue = Promise.resolve();
  function serialized(action) {
    const result = queue.catch(() => {}).then(action);
    queue = result.catch(() => {});
    return result;
  }

  async function checkDirectory() {
    // Refuse symlinks and permissive POSIX auth storage. Windows mode bits do not enforce ACLs.
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const dataStat = await lstat(directory);
    if (!dataStat.isDirectory() || dataStat.isSymbolicLink()) throw failure('Google OAuth storage directory is unsafe.');
    const parts = path.relative(directory, path.dirname(filename)).split(path.sep).filter(Boolean);
    let current = directory;
    for (const part of parts) {
      current = path.join(current, part);
      try { await mkdir(current, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || process.platform !== 'win32' && (stat.mode & 0o077)) throw failure('Google OAuth storage directory is unsafe.');
    }
  }

  const unsafeFile = stat => !stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES || process.platform !== 'win32' && (stat.mode & 0o077);

  async function checkStorage() {
    await checkDirectory();
    try {
      const stat = await lstat(filename);
      if (unsafeFile(stat)) throw failure('Google OAuth token storage is unsafe.');
      return true;
    } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }

  // Set a bad token file aside (never delete evidence) so startup can continue unconnected.
  async function quarantine() {
    let target = `${filename}.corrupt-${now()}`;
    if (await lstat(target).then(() => true, () => false)) target += `-${randomBytes(4).toString('hex')}`;
    try {
      await rename(filename, target);
      if (process.platform !== 'win32') await chmod(target, 0o600).catch(() => {});
    } catch { await unlink(filename).catch(() => {}); }
  }

  function validateStored(value) {
    if (!value || value.version !== 1 || !validToken(value.access_token) || !validToken(value.refresh_token) || value.token_type !== 'Bearer' || !Number.isSafeInteger(value.expires_at) || value.expires_at <= 0 || typeof value.scope !== 'string' || value.scope.length > 8192 || typeof value.client_id !== 'string') throw failure('Stored Google authorization is invalid; reconnect locally.');
    return { version: 1, access_token: value.access_token, refresh_token: value.refresh_token, token_type: 'Bearer', expires_at: value.expires_at, scope: scopesOf(value.scope).join(' '), client_id: value.client_id };
  }
  // An unsafe storage directory still aborts startup. A bad token FILE (corrupt, oversized,
  // unreadable, wrong type or permissive) must not: it is quarantined and we start unconnected.
  try { await checkDirectory(); } catch { throw failure('Google OAuth storage could not be loaded safely. Check private file permissions and reconnect locally.'); }
  async function loadStored() {
    try {
      const stat = await lstat(filename);
      if (unsafeFile(stat)) throw failure('unsafe');
      const handle = await open(filename, 'r');
      try {
        if ((await handle.stat()).size > MAX_BYTES) throw failure('too large');
        const stored = validateStored(JSON.parse(await handle.readFile('utf8')));
        // Changing OAuth projects never reuses a token issued to the old client.
        if (stored.client_id === clientId && clientId) tokens = stored;
      } finally { await handle.close(); }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        await quarantine();
        lastError = 'Stored Google authorization was unreadable or invalid and was set aside. Reconnect Google.';
      }
    }
  }
  await loadStored();

  async function persist(next, expectedGeneration) {
    if (generation !== expectedGeneration) throw failure('Google authorization was disconnected.');
    const temporary = `${filename}.${randomBytes(16).toString('hex')}.tmp`;
    let handle;
    try {
      await checkStorage();
      handle = await open(temporary, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(next), 'utf8');
      await handle.sync();
      await handle.close(); handle = null;
      if (generation !== expectedGeneration) throw failure('Google authorization was disconnected.');
      await rename(temporary, filename);
      tokens = next;
      lastError = null;
    } catch { throw failure('Google authorization could not be saved securely. Existing credentials were preserved.'); }
    finally { await handle?.close().catch(() => {}); await unlink(temporary).catch(() => {}); }
  }

  async function tokenRequest(fields) {
    try {
      const body = new URLSearchParams({ client_id: clientId, ...fields });
      if (clientSecret) body.set('client_secret', clientSecret);
      let response;
      try { response = await fetchImpl(TOKEN_ENDPOINT, { method: 'POST', redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(15000), abortController.signal]), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: body.toString() }); } catch (netError) { netError.transient = true; throw netError; }
      if (!response.ok || !response.body) throw failure('Token endpoint rejected the request.');
      const reader = response.body.getReader();
      const chunks = []; let bytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > MAX_BYTES) { await reader.cancel(); throw failure('Token response exceeded byte limit.'); }
          chunks.push(Buffer.from(value));
        }
      } finally { reader.releaseLock(); }
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!payload || !validToken(payload.access_token) || !Number.isSafeInteger(payload.expires_in) || payload.expires_in <= 0 || payload.expires_in > 31536000 || payload.token_type !== 'Bearer' || payload.scope !== undefined && (typeof payload.scope !== 'string' || payload.scope.length > 8192) || payload.refresh_token !== undefined && !validToken(payload.refresh_token)) throw failure('Token endpoint returned invalid credentials.');
      return payload;
    } catch (cause) { const err = failure('Google authorization request failed. Reconnect if access was revoked.'); if (cause?.transient) err.transient = true; throw err; }
  }

  function status() {
    const scopes = scopesOf(tokens?.scope);
    return {
      configured: Boolean(clientId), authorized: Boolean(tokens), connected: Boolean(tokens),
      refreshable: Boolean(tokens?.refresh_token), clientIdSet: Boolean(clientId), expiresAt: tokens?.expires_at ?? null,
      scopes, requiredScopes: [...GOOGLE_SCOPES], missingScopes: GOOGLE_SCOPES.filter(scope => !scopes.includes(scope)),
      pending: Boolean(pending && pending.expiresAt > now()), lastError: lastError ?? null, ...(lastError ? { error: lastError } : {}),
    };
  }

  function begin() {
    if (!clientId) throw failure('Configure GOOGLE_CLIENT_ID before connecting Google.');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    pending = { state, verifier, expiresAt: now() + 300000, scope: [...GOOGLE_SCOPES] };
    const url = new URL(AUTH_ENDPOINT);
    url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: pending.scope.join(' '), state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent' }).toString();
    return { url: url.toString() };
  }

  function handleCallback({ code, state, error } = {}) {
    if (!pending || typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state) || !timingSafeEqual(Buffer.from(state), Buffer.from(pending.state))) return Promise.reject(failure('Google OAuth state is invalid or already used.'));
    const attempt = pending;
    pending = null; // Consume before any await, preventing callback race/replay.
    if (attempt.expiresAt <= now()) return Promise.reject(failure('Google authorization expired. Start connecting again.'));
    if (error || typeof code !== 'string' || !code || code.length > 4096 || /[\s\x00-\x1f]/.test(code)) return Promise.reject(failure('Google authorization was denied or incomplete.'));
    const expectedGeneration = generation;
    return serialized(async () => {
      try {
        if (generation !== expectedGeneration) throw failure('Google authorization was disconnected.');
        const payload = await tokenRequest({ code, code_verifier: attempt.verifier, redirect_uri: redirectUri, grant_type: 'authorization_code' });
        // A missing new refresh token must not combine different Google accounts.
        // Preserve an existing grant instead; prompt=consent normally yields a new one.
        if (!validToken(payload.refresh_token)) throw failure('Offline Google authorization was not granted. Existing connection was preserved; reconnect and grant consent.');
        const next = { version: 1, access_token: payload.access_token, refresh_token: payload.refresh_token, expires_at: now() + payload.expires_in * 1000, scope: resolveGrantedScope({ responseScope: payload.scope, requestedScopes: attempt.scope }), token_type: 'Bearer', client_id: clientId };
        await persist(next, expectedGeneration);
        for (const cb of connectListeners) { try { cb(status()); } catch { /* listener errors never fail consent */ } }
        return status();
      } catch (cause) {
        if (generation !== expectedGeneration) throw failure('Google authorization was disconnected.');
        lastError = cause.message; throw cause;
      }
    });
  }

  function getAccessToken(requiredScopes = [], { force = false } = {}) {
    const required = typeof requiredScopes === 'string' ? [requiredScopes] : requiredScopes;
    if (!Array.isArray(required) || required.some(scope => !GOOGLE_SCOPES.includes(scope))) return Promise.reject(failure('Unsupported Google connector scope.'));
    const expectedGeneration = generation;
    return serialized(async () => {
      if (!clientId || !tokens) throw failure('Google is not connected. Complete local OAuth consent first.');
      if (generation !== expectedGeneration) throw failure('Google authorization was disconnected.');
      if (required.some(scope => !scopesOf(tokens.scope).includes(scope))) throw failure('Google permission is missing for this connector. Reconnect and grant the required scope.');
      if (!force && tokens.expires_at > now() + 60000) return tokens.access_token;
      try {
        const payload = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
        const next = { ...tokens, access_token: payload.access_token, refresh_token: payload.refresh_token ?? tokens.refresh_token, expires_at: now() + payload.expires_in * 1000, scope: scopesOf(payload.scope ?? tokens.scope).join(' ') };
        await persist(next, expectedGeneration);
        if (required.some(scope => !scopesOf(tokens.scope).includes(scope))) throw failure('Google permission is missing for this connector. Reconnect and grant the required scope.');
        return tokens.access_token;
      } catch (cause) {
        if (generation !== expectedGeneration) throw failure('Google authorization was disconnected.');
        lastError = cause.message; throw cause;
      }
    });
  }

  // Revoke at Google, then always remove local state. Messages are fixed strings: never
  // include the token, the response body or the underlying error text.
  async function revokeToken(token) {
    try {
      const response = await fetchImpl(REVOKE_ENDPOINT, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams({ token }).toString() });
      await response.body?.cancel().catch(() => {});
      return response.ok ? { revoked: true } : { revoked: false, revokeError: `Google revoke was rejected (HTTP ${Number.isInteger(response.status) ? response.status : 'unknown'}).` };
    } catch (error) {
      return { revoked: false, revokeError: error?.name === 'TimeoutError' ? 'Google revoke request timed out.' : 'Google revoke request failed.' };
    }
  }

  function disconnect({ revoke = false } = {}) {
    // Synchronously invalidate everything in flight: pending PKCE state, queued/running
    // refreshes (generation check) and their network requests (abort).
    generation += 1;
    pending = null;
    abortController.abort();
    abortController = new AbortController();
    return serialized(async () => {
      const held = tokens;
      let outcome = { revoked: false };
      if (revoke) {
        const token = held?.refresh_token || held?.access_token;
        outcome = token ? await revokeToken(token) : { revoked: false, revokeError: 'No stored Google credential to revoke.' };
      }
      tokens = null; lastError = null;
      try { await checkDirectory(); await unlink(filename); }
      catch (error) { if (error.code !== 'ENOENT') throw failure('Google local credentials could not be removed.'); }
      return { disconnected: true, ...outcome };
    });
  }
  // Set the OAuth client at runtime (the owner pastes it in chat). Reloads a token saved for this same client.
  async function configure({ clientId: id, clientSecret: secret = '' } = {}) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(id) || id.length > 256) throw failure('That does not look like a Google OAuth client ID (it ends in .apps.googleusercontent.com).');
    if (typeof secret !== 'string' || secret.length > 512 || /[\s\x00-\x1f]/.test(secret)) throw failure('Invalid Google OAuth client secret.');
    return serialized(async () => { clientId = id; clientSecret = secret; pending = null; tokens = null; await loadStored(); return status(); });
  }
  const onConnected = cb => { if (typeof cb === 'function') connectListeners.push(cb); };
  const isConnected = () => Boolean(clientId && tokens);
  return { begin, handleCallback, getAccessToken, status, disconnect, configure, onConnected, isConnected };
}

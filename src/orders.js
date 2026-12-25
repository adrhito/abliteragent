import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';

export const LIMITS = Object.freeze({ maxHistory: 500, maxText: 300, maxKey: 120, maxCents: 100_000_000 });
const STATUSES = new Set(['authorized', 'completed', 'failed', 'released']);
const COUNTED = new Set(['authorized', 'completed']);
const record = v => v && typeof v === 'object' && !Array.isArray(v);

/** Dollars (number) -> integer cents. Rejects non-finite, <=0, more than two decimals, or absurd sizes. */
export function toCents(amountUsd) {
  if (typeof amountUsd !== 'number' || !Number.isFinite(amountUsd)) throw new Error('amountUsd must be a finite number');
  if (amountUsd <= 0) throw new Error('amountUsd must be greater than zero');
  const cents = Math.round(amountUsd * 100);
  if (Math.abs(amountUsd * 100 - cents) > 1e-6) throw new Error('amountUsd may have at most two decimal places');
  if (cents < 1) throw new Error('amountUsd must be at least 0.01');
  if (cents > LIMITS.maxCents) throw new Error('amountUsd is too large');
  return cents;
}
const usd = cents => cents / 100;
function limitCents(value, name) {
  if (value === undefined || value === null || value === '') return 0;
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return Math.round(n * 100);
}
function normalizeMerchant(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9 '&-]*$/.test(raw)) return raw.replace(/\s+/g, ' '); // a plain merchant name, not a web address
  if (/[\\\s@]/.test(raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0])) return ''; // backslash, whitespace or userinfo in the host part: reject
  let host;
  try { host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`).hostname; } catch { return ''; }
  host = host.replace(/^www\./, '');
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host) ? host : '';
}
function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function validateState(state) {
  if (!record(state) || state.version !== 1 || !Array.isArray(state.orders)) throw new Error('Invalid orders file');
  const seen = new Set();
  for (const o of state.orders) {
    if (!record(o) || typeof o.id !== 'string' || seen.has(o.id) || !STATUSES.has(o.status) || typeof o.merchant !== 'string' || !Number.isSafeInteger(o.cents) || o.cents < 1 || !Number.isFinite(o.authorizedAt) || !Number.isFinite(o.updatedAt)) throw new Error('Invalid order record');
    seen.add(o.id);
  }
  return state;
}

async function atomicWrite(filename, content) {
  const temp = `${filename}.${randomBytes(8).toString('hex')}.tmp`;
  let handle;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close(); handle = undefined;
    await rename(temp, filename);
  } finally {
    await handle?.close().catch(() => {});
    await unlink(temp).catch(() => {});
  }
}

export async function createOrders({ dataDir, now = Date.now, config = {} } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir is required.');
  const perOrder = limitCents(config.ordersPerOrderLimitUsd, 'ordersPerOrderLimitUsd');
  const daily = limitCents(config.ordersDailyLimitUsd, 'ordersDailyLimitUsd');
  const rawAllowed = config.ordersAllowedMerchants;
  const allowed = (Array.isArray(rawAllowed) ? rawAllowed : typeof rawAllowed === 'string' ? rawAllowed.split(',') : []).map(normalizeMerchant).filter(Boolean);
  const directory = resolve(dataDir);
  const file = join(directory, 'orders.json');
  await mkdir(directory, { recursive: true });
  let state = { version: 1, orders: [] };
  let loadError = null;
  try {
    state = validateState(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      const quarantine = `${file}.corrupt-${now()}`;
      try { await rename(file, quarantine); } catch { /* best effort */ }
      loadError = `Orders file was unreadable (${error.message}); quarantined as ${quarantine} and started empty`;
    }
  }
  let chain = Promise.resolve();
  const save = () => (chain = chain.catch(() => {}).then(() => atomicWrite(file, JSON.stringify(state))));
  const find = id => state.orders.find(o => o.id === id);
  const enabled = () => perOrder > 0 && daily > 0;
  const carried = () => (state.carry?.day === dayKey(now()) && Number.isSafeInteger(state.carry.cents) ? state.carry.cents : 0);
  const spentTodayCents = () => { const k = dayKey(now()); return carried() + state.orders.filter(o => COUNTED.has(o.status) && (dayKey(o.authorizedAt) === k || o.authorizedAt > now())).reduce((s, o) => s + o.cents, 0); };
  const merchantAllowed = name => allowed.length === 0 || allowed.some(a => name === a || name.endsWith(`.${a}`));
  const view = o => ({ id: o.id, merchant: o.merchant, amountUsd: usd(o.cents), authorizedAt: new Date(o.authorizedAt).toISOString() });
  const full = o => ({ ...view(o), status: o.status, description: o.description, note: o.note ?? null, updatedAt: new Date(o.updatedAt).toISOString() });
  const clean = (v, name, max) => {
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') throw new Error(`${name} must be a string`);
    const s = v.trim();
    if (s.length > max) throw new Error(`${name} exceeds ${max} characters`);
    return s;
  };

  async function persist(rollback) {
    try { await save(); } catch (error) { rollback(); throw error; }
  }

  const api = {
    get loadError() { return loadError; },
    file,
    status() { return { enabled: enabled(), perOrderLimitUsd: usd(perOrder), dailyLimitUsd: usd(daily), spentTodayUsd: usd(spentTodayCents()) }; },
    async authorize({ merchant, amountUsd, description, currency, key } = {}) {
      if (currency !== undefined && String(currency).toUpperCase() !== 'USD') throw new Error('Only USD orders are supported');
      if (!enabled()) throw new Error('Purchases are disabled: the operator has not set both ordersPerOrderLimitUsd and ordersDailyLimitUsd');
      if (loadError) throw new Error('Purchases are blocked: the orders file was unreadable, so today\'s spend is unknown. Inspect the quarantined file, then restart.');
      const name = normalizeMerchant(clean(merchant, 'merchant', 200));
      if (!name) throw new Error('merchant is required and must be a plain domain or name');
      const cents = toCents(amountUsd);
      const text = clean(description, 'description', LIMITS.maxText);
      const k = clean(key, 'key', LIMITS.maxKey);
      if (k) {
        const prior = state.orders.find(o => o.key === k && COUNTED.has(o.status));
        if (prior) {
          if (prior.cents !== cents || prior.merchant !== name) throw new Error('Idempotency key was already used for a different order');
          return view(prior);
        }
      }
      if (!merchantAllowed(name)) throw new Error(`Merchant is not on the operator's allowed list: ${name}`);
      if (cents > perOrder) throw new Error(`Amount exceeds the per-order limit of $${usd(perOrder).toFixed(2)}`);
      const spent = spentTodayCents();
      if (spent + cents > daily) throw new Error(`Would exceed today's limit: $${usd(spent).toFixed(2)} already reserved of $${usd(daily).toFixed(2)}`);
      const t = now();
      const order = { id: `ord_${randomBytes(8).toString('hex')}`, key: k || undefined, merchant: name, cents, description: text, status: 'authorized', authorizedAt: t, updatedAt: t, note: null };
      // Trimming old history never drops today's spend; a failed write removes only this order.
      const next = [...state.orders, order], extra = next.length - LIMITS.maxHistory, today = dayKey(t);
      // A trimmed order from today keeps counting toward today's limit.
      const before = state.carry, gone = extra > 0 ? next.slice(0, extra).filter(o => COUNTED.has(o.status) && dayKey(o.authorizedAt) === today) : [];
      if (gone.length) state.carry = { day: today, cents: carried() + gone.reduce((sum, o) => sum + o.cents, 0) };
      state.orders = extra > 0 ? next.slice(extra) : next;
      await persist(() => { state.orders = state.orders.filter(o => o !== order); state.carry = before; });
      return view(order);
    },
    /** Finalize or release by outcome. completed keeps the spend counted; failed releases it. */
    async report({ id, outcome, note } = {}) {
      if (outcome !== 'completed' && outcome !== 'failed') throw new Error("outcome must be 'completed' or 'failed'");
      const o = find(id);
      if (!o) throw new Error('Order not found');
      const text = clean(note, 'note', LIMITS.maxText);
      if (outcome === 'completed') {
        if (o.status === 'completed') return full(o);
        if (o.status !== 'authorized') throw new Error(`Cannot complete a ${o.status} order`);
      } else {
        if (o.status === 'failed' || o.status === 'released') return full(o);
        if (o.status !== 'authorized') throw new Error(`Cannot fail a ${o.status} order`);
      }
      const prev = { status: o.status, note: o.note, updatedAt: o.updatedAt };
      Object.assign(o, { status: outcome === 'completed' ? 'completed' : 'failed', note: text || null, updatedAt: now() });
      await persist(() => Object.assign(o, prev));
      return full(o);
    },
    /** Release a reservation for an order that never went through. */
    async release(id, note) {
      const o = find(id);
      if (!o) throw new Error('Order not found');
      if (o.status === 'released') return full(o);
      if (o.status !== 'authorized') throw new Error(`Cannot release a ${o.status} order`);
      const prev = { status: o.status, note: o.note, updatedAt: o.updatedAt };
      Object.assign(o, { status: 'released', note: clean(note, 'note', LIMITS.maxText) || null, updatedAt: now() });
      await persist(() => Object.assign(o, prev));
      return full(o);
    },
    list({ days = 1 } = {}) {
      if (typeof days !== 'number' || !Number.isFinite(days) || days < 0) throw new Error('Invalid days');
      const since = now() - days * 86_400_000;
      return state.orders.filter(o => o.authorizedAt >= since).sort((a, b) => b.authorizedAt - a.authorizedAt).map(full);
    },
    totals() {
      const t = { authorizedUsd: 0, completedUsd: 0, spentTodayUsd: usd(spentTodayCents()), count: state.orders.length };
      let a = 0; let c = 0;
      for (const o of state.orders) { if (o.status === 'authorized') a += o.cents; else if (o.status === 'completed') c += o.cents; }
      t.authorizedUsd = usd(a); t.completedUsd = usd(c);
      return t;
    },
    async flush() { await chain; },
  };

  const str = description => ({ type: 'string', description });
  const define = (name, description, properties, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });
  const definitions = [
    define('order_authorize', 'Ask the operator-set spending guard for approval. You MUST call this BEFORE submitting any checkout, payment, order or booking, and you MUST NOT submit it if this call throws or returns an error. Give the exact total you are about to pay in USD. Reuse the same key when retrying the same purchase so it is not reserved twice.', {
      merchant: str('Merchant domain or name, for example example.com'),
      amountUsd: { type: 'number', description: 'Exact total in US dollars, at most two decimals' },
      description: str('What is being bought, at most 300 characters'),
      key: str('Optional idempotency key for this purchase'),
    }, ['merchant', 'amountUsd', 'description']),
    define('order_report', 'Report the result of an authorized order. Use completed once the purchase went through, or failed if it did not, which releases the reserved amount.', {
      id: str('Approval id returned by order_authorize'),
      outcome: { type: 'string', enum: ['completed', 'failed'], description: 'Whether the purchase went through' },
      note: str('Optional short note, such as a confirmation number'),
    }, ['id', 'outcome']),
  ];
  function validateArgs(name, args) {
    if (!record(args) || ![Object.prototype, null].includes(Object.getPrototypeOf(args))) throw new Error('Tool arguments must be a plain object');
    const schema = definitions.find(d => d.function.name === name)?.function.parameters;
    if (!schema) throw new Error('Unknown tool');
    for (const [key, value] of Object.entries(args)) {
      const spec = schema.properties[key];
      if (!spec) throw new Error(`Unknown tool argument: ${key}`);
      if (typeof value !== spec.type || (spec.type === 'number' && !Number.isFinite(value))) throw new Error(`Invalid ${key}: expected ${spec.type}`);
      if (spec.enum && !spec.enum.includes(value)) throw new Error(`Invalid ${key}`);
    }
    for (const key of schema.required) if (!Object.hasOwn(args, key)) throw new Error(`Missing required tool argument: ${key}`);
  }
  const handlers = {
    order_authorize: a => api.authorize(a).then(approval => ({ approval })),
    order_report: a => api.report(a).then(order => ({ order })),
  };
  api.tools = () => ({
    definitions,
    handlers,
    execute: async (name, args = {}) => { validateArgs(name, args); return handlers[name](args); },
  });
  return api;
}

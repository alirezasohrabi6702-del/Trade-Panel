import { db, fetch } from 'sdk';
import { eq, and } from 'sdk/db';
import { userState } from '../schema.js';

// Market indices (TradingView CRYPTOCAP style) usable like a coin in alerts:
//   BTC.D, ETH.D, USDT.D, USDC.D, OTHERS.D  -> dominance in percent
//   TOTAL, TOTAL2, TOTAL3                   -> market cap in billions of USD (3500 = 3.5T)
// Same method as TradingView: the top-125 coins by market cap (CoinGecko; CoinLore as backup). Mirrors worker.js.
export const INDEX_UNITS = { 'BTC.D': '%', 'ETH.D': '%', 'USDT.D': '%', 'USDC.D': '%', 'OTHERS.D': '%', TOTAL: 'B', TOTAL2: 'B', TOTAL3: 'B' };
const INDEX_ALIASES = { BTCD: 'BTC.D', ETHD: 'ETH.D', USDTD: 'USDT.D', USDCD: 'USDC.D', OTHERSD: 'OTHERS.D' };

export function idxName(raw) {
  let c = String(raw || '').toUpperCase().replace(/[\s\/_-]/g, '').replace(/^CRYPTOCAP:/, '');
  c = INDEX_ALIASES[c] || c;
  return Object.prototype.hasOwnProperty.call(INDEX_UNITS, c) ? c : '';
}
// "59.43%" / "$2,621.04B"
export function idxText(coin, text) {
  const u = INDEX_UNITS[coin];
  return u === '%' ? text + '%' : u === 'B' ? '$' + text + 'B' : text;
}

const INDEX_URL = 'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=125&page=1&sparkline=false';
// Each source gives its own top-125 list; the snapshot is never mixed. The last working source is asked first; CoinLore is the backup.
const SOURCES = [
  { urls: [INDEX_URL], rows: (js) => js[0] },
  {
    urls: ['https://api.coinlore.net/api/tickers/?start=0&limit=100', 'https://api.coinlore.net/api/tickers/?start=100&limit=25'],
    rows: (js) => js.flatMap((j) => (j && Array.isArray(j.data) ? j.data : [])).map((r) => ({ id: String((r && r.nameid) || ''), market_cap: Number(r && r.market_cap_usd) })),
  },
];
async function getJSON(url) {
  try { const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } }); return r.ok ? await r.json() : null; } catch { return null; }
}
const TTL_MS = 45000, STALE_MS = 15 * 60000, RETRY_MS = 15000;

export function computeIndexSnapshot(rows) {
  if (!Array.isArray(rows)) return null;
  const caps = rows.map((r) => ({ id: String((r && r.id) || ''), c: Number(r && r.market_cap) }))
    .filter((x) => x.id && Number.isFinite(x.c) && x.c > 0).sort((a, b) => b.c - a.c).slice(0, 125);
  const cap = (id) => { const x = caps.find((y) => y.id === id); return x ? x.c : 0; };
  const total = caps.reduce((s, x) => s + x.c, 0), btc = cap('bitcoin'), eth = cap('ethereum');
  if (caps.length < 100 || !btc || !eth || !(total > btc + eth)) return null;
  const top10 = caps.slice(0, 10).reduce((s, x) => s + x.c, 0), r2 = (v) => Math.round(v * 100) / 100;
  return {
    'BTC.D': r2((btc / total) * 100), 'ETH.D': r2((eth / total) * 100), 'USDT.D': r2((cap('tether') / total) * 100),
    'USDC.D': r2((cap('usd-coin') / total) * 100), 'OTHERS.D': r2(((total - top10) / total) * 100),
    TOTAL: r2(total / 1e9), TOTAL2: r2((total - btc) / 1e9), TOTAL3: r2((total - btc - eth) / 1e9),
  };
}

// The snapshot is shared through the database (user_id 0 = "system"): the panel polls prices every few seconds and every request
// is a separate function run, so an in-memory cache would not hold. CoinGecko's free tier is rate-limited.
const CACHE_USER = 0, CACHE_KEY = 'index_snapshot';
async function readCache() {
  try {
    const row = await db.select().from(userState).where(and(eq(userState.userId, CACHE_USER), eq(userState.key, CACHE_KEY))).get();
    return row ? JSON.parse(row.value) : null;
  } catch { return null; }
}
async function writeCache(value) {
  try {
    await db.insert(userState).values({ userId: CACHE_USER, key: CACHE_KEY, value: JSON.stringify(value) })
      .onConflictDoUpdate({ target: [userState.userId, userState.key], set: { value: JSON.stringify(value) } }).run();
  } catch { /* the cache is an optimisation only */ }
}

// Concurrent lookups inside one function run (the panel asks for several indices at once) share a single load.
let inflight = null;
async function loadSnapshot() {
  const now = Date.now();
  const cache = await readCache();
  if (cache && cache.v && now - cache.t < TTL_MS) return cache.v;
  let snap = null, used = cache && Number.isInteger(cache.s) ? cache.s : 0;
  if (!(cache && cache.f && now - cache.f < RETRY_MS)) {
    for (const i of [used, ...SOURCES.map((_, k) => k).filter((k) => k !== used)]) {
      const src = SOURCES[i];
      const js = await Promise.all(src.urls.map(getJSON));
      if (js.some((x) => x == null)) continue;
      snap = computeIndexSnapshot(src.rows(js));
      if (snap) { used = i; break; }
    }
  }
  if (snap) { await writeCache({ t: now, v: snap, s: used }); return snap; }
  await writeCache({ t: cache ? cache.t : 0, v: cache ? cache.v : null, f: now, s: used });
  return cache && cache.v && now - cache.t < STALE_MS ? cache.v : null;
}

export async function getIndexValue(name) {
  if (!inflight) inflight = loadSnapshot().finally(() => { inflight = null; });
  const snap = await inflight;
  const v = snap ? snap[name] : null;
  return Number.isFinite(v) && v > 0 ? v : null;
}

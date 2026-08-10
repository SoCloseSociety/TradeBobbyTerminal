// ── Liquidation Zones Model ──
// Estimates the price levels where leveraged positions would get liquidated -- the same
// model Coinglass/Hyblock sell (per-trader liquidation prices are NOT public anywhere).
// Method: for each 5m candle, new open interest = new positions opened near that price;
// split long/short by taker ratio; distribute across leverage cohorts (10/25/50/100x);
// each cohort liquidates at price ± (1/L - mmr); accumulate USD into price buckets; ZERO a
// bucket once price trades through it (those positions are gone); age-decay the rest. Bands
// = contiguous buckets above the 85th percentile = the "liquidation zones" drawn on the chart.
// Binance-only (Bybit/OKX are network-blocked from this machine). 60s daemon.
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { mkLogger, writeJsonAtomic, readJsonSafe } from './_log-helper.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT = join(__dirname, 'liq_model.json');
const LOG = join(__dirname, 'liq-model.log');
const log = mkLogger(LOG);

const FAPI = 'https://fapi.binance.com';
const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT'];
// Leverage cohorts and their assumed share of open interest (retail-heavy perps skew high).
const COHORTS = [{ L: 10, w: 0.30 }, { L: 25, w: 0.30 }, { L: 50, w: 0.25 }, { L: 100, w: 0.15 }];
const MMR = s => (s === 'BTCUSDT' || s === 'ETHUSDT') ? 0.004 : 0.01; // maintenance-margin rate

async function j(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(9000) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

async function modelSymbol(sym) {
  // 5m x 500 = ~42h of context. One call each; sequential across symbols keeps fapi happy.
  const [oiHist, kl, taker] = await Promise.all([
    j(`${FAPI}/futures/data/openInterestHist?symbol=${sym}&period=5m&limit=500`),
    j(`${FAPI}/fapi/v1/klines?symbol=${sym}&interval=5m&limit=500`),
    j(`${FAPI}/futures/data/takerlongshortRatio?symbol=${sym}&period=5m&limit=500`)
  ]);
  if (!Array.isArray(oiHist) || !Array.isArray(kl) || oiHist.length < 2) return null;

  const mid = +kl[kl.length - 1][4]; // last close = current price
  const tickApprox = Math.max(mid * 0.0005, mid * 1e-6); // bucket size ~5bp
  const bucketOf = p => Math.round(p / tickApprox);
  // taker buySell ratio per timestamp -> long fraction
  const takerByTs = {};
  if (Array.isArray(taker)) for (const t of taker) { const r = +t.buySellRatio; takerByTs[t.timestamp] = r > 0 ? r / (1 + r) : 0.5; }
  // Index klines by open-time (M3: OI history and klines aren't guaranteed to share index 0).
  const klByTs = new Map(), klIdxByTs = new Map();
  kl.forEach((k, idx) => { klByTs.set(+k[0], k); klIdxByTs.set(+k[0], idx); });
  // Suffix min-low / max-high so we know, for a level created at candle i, whether price has
  // since traded THROUGH it (M2: proper consumption -- a swept level is gone).
  const n = kl.length;
  const sufLow = new Array(n + 1).fill(Infinity), sufHigh = new Array(n + 1).fill(-Infinity);
  for (let i = n - 1; i >= 0; i--) { sufLow[i] = Math.min(sufLow[i + 1], +kl[i][3]); sufHigh[i] = Math.max(sufHigh[i + 1], +kl[i][2]); }

  // buckets: key -> { usd, side, price, tCreated, idx }
  const buckets = new Map();
  const now = Date.now();
  const HALFLIFE = 3 * 24 * 3600 * 1000; // 3 days

  for (let i = 1; i < oiHist.length; i++) {
    const oiPrev = +oiHist[i - 1].sumOpenInterestValue;
    const oiNow = +oiHist[i].sumOpenInterestValue;
    const dOI = oiNow - oiPrev;
    if (dOI <= 0) continue; // only NEW positions create future liquidations
    const ts = oiHist[i].timestamp;
    const kln = klByTs.get(ts) || kl[kl.length - 1];        // M3: match by timestamp, not index
    const idx = klIdxByTs.has(ts) ? klIdxByTs.get(ts) : n - 1;
    const entry = kln ? (+kln[2] + +kln[3] + +kln[4]) / 3 : mid; // hlc3 of that candle
    const fLong = takerByTs[ts] != null ? takerByTs[ts] : 0.5;
    const mmr = MMR(sym);

    for (const side of ['long', 'short']) {
      const frac = side === 'long' ? fLong : (1 - fLong);
      const notional = dOI * frac;
      if (notional <= 0) continue;
      for (const { L, w } of COHORTS) {
        const usd = notional * w;
        const pLiq = side === 'long' ? entry * (1 - 1 / L + mmr) : entry * (1 + 1 / L - mmr);
        if (!isFinite(pLiq) || pLiq <= 0) continue;
        const key = side + ':' + bucketOf(pLiq);
        const cur = buckets.get(key) || { usd: 0, side, price: pLiq, tCreated: ts, idx };
        cur.usd += usd; cur.price = pLiq;
        buckets.set(key, cur);
      }
    }
  }

  const rows = [];
  for (const b of buckets.values()) {
    // decay by age
    const age = now - b.tCreated;
    const decayed = b.usd * Math.pow(0.5, age / HALFLIFE);
    if (decayed < 1) continue;
    // long liqs sit BELOW price, short liqs ABOVE.
    if (b.side === 'long' && b.price > mid) continue;
    if (b.side === 'short' && b.price < mid) continue;
    // M2 consumption: drop levels price already traded THROUGH after they formed.
    const after = (b.idx != null ? b.idx : 0) + 1;
    if (b.side === 'long' && sufLow[after] <= b.price) continue;   // price dipped to/below this long-liq -> already liquidated
    if (b.side === 'short' && sufHigh[after] >= b.price) continue; // price spiked to/above this short-liq -> already liquidated
    rows.push({ price: b.price, usd: decayed, side: b.side });
  }
  rows.sort((a, b) => a.price - b.price);

  // Merge adjacent same-side buckets into bands, then keep the strongest (>=85th pct).
  const usds = rows.map(r => r.usd).sort((a, b) => a - b);
  const thresh = usds.length ? usds[Math.floor(usds.length * 0.85)] : 0;
  const bands = [];
  let cur = null;
  for (const r of rows) {
    const strong = r.usd >= thresh;
    if (strong && cur && cur.side === r.side && (r.price - cur.hi) <= tickApprox * 3) {
      cur.hi = r.price; cur.usd += r.usd;
    } else {
      if (cur) bands.push(cur);
      cur = strong ? { lo: r.price, hi: r.price, usd: r.usd, side: r.side } : null;
    }
  }
  if (cur) bands.push(cur);
  bands.sort((a, b) => b.usd - a.usd);
  const maxUsd = bands.length ? bands[0].usd : 1;
  bands.forEach(b => { b.lo = +b.lo.toFixed(2); b.hi = +b.hi.toFixed(2); b.usd = Math.round(b.usd); b.rank = +(b.usd / maxUsd).toFixed(3); });

  // nearest magnet each side (for a quick text read)
  const above = bands.filter(b => b.lo > mid).sort((a, b) => a.lo - b.lo)[0] || null;
  const below = bands.filter(b => b.hi < mid).sort((a, b) => b.hi - a.hi)[0] || null;

  return { symbol: sym, mid, bands: bands.slice(0, 24), nearest_above: above, nearest_below: below };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function run() {
  log('🔄 Modeling liquidation zones...');
  const symbols = {};
  for (const s of SYMBOLS) { const m = await modelSymbol(s); if (m) symbols[s] = m; await sleep(150); }
  const prev = readJsonSafe(OUT) || {};
  const out = { timestamp: new Date().toISOString(), symbols: Object.keys(symbols).length ? symbols : (prev.symbols || {}) };
  writeJsonAtomic(OUT, out);
  const btc = out.symbols.BTCUSDT;
  if (btc) log(`✅ ${Object.keys(out.symbols).length} syms · BTC ${btc.bands.length} zones · nearest above ${btc.nearest_above ? btc.nearest_above.lo : '—'} · below ${btc.nearest_below ? btc.nearest_below.hi : '—'}`);
  else log(`⚠ no data`);
  return out;
}

if (process.argv.includes('--daemon')) {
  // Recursive schedule (not setInterval): await each cycle so a slow run can't overlap.
  (async function loop() { try { await run(); } catch (e) { log('❌ ' + e.message); } setTimeout(loop, 60 * 1000); })();
} else {
  run().catch(e => { log('❌ ' + e.message); process.exit(1); });
}

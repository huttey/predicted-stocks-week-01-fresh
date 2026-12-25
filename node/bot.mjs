// island-steady-momentum — live US equities bot for predicted-stocks-week-01.
// Node 22+, stdlib only. Runs on the entrant's machine against https://api.predicted.gg.
// Scored by annualized MPPM (gamma=10) over five NYSE sessions: variance is taxed
// hard, so this bot sizes small, diversifies, locks in good days, and cuts fast.
//
// Design:
//  - steady momentum: continuous EMA-spread + slope score, long-only, hysteresis
//  - NYSE day anchor: equity anchored on first tick of each America/New_York date
//  - profit-lock ladder: exposure steps down as day return climbs
//  - trailing give-back guard: cut when a peak day gain is handed back
//  - persistent exposure scale: saved to disk, cuts fast, recovers slowly
//  - two-way trim: rebalance toward target both ways, sells before buys
//  - stop + re-entry guard: per-symbol stop, cooldown, stronger re-entry bar
// Every race order: client_order_id "mf1.<commit8>.<n>", asset_class "stock".
//
// Env (never commit keys): CT_API_KEY, RACE_COMMIT8 (required);
// PREDICTED_API_URL/CT_API_URL, TRADE_SYMBOLS, PRICE_FEED_URL ({symbol} ok),
// REFERENCE_PRICES, REFERENCE_PRICE, POLL_INTERVAL_SEC, MAX_POSITION_FRAC,
// MAX_GROSS_FRAC, BOT_STATE_PATH, ONCE=1.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function ema(xs, period) {
  if (!xs.length) return 0;
  const k = 2 / (period + 1);
  let e = xs[0];
  for (let i = 1; i < xs.length; i++) e = xs[i] * k + e * (1 - k);
  return e;
}

/** Continuous long-only momentum score in [0,1]; 0 until enough history. */
export function momentumScore(closes) {
  if (!Array.isArray(closes) || closes.length < 14) return 0;
  const fast = ema(closes, 5);
  const slow = ema(closes, 13);
  if (!(slow > 0)) return 0;
  const spread = (fast - slow) / slow;
  const ref = closes[closes.length - 6];
  const slope = ref > 0 ? (closes[closes.length - 1] - ref) / ref : 0;
  const raw = spread * 1.6 + slope * 0.7;
  // Volatility scaling: a noisy trend earns less size than a smooth one
  // (gamma=10 taxes variance directly). Smooth tape keeps full score.
  const vol = realizedVol(closes.slice(-16));
  const volScale = vol > 0 ? clamp(0.004 / vol, 0.35, 1) : 1;
  return clamp(Math.tanh(raw / 0.004), 0, 1) * volScale;
}

/** Per-tick realized volatility (stdev of log returns). */
export function realizedVol(closes) {
  if (!Array.isArray(closes) || closes.length < 4) return 0;
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 3) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
}

/** Scale target notionals down proportionally when gross would breach the cap. */
export function grossCapScale(targetNotionals, equity, maxGrossFrac) {
  const gross = targetNotionals.reduce((a, b) => a + Math.max(0, b), 0);
  const cap = equity * maxGrossFrac;
  return gross > cap && gross > 0 ? cap / gross : 1;
}

/** Late-session trim: cut overnight gap risk into the close. */
export function closeTrimScale(minutes) {
  if (minutes >= 945) return 0.25;
  if (minutes >= 930) return 0.4;
  return 1;
}

/** Profit-lock ladder: bank a good day instead of re-risking it. */
export function profitLockScale(dayReturn) {
  if (dayReturn >= 0.02) return 0.15;
  if (dayReturn >= 0.012) return 0.3;
  if (dayReturn >= 0.008) return 0.5;
  if (dayReturn >= 0.004) return 0.75;
  return 1;
}

/** Trailing give-back guard on peak day return. */
export function giveBackScale(dayReturn, peakDayReturn) {
  if (peakDayReturn < 0.003) return 1;
  const givenBack = (peakDayReturn - dayReturn) / peakDayReturn;
  if (givenBack >= 0.6) return 0.25;
  if (givenBack >= 0.35) return 0.55;
  return 1;
}

/** Combined day-risk scale; hard floor near -0.8% vs the day anchor. */
export function dayRiskScale({ dayReturn, peakDayReturn, exposureScale }) {
  let s = clamp(exposureScale, 0.15, 1) * profitLockScale(dayReturn)
    * giveBackScale(dayReturn, peakDayReturn);
  if (dayReturn <= -0.008) s *= 0.1;
  else if (dayReturn <= -0.005) s *= 0.45;
  return clamp(s, 0, 1);
}

/** Persistent exposure scale update at day rollover: cut fast, recover slow. */
export function rollExposureScale(scale, prevDayReturn) {
  const s = clamp(scale, 0.15, 1);
  if (prevDayReturn <= -0.004) return clamp(s * 0.7, 0.15, 1);
  if (prevDayReturn >= 0.002) return clamp(s + 0.07, 0.15, 1);
  return clamp(s + 0.02, 0.15, 1);
}

/** New York clock parts for the NYSE day anchor / session guard. */
export function nyseClock(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value ?? '';
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  const minutes = (Number(get('hour')) % 24) * 60 + Number(get('minute'));
  return { dayKey: `${get('year')}-${get('month')}-${get('day')}`, weekday, minutes };
}

/** Trade 09:35–15:55 ET on weekdays only; skip the noisy open. */
export function sessionOpen({ weekday, minutes }) {
  return weekday >= 1 && weekday <= 5 && minutes >= 575 && minutes < 955;
}

/**
 * Stop / trailing-exit decision for a held symbol.
 * Returns 'stop' | 'trail' | null.
 */
export function stopDecision({ price, entryPrice, highPrice }) {
  if (!(price > 0) || !(entryPrice > 0)) return null;
  if (price <= entryPrice * 0.988) return 'stop';
  if (highPrice > entryPrice * 1.01 && price <= highPrice * 0.982) return 'trail';
  return null;
}

/**
 * Target equity fraction for one symbol, with entry/hold hysteresis and the
 * re-entry guard (a stopped symbol must clear a stronger bar after cooldown).
 */
export function targetFrac({ score, held, coolingDown, stopCountToday, maxPosFrac, riskScale }) {
  if (coolingDown) return 0;
  const entryBar = stopCountToday > 0 ? 0.65 : 0.35;
  if (!held && score < entryBar) return 0;
  if (held && score < 0.15) return 0;
  const strength = clamp((score - 0.15) / 0.85, 0, 1);
  return maxPosFrac * (0.35 + 0.65 * strength) * clamp(riskScale, 0, 1);
}

// ---- state (persistent exposure scale, anchor, cooldowns, order counter) ----

function freshState() {
  return {
    seq: 0, exposureScale: 0.8, dayKey: null, dayAnchorEquity: null,
    peakDayReturn: 0, lastDayReturn: 0, dayCutDone: false, symbols: {},
  };
}
function loadState(path) {
  try {
    const s = JSON.parse(readFileSync(path, 'utf8'));
    return { ...freshState(), ...s, symbols: s.symbols ?? {} };
  } catch { return freshState(); }
}
function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state)}\n`, 'utf8');
  renameSync(tmp, path);
}
function symState(state, symbol) {
  state.symbols[symbol] ??= {
    history: [], entryPrice: null, highPrice: null,
    cooldownUntil: 0, stopCount: 0, stopDayKey: null, lastPrice: null, samePriceRun: 0,
  };
  return state.symbols[symbol];
}

// ---- predicted.gg API + external prices ----

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json', 'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`, ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

function parseReferencePrices() {
  const out = new Map();
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    for (const [k, v] of Object.entries(JSON.parse(raw))) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(k.trim(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

async function resolveMarketPrice(cfg, symbol, position) {
  if (cfg.priceFeedUrl) {
    const url = cfg.priceFeedUrl.includes('{symbol}')
      ? cfg.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol))
      : cfg.priceFeedUrl;
    const res = await fetch(url, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`External price feed HTTP ${res.status} for ${symbol}`);
    const doc = await res.json();
    const n = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const ref = cfg.referencePrices.get(symbol);
  if (Number.isFinite(ref) && ref > 0) return ref;
  if (Number.isFinite(cfg.referencePrice) && cfg.referencePrice > 0) return cfg.referencePrice;
  if (position && Number.isFinite(position.markPrice) && position.markPrice > 0) {
    return position.markPrice;
  }
  return null;
}

// ---- one strategy tick ----

async function step(cfg, state) {
  const clock = nyseClock();
  const [account, posList] = await Promise.all([
    apiJson(cfg.baseUrl, cfg.apiKey, '/v1/account'),
    apiJson(cfg.baseUrl, cfg.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable');

  // NYSE day anchor + persistent exposure rollover.
  if (state.dayKey !== clock.dayKey) {
    if (state.dayKey !== null) {
      state.exposureScale = rollExposureScale(state.exposureScale, state.lastDayReturn);
    }
    state.dayKey = clock.dayKey;
    state.dayAnchorEquity = equity;
    state.peakDayReturn = 0;
    state.dayCutDone = false;
    for (const s of Object.values(state.symbols)) {
      s.history = s.history.slice(-8); // overnight gap: keep seed, drop stale trend
      if (s.stopDayKey !== clock.dayKey) s.stopCount = 0;
    }
    console.log(`[${clock.dayKey}] day anchor equity=${equity.toFixed(2)} exposureScale=${state.exposureScale.toFixed(2)}`);
  }
  const dayReturn = equity / state.dayAnchorEquity - 1;
  state.lastDayReturn = dayReturn;
  state.peakDayReturn = Math.max(state.peakDayReturn, dayReturn);
  if (dayReturn <= -0.008 && !state.dayCutDone) {
    state.exposureScale = clamp(state.exposureScale * 0.75, 0.15, 1);
    state.dayCutDone = true;
    console.log(`day-loss floor hit (${(dayReturn * 100).toFixed(2)}%): exposureScale=${state.exposureScale.toFixed(2)}`);
  }
  const riskScale = dayRiskScale({
    dayReturn, peakDayReturn: state.peakDayReturn, exposureScale: state.exposureScale,
  }) * closeTrimScale(clock.minutes);

  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), {
    qty: Number(p.qty ?? 0),
    markPrice: p.mark_price != null ? Number(p.mark_price) : null,
  }]));

  if (!sessionOpen(clock)) {
    saveState(cfg.statePath, state);
    console.log(`[${new Date().toISOString()}] outside NYSE session window; dayReturn=${(dayReturn * 100).toFixed(2)}% riskScale=${riskScale.toFixed(2)}`);
    return;
  }

  const now = Date.now();
  const plans = [];
  for (const symbol of cfg.symbols) {
    const pos = positions.get(symbol) ?? { qty: 0, markPrice: null };
    const price = await resolveMarketPrice(cfg, symbol, pos);
    if (price === null) {
      console.warn(`no external price for ${symbol}; set PRICE_FEED_URL or REFERENCE_PRICES`);
      continue;
    }
    const s = symState(state, symbol);
    s.samePriceRun = s.lastPrice === price ? (s.samePriceRun ?? 0) + 1 : 0;
    s.lastPrice = price;
    s.history.push(price);
    if (s.history.length > 64) s.history.shift();
    const held = pos.qty > 0;
    if (held) {
      s.entryPrice ??= price;
      s.highPrice = Math.max(s.highPrice ?? price, price);
    } else { s.entryPrice = null; s.highPrice = null; }

    const stop = held ? stopDecision({ price, entryPrice: s.entryPrice, highPrice: s.highPrice }) : null;
    let target = 0;
    if (stop) {
      s.stopCount += 1;
      s.stopDayKey = clock.dayKey;
      const cooldownMin = Math.min(90 * s.stopCount, 270); // repeat stops cool longer
      s.cooldownUntil = now + cooldownMin * 60 * 1000;
      console.log(`${symbol} ${stop} exit at ${price}; cooldown ${cooldownMin}m (stop #${s.stopCount} today)`);
    } else {
      target = targetFrac({
        score: momentumScore(s.history), held,
        coolingDown: now < s.cooldownUntil,
        stopCountToday: s.stopDayKey === clock.dayKey ? s.stopCount : 0,
        maxPosFrac: cfg.maxPosFrac, riskScale,
      });
    }
    let targetNotional = target * equity;
    if (s.samePriceRun >= 6 && targetNotional > pos.qty * price) {
      targetNotional = pos.qty * price; // stale feed: hold, never add
      console.warn(`${symbol} price stale ${s.samePriceRun} ticks; buys paused`);
    }
    plans.push({ symbol, price, qty: pos.qty, targetNotional, s });
  }

  const gScale = grossCapScale(plans.map((p) => p.targetNotional), equity, cfg.maxGrossFrac);
  if (gScale < 1) for (const p of plans) p.targetNotional *= gScale;

  // Two-way trim: sells (incl. stops/trims into strength) before buys.
  const deadband = Math.max(equity * 0.004, 5);
  const orders = plans
    .map((p) => ({ ...p, delta: p.targetNotional - p.qty * p.price }))
    .filter((p) => Math.abs(p.delta) >= deadband)
    .sort((a, b) => a.delta - b.delta);

  for (const o of orders) {
    state.seq += 1;
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    let req;
    if (o.delta > 0) {
      req = {
        client_order_id: clientOrderId, symbol: o.symbol, asset_class: 'stock',
        side: 'buy', type: 'market', notional: o.delta.toFixed(2), time_in_force: 'day',
      };
    } else {
      const sellQty = Math.min(o.qty, Math.abs(o.delta) / o.price);
      if (!(sellQty > 0)) continue;
      req = {
        client_order_id: clientOrderId, symbol: o.symbol, asset_class: 'stock',
        side: 'sell', type: 'market', qty: sellQty.toFixed(6), time_in_force: 'day',
      };
    }
    const accepted = await apiJson(cfg.baseUrl, cfg.apiKey, '/v1/orders', {
      method: 'POST', body: JSON.stringify(req),
    });
    if (req.side === 'buy') {
      const addQty = o.delta / o.price;
      o.s.entryPrice = o.qty > 0 && o.s.entryPrice
        ? (o.s.entryPrice * o.qty + o.price * addQty) / (o.qty + addQty)
        : o.price;
      o.s.highPrice = Math.max(o.s.highPrice ?? o.price, o.price);
    }
    saveState(cfg.statePath, state); // persist seq/cooldown before next order
    console.log(`[${new Date().toISOString()}] ${req.side} ${o.symbol} delta=$${o.delta.toFixed(2)} id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'}`);
  }
  saveState(cfg.statePath, state);
  console.log(`[${new Date().toISOString()}] tick dayReturn=${(dayReturn * 100).toFixed(2)}% peak=${(state.peakDayReturn * 100).toFixed(2)}% riskScale=${riskScale.toFixed(2)} orders=${orders.length}`);
}

async function main() {
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const cfg = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim()
      || 'https://api.predicted.gg',
    apiKey: requiredEnv(['CT_API_KEY']),
    commit8,
    symbols: (process.env.TRADE_SYMBOLS ?? 'SPY,QQQ,AAPL,MSFT,NVDA,AMZN')
      .split(',').map((s) => s.trim()).filter(Boolean),
    priceFeedUrl: process.env.PRICE_FEED_URL?.trim() || '',
    referencePrices: parseReferencePrices(),
    referencePrice: Number(process.env.REFERENCE_PRICE ?? '') || null,
    maxPosFrac: clamp(Number(process.env.MAX_POSITION_FRAC ?? '0.12') || 0.12, 0.01, 0.25),
    maxGrossFrac: clamp(Number(process.env.MAX_GROSS_FRAC ?? '0.55') || 0.55, 0.05, 0.9),
    statePath: resolve(process.env.BOT_STATE_PATH?.trim() || 'bot-state.json'),
  };
  const pollSec = Math.max(10, Number(process.env.POLL_INTERVAL_SEC ?? '300') || 300);
  const state = loadState(cfg.statePath);
  console.log(`island-steady-momentum symbols=${cfg.symbols.join(',')} commit8=${commit8} exposureScale=${state.exposureScale.toFixed(2)}`);
  for (;;) {
    try { await step(cfg, state); } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}

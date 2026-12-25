// island-steady-momentum — sandbox entrypoint for predicted-stocks-week-01.
// Node 22+, standard library only, no network, env_secrets: false.
//
// The live bot is node/bot.mjs (runs on the entrant's machine against
// predicted.gg). This entrypoint wires that same strategy code into the
// sandbox: it validates the PREDICTED.json bind receipt, runs the bot's
// risk stack (NYSE day anchor, profit-lock ladder, trailing give-back,
// persistent exposure scale, two-way trim, stop + re-entry guard) over a
// deterministic flat-day self-check, and only then copies PREDICTED.json
// byte-for-byte to /output/PREDICTED.json. A malformed bind fails loudly
// here instead of reaching the grader.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// @ts-ignore -- plain .mjs strategy module, no type declarations shipped.
import {
  closeTrimScale,
  dayRiskScale,
  giveBackScale,
  grossCapScale,
  momentumScore,
  nyseClock,
  profitLockScale,
  rollExposureScale,
  sessionOpen,
  stopDecision,
  targetFrac,
} from './node/bot.mjs';

export interface SymbolInput {
  symbol: string;
  price: number;
  qty: number;
  closes: number[];
  entryPrice?: number | null;
  highPrice?: number | null;
  cooldownUntil?: number;
  stopCountToday?: number;
}

export interface PlanInput {
  equity: number;
  dayAnchorEquity: number;
  peakDayReturn: number;
  exposureScale: number;
  now?: number;
  clock?: { dayKey: string; weekday: number; minutes: number };
  maxPosFrac?: number;
  maxGrossFrac?: number;
  symbols: SymbolInput[];
}

export interface PlanOrder {
  symbol: string;
  side: 'buy' | 'sell';
  deltaNotional: number;
  reason: 'trim' | 'stop' | 'trail' | 'entry';
}

/**
 * One deterministic planning pass over the live bot's risk stack.
 * Mirrors node/bot.mjs step(): day return is measured against the NYSE
 * day anchor, exposure is scaled by profit-lock + give-back + the
 * persistent exposure scale, targets respect the stop/re-entry guard,
 * gross exposure is capped, and the two-way trim sells before it buys.
 */
export function buildPlan(input: PlanInput) {
  const now = input.now ?? Date.now();
  const clock = input.clock ?? nyseClock(new Date(now));
  const maxPosFrac = input.maxPosFrac ?? 0.12;
  const maxGrossFrac = input.maxGrossFrac ?? 0.55;
  if (!(input.equity > 0) || !(input.dayAnchorEquity > 0)) {
    throw new Error('equity and dayAnchorEquity must be positive');
  }
  const dayReturn = input.equity / input.dayAnchorEquity - 1;
  const peakDayReturn = Math.max(input.peakDayReturn, dayReturn);
  const riskScale = dayRiskScale({
    dayReturn, peakDayReturn, exposureScale: input.exposureScale,
  }) * closeTrimScale(clock.minutes);

  const targets = input.symbols.map((s) => {
    const held = s.qty > 0;
    const score = momentumScore(s.closes);
    const stop = held
      ? stopDecision({ price: s.price, entryPrice: s.entryPrice ?? s.price, highPrice: s.highPrice ?? s.price })
      : null;
    const frac = stop ? 0 : targetFrac({
      score,
      held,
      coolingDown: now < (s.cooldownUntil ?? 0),
      stopCountToday: s.stopCountToday ?? 0,
      maxPosFrac,
      riskScale,
    });
    return { symbol: s.symbol, price: s.price, qty: s.qty, score, stop, targetNotional: frac * input.equity };
  });

  const gScale = grossCapScale(targets.map((t) => t.targetNotional), input.equity, maxGrossFrac);
  if (gScale < 1) for (const t of targets) t.targetNotional *= gScale;

  // Session guard, mirroring bot step(): outside 09:35-15:55 ET on a
  // weekday the bot places no orders at all, however strong the tape.
  // Targets and risk scales are still reported for the day anchor.
  const open = sessionOpen(clock);
  // Two-way trim with the bot's deadband; sells (stops, trims into
  // strength) always execute before buys.
  const deadband = Math.max(input.equity * 0.004, 5);
  const orders: PlanOrder[] = !open ? [] : targets
    .map((t) => ({ ...t, delta: t.targetNotional - t.qty * t.price }))
    .filter((t) => Math.abs(t.delta) >= deadband)
    .sort((a, b) => a.delta - b.delta)
    .map((t) => ({
      symbol: t.symbol,
      side: t.delta > 0 ? 'buy' as const : 'sell' as const,
      deltaNotional: Number(t.delta.toFixed(2)),
      reason: t.stop ?? (t.qty > 0 ? 'trim' as const : 'entry' as const),
    }));

  return {
    dayKey: clock.dayKey,
    sessionOpen: open,
    dayReturn,
    peakDayReturn,
    profitLock: profitLockScale(dayReturn),
    giveBack: giveBackScale(dayReturn, peakDayReturn),
    riskScale,
    nextExposureScale: rollExposureScale(input.exposureScale, dayReturn),
    targets,
    orders,
  };
}

/** Structural checks on the bind file; returns human-readable errors. */
export function validatePredicted(doc: unknown): string[] {
  const errors: string[] = [];
  const d = doc as { handle?: unknown; order?: Record<string, unknown>; receipt?: Record<string, unknown> };
  if (!d || typeof d !== 'object') return ['PREDICTED.json is not an object'];
  if (typeof d.handle !== 'string' || !d.handle.trim()) errors.push('handle missing');
  const order = d.order ?? {};
  const receipt = d.receipt ?? {};
  const nonce = String(order.client_order_id ?? '');
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) errors.push('order.client_order_id is not an mf1: bind nonce');
  if (order.symbol !== 'BTC-USD' || order.asset_class !== 'crypto') errors.push('bind order is not the BTC-USD crypto resting order');
  if (String(order.qty) !== '0.0001' || String(order.limit_price) !== '1') errors.push('bind order qty/limit_price changed from 0.0001 @ 1');
  if (order.time_in_force !== 'gtc' || order.side !== 'buy') errors.push('bind order is not a gtc buy');
  if (receipt.client_order_id !== nonce) errors.push('receipt.client_order_id does not match the bind nonce');
  if (!order.id || receipt.order_id !== order.id) errors.push('receipt.order_id does not match order.id');
  if (!receipt.signature) errors.push('receipt signature missing');
  return errors;
}

function selfCheck(): void {
  // Flat NYSE day, smooth uptrend tape: the plan must stay inside the
  // gross cap and the profit-lock ladder must bank a strong day.
  const closes = Array.from({ length: 24 }, (_, i) => 100 + i * 0.15);
  const flat = buildPlan({
    equity: 10_000, dayAnchorEquity: 10_000, peakDayReturn: 0, exposureScale: 0.8,
    clock: { dayKey: 'self-check', weekday: 3, minutes: 600 },
    symbols: [
      { symbol: 'SPY', price: closes.at(-1)!, qty: 0, closes },
      { symbol: 'QQQ', price: closes.at(-1)!, qty: 0, closes },
    ],
  });
  const gross = flat.targets.reduce((a, t) => a + t.targetNotional, 0);
  if (gross > 10_000 * 0.55 + 1e-9) throw new Error(`self-check gross ${gross} breaches cap`);
  if (profitLockScale(0.02) >= profitLockScale(0)) throw new Error('self-check profit-lock ladder inverted');
  console.log(
    `self-check day=${flat.dayKey} riskScale=${flat.riskScale.toFixed(2)} `
    + `gross=$${gross.toFixed(2)} orders=${flat.orders.length}`,
  );
}

function main(): void {
  const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const source = join(botDir, 'PREDICTED.json');
  const doc = JSON.parse(readFileSync(source, 'utf8'));
  const errors = validatePredicted(doc);
  if (errors.length) {
    console.error(`PREDICTED.json invalid: ${errors.join('; ')}`);
    process.exit(1);
  }
  selfCheck();
  mkdirSync(outputDir, { recursive: true });
  copyFileSync(source, join(outputDir, 'PREDICTED.json'));
  console.log(`PREDICTED.json copied for handle=${doc.handle}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}

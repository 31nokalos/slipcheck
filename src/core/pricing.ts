// Pricing math: orient a swap into base/quote, choose a CoinGecko reference pool, find the arrival candle,
// compute execution cost in bps and USD with an uncertainty band. Pure: no network, no clock.

import { SOL_MINT, USDC_MINT, USDT_MINT } from "./programs";
import type { Leg, Swap } from "./extract";

/** Quote preference: the "money" side of a pair. Lower index = preferred quote. */
export const QUOTE_PRIORITY = [USDC_MINT, USDT_MINT, SOL_MINT];
export const STABLES = new Set([USDC_MINT, USDT_MINT]);

export interface Oriented {
  side: "buy" | "sell"; // buy = wallet received base
  base: Leg;
  quote: Leg;
  /** Fill price in quote units per 1 base unit. */
  fill: number;
}

function quoteRank(mint: string): number {
  const i = QUOTE_PRIORITY.indexOf(mint);
  return i < 0 ? 99 : i;
}

export function orient(swap: Pick<Swap, "sold" | "bought">): Oriented {
  const { sold, bought } = swap;
  // The leg with the better quote rank is the quote. Ties (two non-quote tokens) => the sold leg is the quote.
  const quoteIsSold = quoteRank(sold.mint) <= quoteRank(bought.mint);
  const base = quoteIsSold ? bought : sold;
  const quote = quoteIsSold ? sold : bought;
  return { side: quoteIsSold ? "buy" : "sell", base, quote, fill: quote.amount / base.amount };
}

// ---------------- pools ----------------

export interface PoolInfo {
  address: string;
  name: string;
  dex: string;
  baseMint: string;
  quoteMint: string;
  reserveUsd: number;
  volume24hUsd: number;
  /** Unix seconds, or null if unknown. */
  createdAt: number | null;
}

/** Minimum pool liquidity to be accepted as a price reference. */
export const MIN_RESERVE_USD = 1_000;
/** A pool paired with the trade's quote token is preferred if it has at least this share of the best pool's 24h volume. */
export const DIRECT_POOL_MIN_VOLUME_SHARE = 0.1;

export interface PoolChoice {
  pool: PoolInfo;
  /** true if the pool pairs the base token with the trade's quote token (price read natively, no USD cross-rate). */
  direct: boolean;
  /** Which side of the pool the base token is on. */
  baseSide: "base" | "quote";
}

/**
 * Choose the reference pool for `mint` priced against `quoteMint` at `atTime`.
 * Rules: pool must contain the token, have >= MIN_RESERVE_USD liquidity and have existed at trade time;
 * rank by 24h volume; prefer a pool paired with the quote token unless it is much thinner than the best one.
 * Wash-traded zero-liquidity pools are dropped by the liquidity floor.
 */
export function choosePool(pools: PoolInfo[], mint: string, quoteMint: string | null, atTime: number): PoolChoice | null {
  const eligible = pools.filter(
    (p) =>
      (p.baseMint === mint || p.quoteMint === mint) &&
      p.baseMint !== p.quoteMint &&
      Number.isFinite(p.reserveUsd) &&
      p.reserveUsd >= MIN_RESERVE_USD &&
      (p.createdAt == null || p.createdAt <= atTime),
  );
  if (!eligible.length) return null;
  const byVol = [...eligible].sort((a, b) => b.volume24hUsd - a.volume24hUsd);
  const best = byVol[0];
  const other = (p: PoolInfo) => (p.baseMint === mint ? p.quoteMint : p.baseMint);
  const direct = quoteMint ? byVol.find((p) => other(p) === quoteMint) : undefined;
  const pick = direct && direct.volume24hUsd >= DIRECT_POOL_MIN_VOLUME_SHARE * best.volume24hUsd ? direct : best;
  return { pool: pick, direct: !!quoteMint && other(pick) === quoteMint, baseSide: pick.baseMint === mint ? "base" : "quote" };
}

// ---------------- candles ----------------

/** [timestamp (minute start, unix s), open, high, low, close, volume] as returned by CoinGecko on-chain OHLCV. */
export type Candle = [number, number, number, number, number, number];

export interface Reference {
  /** Close of the last candle that ended at or before the trade's minute started ("arrival price"). */
  price: number;
  candleTs: number;
  /** Seconds between the end of the reference candle and the trade. */
  ageSec: number;
  /** Uncertainty band around the reference (see bandSource). Always contains `price`. */
  low: number;
  high: number;
  /** True when the band contains independent market prints from the trade's own minute. */
  hasTradeMinute: boolean;
  /**
   * other-prints: tick-level trades of the same minute from CoinGecko, the wallet's own trade removed;
   * candle: the trade minute's low/high (only when the wallet's trade did not go through this pool);
   * age-widened: no independent print in the trade minute, band = arrival ± typical 1-min move × sqrt(age).
   */
  bandSource: "other-prints" | "candle" | "age-widened";
}

export function minuteOf(t: number): number {
  return Math.floor(t / 60) * 60;
}

/** Robust 1-minute volatility (log returns, MAD × 1.4826) from up to `n` candles before `beforeTs`. */
export function minuteVolatility(candles: Candle[], beforeTs: number, n = 30): number {
  const cs = candles.filter((c) => c[0] < beforeTs && c[4] > 0).sort((x, y) => x[0] - y[0]).slice(-(n + 1));
  const rets: number[] = [];
  for (let i = 1; i < cs.length; i++) rets.push(Math.abs(Math.log(cs[i][4] / cs[i - 1][4])));
  if (rets.length < 3) return 0;
  rets.sort((x, y) => x - y);
  const m = rets.length >> 1;
  const med = rets.length % 2 ? rets[m] : (rets[m - 1] + rets[m]) / 2;
  return 1.4826 * med;
}

/** Cap for the age-widened half-width. */
export const MAX_AGE_WIDENING = 0.2;

export interface ReferenceOptions {
  /** The wallet's trade went through this pool, so the trade-minute candle contains its own print. */
  ownPrintInCandle?: boolean;
  /** Prices of OTHER trades in this pool during the trade's minute (quote per base), own trade removed. */
  otherPrints?: number[] | null;
}

/**
 * Arrival reference for a trade at unix time `t` from candles (any order).
 * `coverFrom`: the earliest timestamp from which the candle set is known to be complete.
 */
export function referenceAt(candles: Candle[], t: number, coverFrom = -Infinity, opts: ReferenceOptions = {}): Reference | null {
  const m = minuteOf(t);
  let arrival: Candle | null = null;
  let tradeMin: Candle | null = null;
  for (const c of candles) {
    if (c[0] < m && (!arrival || c[0] > arrival[0])) arrival = c;
    if (c[0] === m) tradeMin = c;
  }
  if (!arrival || arrival[0] < coverFrom) return null;
  const price = arrival[4];
  if (!(price > 0)) return null;
  const ageSec = t - (arrival[0] + 60);
  let low = price;
  let high = price;
  let hasTradeMinute = false;
  let bandSource: Reference["bandSource"] = "age-widened";
  if (opts.otherPrints) {
    const ps = opts.otherPrints.filter((x) => x > 0 && Number.isFinite(x));
    if (ps.length) {
      low = Math.min(low, ...ps);
      high = Math.max(high, ...ps);
      hasTradeMinute = true;
      bandSource = "other-prints";
    }
  } else if (tradeMin && !opts.ownPrintInCandle) {
    low = Math.min(low, tradeMin[3]);
    high = Math.max(high, tradeMin[2]);
    hasTradeMinute = true;
    bandSource = "candle";
  }
  if (!hasTradeMinute) {
    // No independent print in the trade's minute: the arrival price is up to `age` old, so widen the band by the
    // pool's typical 1-minute move scaled with sqrt(minutes elapsed since the arrival candle opened).
    const w = Math.min(MAX_AGE_WIDENING, minuteVolatility(candles, m) * Math.sqrt(Math.max(1, (t - arrival[0]) / 60)));
    low = price * (1 - w);
    high = price * (1 + w);
  }
  return { price, candleTs: arrival[0], ageSec, low, high, hasTradeMinute, bandSource };
}

/** Divide two references (base-in-USD / quote-in-USD) into a cross reference in quote units. */
export function crossReference(baseUsd: Reference, quoteUsd: Reference): Reference {
  return {
    price: baseUsd.price / quoteUsd.price,
    candleTs: Math.min(baseUsd.candleTs, quoteUsd.candleTs),
    ageSec: Math.max(baseUsd.ageSec, quoteUsd.ageSec),
    // widest consistent band: base low / quote high .. base high / quote low
    low: baseUsd.low / quoteUsd.high,
    high: baseUsd.high / quoteUsd.low,
    hasTradeMinute: baseUsd.hasTradeMinute && quoteUsd.hasTradeMinute,
    bandSource: baseUsd.bandSource === quoteUsd.bandSource ? baseUsd.bandSource : "age-widened",
  };
}

/** Max reference age: a direct pool's price only moves on trades, a USD cross-rate drifts with SOL. */
export const MAX_REF_AGE_DIRECT_SEC = 60 * 60;
export const MAX_REF_AGE_CROSS_SEC = 15 * 60;

// ---------------- fetch planning ----------------

export interface CoverageWindow {
  /** before_timestamp to request (inclusive upper bound on candle start). */
  before: number;
}

/**
 * Given the trade times that still need candles and the candles already fetched (with the earliest timestamp
 * they cover completely), return the trade times that are not yet covered.
 * A trade at minute m is covered when the window's complete range starts strictly before m
 * (so the last candle before m is known) and the window reaches up to m.
 */
export function uncovered(times: number[], windows: { from: number; to: number }[]): number[] {
  return times.filter((t) => {
    const m = minuteOf(t);
    return !windows.some((w) => w.from < m && w.to >= m);
  });
}

/** Snap a before_timestamp up to a 10-minute boundary so nearby trades (and other wallets) share cache entries. */
export function snapBefore(t: number, now: number): number {
  const b = Math.ceil((minuteOf(t) + 60) / 600) * 600;
  return Math.min(b, minuteOf(now));
}

// ---------------- metrics ----------------

export interface TradeMetrics {
  side: "buy" | "sell";
  fill: number; // quote per base
  ref: number; // quote per base
  refLow: number;
  refHigh: number;
  /** Positive = worse than reference (a cost), negative = better than reference. */
  costBps: number;
  costBpsBest: number;
  costBpsWorst: number;
  notionalUsd: number;
  costUsd: number;
  costUsdBest: number;
  costUsdWorst: number;
  /**
   * Fill was worse than every OTHER market print around it (arrival close + independent prints of the trade's
   * minute, own print removed) by more than the fee allowance. This can be pool fees, price impact or MEV;
   * it is not a sandwich verdict (see the separate same-slot sandwich check). Only set with independent prints.
   */
  outsideBand: boolean;
  /** How far (bps) the fill was beyond the worst band edge; <= 0 means inside the band. */
  beyondBandBps: number;
  /** Network + priority + Jito tips in USD; null if no SOL price was available. */
  feesUsd: number | null;
  networkFeeUsd: number | null;
  priorityFeeUsd: number | null;
  tipsUsd: number | null;
  /** Fees paid outside the pool (app/frontend/referral, protocol/creator vaults, relay tips); null if not valued. */
  outsideFeeUsd: number | null;
  /** Execution cost + outside-pool fees (what the wallet lost vs market before network fees). */
  allInCostUsd: number | null;
  /** Trade notional as a fraction of the reference pool's current liquidity (reserve_in_usd). */
  poolShare: number | null;
  /** Naive constant-product price impact for that size: 2 * notional / reserve, in bps. */
  expectedImpactBps: number | null;
}

export interface MetricsInput {
  o: Oriented;
  ref: Reference; // in quote units per base
  quoteUsd: number; // USD per 1 quote unit at the reference time
  solUsd: number | null; // USD per SOL for fee conversion
  swap: Pick<Swap, "baseFeeLamports" | "priorityFeeLamports" | "jitoTipLamports"> & Partial<Pick<Swap, "outsideFees">>;
  poolReserveUsd: number | null;
  /** Fee allowance (bps) before a fill beyond the band is flagged; see feeAllowanceBps(). */
  allowanceBps?: number;
}

/**
 * Fill prices are pool-side (outside-pool fees removed), but venues differ in whether CoinGecko's print includes
 * the pool's own fee (e.g. Raydium CPMM prints include it, Meteora DAMM v2 prints exclude it) and Pump.fun's
 * bonding curve takes ~1.25% on sells inside the curve. The allowance absorbs these before a fill is flagged.
 */
export function feeAllowanceBps(route: string[]): number {
  return route.includes("Pump.fun") ? 130 : 50;
}

export function computeMetrics({ o, ref, quoteUsd, solUsd, swap, poolReserveUsd, allowanceBps = 50 }: MetricsInput): TradeMetrics {
  const s = o.side === "buy" ? 1 : -1;
  const b = o.base.amount;
  const q = o.quote.amount;
  // cost in quote units at reference r: buy => paid q for b, worth b*r; sell => got q for b worth b*r
  const costQuote = (r: number) => s * (q - b * r);
  const bps = (r: number) => (costQuote(r) / (b * r)) * 1e4;
  // buy: cost decreases with r (best case at high r); sell: increases with r (best case at low r)
  const rBest = o.side === "buy" ? ref.high : ref.low;
  const rWorst = o.side === "buy" ? ref.low : ref.high;
  const notionalUsd = b * ref.price * quoteUsd;
  const lam = (x: number) => (solUsd == null ? null : (x / 1e9) * solUsd);
  const networkFeeUsd = lam(swap.baseFeeLamports);
  const priorityFeeUsd = lam(swap.priorityFeeLamports);
  const tipsUsd = lam(swap.jitoTipLamports);
  let outsideFeeUsd: number | null = 0;
  for (const f of swap.outsideFees ?? []) {
    let v: number | null = null;
    if (f.mint === o.quote.mint) v = f.amount * quoteUsd;
    else if (f.mint === o.base.mint) v = f.amount * ref.price * quoteUsd;
    else if (f.mint === SOL_MINT && solUsd != null) v = f.amount * solUsd;
    outsideFeeUsd = v == null || outsideFeeUsd == null ? null : outsideFeeUsd + v;
  }
  // distance beyond the worst band edge, in bps of that edge (positive = worse than every print)
  const beyondBandBps = o.side === "buy" ? (o.fill / ref.high - 1) * 1e4 : (1 - o.fill / ref.low) * 1e4;
  const outsideBand = ref.hasTradeMinute && beyondBandBps > allowanceBps;
  const poolShare = poolReserveUsd && poolReserveUsd > 0 ? notionalUsd / poolReserveUsd : null;
  return {
    side: o.side,
    fill: o.fill,
    ref: ref.price,
    refLow: ref.low,
    refHigh: ref.high,
    costBps: bps(ref.price),
    costBpsBest: bps(rBest),
    costBpsWorst: bps(rWorst),
    notionalUsd,
    costUsd: costQuote(ref.price) * quoteUsd,
    costUsdBest: costQuote(rBest) * quoteUsd,
    costUsdWorst: costQuote(rWorst) * quoteUsd,
    outsideBand,
    beyondBandBps,
    feesUsd: networkFeeUsd == null || priorityFeeUsd == null || tipsUsd == null ? null : networkFeeUsd + priorityFeeUsd + tipsUsd,
    networkFeeUsd,
    priorityFeeUsd,
    tipsUsd,
    outsideFeeUsd,
    allInCostUsd: outsideFeeUsd == null ? null : costQuote(ref.price) * quoteUsd + outsideFeeUsd,
    poolShare,
    expectedImpactBps: poolShare == null ? null : 2 * poolShare * 1e4,
  };
}

/** A fill further than this from every market print in its minute is not treated as a market swap. */
export const IMPLAUSIBLE_BPS = 2500;

/** Distance (bps) of the fill outside the band on either side; 0 if inside. */
export function distanceOutsideBandBps(fill: number, low: number, high: number): number {
  if (fill > high) return (fill / high - 1) * 1e4;
  if (fill < low) return (1 - fill / low) * 1e4;
  return 0;
}

/** True when a fill is so far from every market price that it is likely not a market swap (OTC, misclassified tx). */
export function implausible(fill: number, ref: Pick<Reference, "low" | "high">): boolean {
  return distanceOutsideBandBps(fill, ref.low, ref.high) > IMPLAUSIBLE_BPS;
}

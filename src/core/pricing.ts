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
  /** Uncertainty band: min/max of the arrival close and the trade-minute candle's low/high. */
  low: number;
  high: number;
  /** Whether a candle exists for the trade's own minute. */
  hasTradeMinute: boolean;
}

export function minuteOf(t: number): number {
  return Math.floor(t / 60) * 60;
}

/**
 * Arrival reference for a trade at unix time `t` from candles (any order).
 * `candlesCoverFrom`: the earliest timestamp from which the candle set is known to be complete
 * (no missing candles after it); if the arrival candle could be older than that, we cannot know it.
 */
export function referenceAt(candles: Candle[], t: number, coverFrom = -Infinity): Reference | null {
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
  let low = price;
  let high = price;
  if (tradeMin) {
    low = Math.min(low, tradeMin[3]);
    high = Math.max(high, tradeMin[2]);
  }
  return { price, candleTs: arrival[0], ageSec: t - (arrival[0] + 60), low, high, hasTradeMinute: !!tradeMin };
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
   * Fill was worse than every market print in the band (arrival close + the trade minute's low/high) by more than
   * the venue's fee allowance. Only set when a candle exists for the trade's own minute.
   */
  outsideBand: boolean;
  /** How far (bps) the fill was beyond the worst band edge; <= 0 means inside the band. */
  beyondBandBps: number;
  feesUsd: number;
  networkFeeUsd: number;
  priorityFeeUsd: number;
  tipsUsd: number;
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
  swap: Pick<Swap, "baseFeeLamports" | "priorityFeeLamports" | "jitoTipLamports" | "otherTransferLamports">;
  poolReserveUsd: number | null;
  /** Fee allowance (bps) before a fill beyond the band is flagged; see feeAllowanceBps(). */
  allowanceBps?: number;
}

/**
 * CoinGecko's on-chain prices are computed from pool trade amounts, which exclude fees taken outside the pool
 * curve (protocol/creator/app fees). A fill can therefore sit slightly outside the band without any MEV.
 * Pump.fun's bonding curve charges ~1.25% outside the curve; elsewhere 50 bps covers protocol + app fees.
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
  const lam = (x: number) => (solUsd == null ? 0 : (x / 1e9) * solUsd);
  const networkFeeUsd = lam(swap.baseFeeLamports);
  const priorityFeeUsd = lam(swap.priorityFeeLamports);
  const tipsUsd = lam(swap.jitoTipLamports + swap.otherTransferLamports);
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
    feesUsd: networkFeeUsd + priorityFeeUsd + tipsUsd,
    networkFeeUsd,
    priorityFeeUsd,
    tipsUsd,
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

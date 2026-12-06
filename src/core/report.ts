// Aggregation, bucketing, advice and CSV for priced trades. Pure.

import type { Swap } from "./extract";
import type { Oriented, PoolChoice, TradeMetrics } from "./pricing";
import type { SandwichResult } from "./mev";

export interface TradeRow {
  swap: Swap;
  o: Oriented;
  baseSymbol: string;
  quoteSymbol: string;
  status: "pending" | "priced" | "unpriced";
  /** Why a trade could not be priced (shown in the UI, trade excluded from totals). */
  reason?: string;
  metrics?: TradeMetrics;
  /**
   * Metrics of a trade that HAD a reference price but was excluded (stale reference, fill implausibly far from
   * the market). Kept so the headline can show what the exclusions would add in the worst case.
   */
  excludedMetrics?: TradeMetrics;
  pool?: PoolChoice;
  method?: "direct" | "cross";
  refAgeSec?: number;
  bandSource?: "other-prints" | "candle" | "age-widened";
  /** The wallet's trade went through the reference pool (its own print is in CoinGecko's data). */
  ownPrintInPool?: boolean;
  mev?: SandwichResult;
}

export interface Totals {
  trades: number;
  priced: number;
  unpriced: number;
  pending: number;
  volumeUsd: number;
  /** Execution cost at the pool (price impact, slippage, pool fees, MEV) vs CoinGecko's arrival price. */
  costUsd: number;
  costUsdBest: number;
  costUsdWorst: number;
  /** Volume-weighted execution cost in bps over priced trades. */
  vwBps: number;
  /** Median per-trade cost in bps (robust to a few very volatile minutes). */
  medianBps: number;
  /** Fees paid outside the pool (app/frontend/referral, protocol/creator vaults, relay tips). */
  outsideFeeUsd: number;
  outsideFeeUnknown: number;
  /** costUsd + outsideFeeUsd */
  allInCostUsd: number;
  /** Network + priority + Jito tips over trades where a SOL price was available. */
  feesUsd: number;
  networkFeeUsd: number;
  priorityFeeUsd: number;
  tipsUsd: number;
  /** Trades whose network fees could not be valued (no SOL/USD price). */
  feesUnknown: number;
  outsideBand: number;
  /** Sandwich check results. */
  sandwiched: number;
  sandwichPattern: number;
  sandwichChecked: number;
  /** Trades excluded although a reference existed (stale / implausible), with what they would add. */
  excluded: number;
  excludedNotionalUsd: number;
  excludedCostUsd: number;
  /** Worst case of the band over priced trades plus the worst case of the excluded ones. */
  worstInclExcludedUsd: number;
  /** Refundable rent deposited into new accounts during these swaps (SOL). */
  rentDepositSol: number;
}

export function priced(rows: TradeRow[]): (TradeRow & { metrics: TradeMetrics })[] {
  return rows.filter((r): r is TradeRow & { metrics: TradeMetrics } => r.status === "priced" && !!r.metrics);
}

export function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function totals(rows: TradeRow[]): Totals {
  const p = priced(rows);
  const sum = (f: (m: TradeMetrics) => number | null) => p.reduce((a, r) => a + (f(r.metrics) ?? 0), 0);
  const volumeUsd = sum((m) => m.notionalUsd);
  const costUsd = sum((m) => m.costUsd);
  const outsideFeeUsd = sum((m) => m.outsideFeeUsd);
  const ex = rows.filter((r) => r.status === "unpriced" && r.excludedMetrics);
  const exSum = (f: (m: TradeMetrics) => number) => ex.reduce((a, r) => a + f(r.excludedMetrics!), 0);
  const mev = rows.map((r) => r.mev?.status).filter(Boolean);
  return {
    trades: rows.length,
    priced: p.length,
    unpriced: rows.filter((r) => r.status === "unpriced").length,
    pending: rows.filter((r) => r.status === "pending").length,
    volumeUsd,
    costUsd,
    costUsdBest: sum((m) => m.costUsdBest),
    costUsdWorst: sum((m) => m.costUsdWorst),
    vwBps: volumeUsd > 0 ? (costUsd / volumeUsd) * 1e4 : 0,
    medianBps: median(p.map((r) => r.metrics.costBps)),
    outsideFeeUsd,
    outsideFeeUnknown: p.filter((r) => r.metrics.outsideFeeUsd == null).length,
    allInCostUsd: costUsd + outsideFeeUsd,
    feesUsd: sum((m) => m.feesUsd),
    networkFeeUsd: sum((m) => m.networkFeeUsd),
    priorityFeeUsd: sum((m) => m.priorityFeeUsd),
    tipsUsd: sum((m) => m.tipsUsd),
    feesUnknown: p.filter((r) => r.metrics.feesUsd == null).length,
    outsideBand: p.filter((r) => r.metrics.outsideBand).length,
    sandwiched: mev.filter((x) => x === "sandwiched").length,
    sandwichPattern: mev.filter((x) => x === "same-slot-pattern").length,
    sandwichChecked: mev.filter((x) => x && x !== "not-checked").length,
    excluded: ex.length,
    excludedNotionalUsd: exSum((m) => m.notionalUsd),
    excludedCostUsd: exSum((m) => m.costUsd),
    worstInclExcludedUsd: sum((m) => m.costUsdWorst) + exSum((m) => Math.max(m.costUsdWorst, m.costUsd)),
    rentDepositSol: rows.reduce((a, r) => a + r.swap.rentDepositLamports / 1e9, 0),
  };
}

export interface GroupRow {
  key: string;
  n: number;
  volumeUsd: number;
  costUsd: number;
  vwBps: number;
  feesUsd: number;
  outsideBand: number;
}

export function groupBy(rows: TradeRow[], keyOf: (r: TradeRow & { metrics: TradeMetrics }) => string): GroupRow[] {
  const m = new Map<string, GroupRow>();
  for (const r of priced(rows)) {
    const k = keyOf(r);
    const g = m.get(k) ?? { key: k, n: 0, volumeUsd: 0, costUsd: 0, vwBps: 0, feesUsd: 0, outsideBand: 0 };
    g.n++;
    g.volumeUsd += r.metrics.notionalUsd;
    g.costUsd += r.metrics.costUsd;
    g.feesUsd += r.metrics.feesUsd ?? 0;
    if (r.metrics.outsideBand) g.outsideBand++;
    m.set(k, g);
  }
  for (const g of m.values()) g.vwBps = g.volumeUsd > 0 ? (g.costUsd / g.volumeUsd) * 1e4 : 0;
  return [...m.values()].sort((a, b) => b.costUsd - a.costUsd);
}

export const SIZE_BUCKETS = ["< $100", "$100 – $1k", "$1k – $10k", "≥ $10k"] as const;
export function sizeBucket(usd: number): string {
  if (usd < 100) return SIZE_BUCKETS[0];
  if (usd < 1_000) return SIZE_BUCKETS[1];
  if (usd < 10_000) return SIZE_BUCKETS[2];
  return SIZE_BUCKETS[3];
}

export const SHARE_BUCKETS = ["< 0.1% of pool", "0.1% – 1% of pool", "≥ 1% of pool", "pool size unknown"] as const;
export function shareBucket(share: number | null): string {
  if (share == null || !Number.isFinite(share)) return SHARE_BUCKETS[3];
  if (share < 0.001) return SHARE_BUCKETS[0];
  if (share < 0.01) return SHARE_BUCKETS[1];
  return SHARE_BUCKETS[2];
}

export function sortByBuckets(rows: GroupRow[], order: readonly string[]): GroupRow[] {
  return [...rows].sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
}

export function worst(rows: TradeRow[], n = 5): (TradeRow & { metrics: TradeMetrics })[] {
  return [...priced(rows)].filter((r) => r.metrics.costUsd > 0).sort((a, b) => b.metrics.costUsd - a.metrics.costUsd).slice(0, n);
}

const usd = (x: number) => (Math.abs(x) >= 100 ? `$${x.toFixed(0)}` : `$${x.toFixed(2)}`);
const bps = (x: number) => `${x.toFixed(0)} bps`;

/** Minimum trades per group before a comparison is turned into advice. */
export const ADVICE_MIN_GROUP = 5;

/** Data-derived advice. Every sentence quotes the numbers it is based on; comparisons need >= 5 trades per group. */
export function advice(rows: TradeRow[]): string[] {
  const out: string[] = [];
  const p = priced(rows);
  if (p.length < 3) return out;
  const t = totals(rows);
  const vw = (xs: typeof p) => {
    const v = xs.reduce((a, r) => a + r.metrics.notionalUsd, 0);
    return v > 0 ? (xs.reduce((a, r) => a + r.metrics.costUsd, 0) / v) * 1e4 : 0;
  };

  // 1) sandwiches actually found in the same slot
  if (t.sandwiched + t.sandwichPattern > 0) {
    const sw = rows.filter((r) => r.mev?.status === "sandwiched" || r.mev?.status === "same-slot-pattern");
    const cost = sw.reduce((a, r) => a + (r.metrics?.costUsd ?? 0), 0);
    out.push(
      `${t.sandwiched} trade(s) were sandwiched (same address traded right before and after you in the same slot and pool)${t.sandwichPattern ? `, ${t.sandwichPattern} more show the same-slot pattern without verified ordering` : ""}; together they cost ${usd(cost)}. Lower your slippage tolerance and send through an MEV-protected path.`,
    );
  }

  // 2) size vs pool liquidity (today's liquidity)
  const big = p.filter((r) => r.metrics.poolShare != null && r.metrics.poolShare >= 0.01);
  const small = p.filter((r) => r.metrics.poolShare != null && r.metrics.poolShare < 0.01);
  if (big.length >= ADVICE_MIN_GROUP && small.length >= ADVICE_MIN_GROUP) {
    const b = vw(big);
    const s = vw(small);
    if (b > 0 && b > s * 1.5 && b - s > 10) {
      const ratio = s > 0 ? `${(b / s).toFixed(1)}×` : "far";
      out.push(
        `Trades of ≥ 1% of the pool's liquidity (measured against today's pool liquidity) cost you ${bps(b)} vs ${bps(s)} for smaller ones (${ratio} more, ${big.length} vs ${small.length} trades). Split large orders or route through deeper pools.`,
      );
    }
  }

  // 3) venue comparison
  const venues = groupBy(rows, (r) => r.swap.venue).filter((g) => g.n >= ADVICE_MIN_GROUP);
  if (venues.length >= 2) {
    const sorted = [...venues].sort((a, b) => b.vwBps - a.vwBps);
    const w = sorted[0];
    const be = sorted[sorted.length - 1];
    if (w.vwBps - be.vwBps > 20) {
      out.push(`${w.key} fills cost ${bps(w.vwBps)} on average vs ${bps(be.vwBps)} via ${be.key} (${w.n} vs ${be.n} trades). Compare quotes before using ${w.key}.`);
    }
  }

  // 4) fees taken outside the pool (app/frontend/referral, protocol/creator vaults, relay tips)
  if (t.outsideFeeUsd > 0 && t.volumeUsd > 0) {
    const fb = (t.outsideFeeUsd / t.volumeUsd) * 1e4;
    if (fb >= 10) {
      out.push(
        `You paid ${usd(t.outsideFeeUsd)} (${bps(fb)} of volume) in fees outside the pool: app/frontend or referral fees (e.g. an aggregator platform fee), protocol/creator fee vaults and relay tips. Check which app adds them; a direct route or another frontend may not.`,
      );
    }
  }

  // 5) fills worse than all other prints (not a sandwich verdict)
  if (t.outsideBand > 0) {
    const ob = p.filter((r) => r.metrics.outsideBand);
    const cost = ob.reduce((a, r) => a + r.metrics.costUsd, 0);
    out.push(
      `${t.outsideBand} of ${t.priced} fills were worse than all other market prints around them by more than 50 bps (${usd(cost)} total). Causes can be pool fees, price impact or MEV; tighter slippage limits cap how bad such fills can get.`,
    );
  }

  // 6) priority fees vs volume
  if (t.feesUsd > 0 && t.volumeUsd > 0) {
    const feeBps = (t.feesUsd / t.volumeUsd) * 1e4;
    const prioTips = t.priorityFeeUsd + t.tipsUsd;
    if (feeBps >= 25 && prioTips > 0.5 * t.feesUsd) {
      out.push(`Priority fees and Jito tips alone were ${usd(prioTips)} (${bps((prioTips / t.volumeUsd) * 1e4)} of volume). On trades this size, a lower priority fee setting would save more than it risks.`);
    }
  }

  // 7) worst token
  const tokens = groupBy(rows, (r) => r.baseSymbol).filter((g) => g.n >= ADVICE_MIN_GROUP);
  if (tokens.length >= 2) {
    const wt = [...tokens].sort((a, b) => b.vwBps - a.vwBps)[0];
    if (wt.vwBps > 100 && wt.vwBps > t.vwBps * 1.5) {
      out.push(`${wt.key} is your most expensive token to trade: ${bps(wt.vwBps)} over ${wt.n} trades (${usd(wt.costUsd)}). Use limit orders or smaller size there.`);
    }
  }

  if (!out.length) {
    out.push(`No strong pattern: your volume-weighted execution cost is ${bps(t.vwBps)} over ${t.priced} priced trades (comparisons need ≥ ${ADVICE_MIN_GROUP} trades per group).`);
  }
  return out;
}

function csvCell(v: unknown): string {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CSV_HEADER = [
  "signature", "time_utc", "status", "reason", "side", "base_symbol", "base_mint", "base_amount", "quote_symbol", "quote_mint",
  "quote_amount", "wallet_sold_amount", "wallet_bought_amount", "venue", "route", "fill_price_quote", "ref_price_quote", "ref_low", "ref_high", "ref_age_s", "method",
  "ref_pool", "band_source", "own_print_in_pool", "cost_bps", "cost_bps_best", "cost_bps_worst", "notional_usd", "cost_usd", "outside_pool_fees", "outside_pool_fee_usd", "all_in_cost_usd",
  "outside_band", "sandwich_check", "sandwich_attacker", "fee_lamports", "priority_fee_lamports", "jito_tip_lamports",
  "rent_deposit_lamports", "fees_usd", "pool_share", "excluded_cost_usd", "solscan",
];

export function toCsv(rows: TradeRow[]): string {
  const lines = [CSV_HEADER.join(",")];
  for (const r of rows) {
    const m = r.metrics;
    lines.push(
      [
        r.swap.signature,
        new Date(r.swap.blockTime * 1000).toISOString(),
        r.status,
        r.reason ?? "",
        r.o.side,
        r.baseSymbol,
        r.o.base.mint,
        r.o.base.amount,
        r.quoteSymbol,
        r.o.quote.mint,
        r.o.quote.amount,
        r.swap.walletSold.amount,
        r.swap.walletBought.amount,
        r.swap.venue,
        r.swap.route.join("+"),
        r.o.fill,
        m?.ref ?? "",
        m?.refLow ?? "",
        m?.refHigh ?? "",
        r.refAgeSec ?? "",
        r.method ?? "",
        r.pool?.pool.address ?? "",
        r.bandSource ?? "",
        r.ownPrintInPool == null ? "" : r.ownPrintInPool,
        m ? m.costBps.toFixed(2) : "",
        m ? m.costBpsBest.toFixed(2) : "",
        m ? m.costBpsWorst.toFixed(2) : "",
        m ? m.notionalUsd.toFixed(2) : "",
        m ? m.costUsd.toFixed(4) : "",
        r.swap.outsideFees.map((f) => `${f.amount} ${f.mint}`).join("; "),
        m?.outsideFeeUsd != null ? m.outsideFeeUsd.toFixed(4) : "",
        m?.allInCostUsd != null ? m.allInCostUsd.toFixed(4) : "",
        m ? m.outsideBand : "",
        r.mev?.status ?? "",
        r.mev?.attacker ?? "",
        r.swap.feeLamports,
        r.swap.priorityFeeLamports,
        r.swap.jitoTipLamports,
        r.swap.rentDepositLamports,
        m?.feesUsd != null ? m.feesUsd.toFixed(4) : "",
        m?.poolShare != null ? m.poolShare.toFixed(6) : "",
        r.excludedMetrics ? r.excludedMetrics.costUsd.toFixed(4) : "",
        `https://solscan.io/tx/${r.swap.signature}`,
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return lines.join("\n") + "\n";
}

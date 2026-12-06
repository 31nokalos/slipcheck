// Aggregation, bucketing, advice and CSV for priced trades. Pure.

import type { Swap } from "./extract";
import type { Oriented, PoolChoice, TradeMetrics } from "./pricing";

export interface TradeRow {
  swap: Swap;
  o: Oriented;
  baseSymbol: string;
  quoteSymbol: string;
  status: "pending" | "priced" | "unpriced";
  /** Why a trade could not be priced (shown in the UI, trade excluded from totals). */
  reason?: string;
  metrics?: TradeMetrics;
  pool?: PoolChoice;
  method?: "direct" | "cross";
  refAgeSec?: number;
}

export interface Totals {
  trades: number;
  priced: number;
  unpriced: number;
  pending: number;
  volumeUsd: number;
  costUsd: number;
  costUsdBest: number;
  costUsdWorst: number;
  /** Volume-weighted execution cost in bps over priced trades. */
  vwBps: number;
  /** Median per-trade cost in bps (robust to a few very volatile minutes). */
  medianBps: number;
  feesUsd: number;
  networkFeeUsd: number;
  priorityFeeUsd: number;
  tipsUsd: number;
  outsideBand: number;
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
  const sum = (f: (m: TradeMetrics) => number) => p.reduce((a, r) => a + f(r.metrics), 0);
  const volumeUsd = sum((m) => m.notionalUsd);
  const costUsd = sum((m) => m.costUsd);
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
    feesUsd: sum((m) => m.feesUsd),
    networkFeeUsd: sum((m) => m.networkFeeUsd),
    priorityFeeUsd: sum((m) => m.priorityFeeUsd),
    tipsUsd: sum((m) => m.tipsUsd),
    outsideBand: p.filter((r) => r.metrics.outsideBand).length,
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
    g.feesUsd += r.metrics.feesUsd;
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

/** Data-derived advice. Every sentence quotes the numbers it is based on; no rule fires on fewer than 3 trades. */
export function advice(rows: TradeRow[]): string[] {
  const out: string[] = [];
  const p = priced(rows);
  if (p.length < 3) return out;
  const t = totals(rows);

  // 1) size vs pool liquidity
  const big = p.filter((r) => r.metrics.poolShare != null && r.metrics.poolShare >= 0.01);
  const small = p.filter((r) => r.metrics.poolShare != null && r.metrics.poolShare < 0.01);
  const vw = (xs: typeof p) => {
    const v = xs.reduce((a, r) => a + r.metrics.notionalUsd, 0);
    return v > 0 ? (xs.reduce((a, r) => a + r.metrics.costUsd, 0) / v) * 1e4 : 0;
  };
  if (big.length >= 2 && small.length >= 2) {
    const b = vw(big);
    const s = vw(small);
    if (b > 0 && b > s * 1.5 && b - s > 10) {
      const ratio = s > 0 ? `${(b / s).toFixed(1)}×` : "far";
      out.push(
        `Trades of ≥ 1% of the pool's liquidity cost you ${bps(b)} vs ${bps(s)} for smaller ones (${ratio} more, ${big.length} vs ${small.length} trades). Split large orders or route through deeper pools.`,
      );
    }
  }

  // 2) venue comparison
  const venues = groupBy(rows, (r) => r.swap.venue).filter((g) => g.n >= 3);
  if (venues.length >= 2) {
    const sorted = [...venues].sort((a, b) => b.vwBps - a.vwBps);
    const w = sorted[0];
    const be = sorted[sorted.length - 1];
    if (w.vwBps - be.vwBps > 20) {
      out.push(
        `${w.key} fills cost ${bps(w.vwBps)} on average vs ${bps(be.vwBps)} via ${be.key} (${w.n} vs ${be.n} trades). Compare quotes before using ${w.key}.`,
      );
    }
  }

  // 3) outside-band fills (sandwich / bad fill evidence)
  if (t.outsideBand > 0) {
    const ob = p.filter((r) => r.metrics.outsideBand);
    const cost = ob.reduce((a, r) => a + r.metrics.costUsd, 0);
    out.push(
      `${t.outsideBand} of ${t.priced} fills were worse than every market price in that minute, beyond normal fees (${usd(cost)} total cost). That pattern fits sandwiching, a stale quote or hidden app fees: lower your slippage tolerance, check your bot's fee, and use an MEV-protected send (e.g. Jito bundles).`,
    );
  }

  // 4) fees vs hidden cost
  if (t.feesUsd > 0 && t.volumeUsd > 0) {
    const feeBps = (t.feesUsd / t.volumeUsd) * 1e4;
    const prioTips = t.priorityFeeUsd + t.tipsUsd;
    if (feeBps >= 25 && prioTips > 0.5 * t.feesUsd) {
      out.push(
        `Priority fees and tips alone were ${usd(prioTips)} (${bps((prioTips / t.volumeUsd) * 1e4)} of volume). On trades this size, a lower priority fee setting would save more than it risks.`,
      );
    }
  }

  // 5) worst token
  const tokens = groupBy(rows, (r) => r.baseSymbol).filter((g) => g.n >= 2);
  if (tokens.length >= 2) {
    const wt = [...tokens].sort((a, b) => b.vwBps - a.vwBps)[0];
    if (wt.vwBps > 100 && wt.vwBps > t.vwBps * 1.5) {
      out.push(`${wt.key} is your most expensive token to trade: ${bps(wt.vwBps)} over ${wt.n} trades (${usd(wt.costUsd)}). Use limit orders or smaller size there.`);
    }
  }

  if (!out.length) {
    out.push(`No strong pattern: your volume-weighted execution cost is ${bps(t.vwBps)} over ${t.priced} priced trades.`);
  }
  return out;
}

function csvCell(v: unknown): string {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CSV_HEADER = [
  "signature", "time_utc", "status", "reason", "side", "base_symbol", "base_mint", "base_amount", "quote_symbol", "quote_mint",
  "quote_amount", "venue", "route", "fill_price_quote", "ref_price_quote", "ref_low", "ref_high", "ref_age_s", "method",
  "ref_pool", "cost_bps", "cost_bps_best", "cost_bps_worst", "notional_usd", "cost_usd", "outside_band", "fee_lamports",
  "priority_fee_lamports", "jito_tip_lamports", "other_transfer_lamports", "fees_usd", "pool_share", "solscan",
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
        r.swap.venue,
        r.swap.route.join("+"),
        r.o.fill,
        m?.ref ?? "",
        m?.refLow ?? "",
        m?.refHigh ?? "",
        r.refAgeSec ?? "",
        r.method ?? "",
        r.pool?.pool.address ?? "",
        m ? m.costBps.toFixed(2) : "",
        m ? m.costBpsBest.toFixed(2) : "",
        m ? m.costBpsWorst.toFixed(2) : "",
        m ? m.notionalUsd.toFixed(2) : "",
        m ? m.costUsd.toFixed(4) : "",
        m ? m.outsideBand : "",
        r.swap.feeLamports,
        r.swap.priorityFeeLamports,
        r.swap.jitoTipLamports,
        r.swap.otherTransferLamports,
        m ? m.feesUsd.toFixed(4) : "",
        m?.poolShare != null ? m.poolShare.toFixed(6) : "",
        `https://solscan.io/tx/${r.swap.signature}`,
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return lines.join("\n") + "\n";
}

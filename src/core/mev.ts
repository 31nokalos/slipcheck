// Tick-level checks from CoinGecko's pool trade feed (/onchain/networks/solana/pools/{pool}/trades, last 24 h,
// up to 300 trades): independent prints around a trade (own print removed) and a same-slot sandwich check.
// Pure: no network.

import { minuteOf } from "./pricing";

export interface PoolTrade {
  slot: number;
  time: number; // unix s
  tx: string;
  signer: string;
  fromMint: string;
  toMint: string;
  fromAmount: number;
  toAmount: number;
}

interface CgTradesResponse {
  data?: {
    attributes: {
      block_number: number;
      block_timestamp: string;
      tx_hash: string;
      tx_from_address: string;
      from_token_address: string;
      to_token_address: string;
      from_token_amount: string;
      to_token_amount: string;
    };
  }[];
}

export function parseTrades(json: unknown): PoolTrade[] {
  return ((json as CgTradesResponse)?.data ?? [])
    .map((d) => d.attributes)
    .map((a) => ({
      slot: a.block_number,
      time: Math.floor(Date.parse(a.block_timestamp) / 1000),
      tx: a.tx_hash,
      signer: a.tx_from_address,
      fromMint: a.from_token_address,
      toMint: a.to_token_address,
      fromAmount: Number(a.from_token_amount),
      toAmount: Number(a.to_token_amount),
    }))
    .filter((t) => Number.isFinite(t.time) && t.fromAmount > 0 && t.toAmount > 0);
}

/** Execution price of a pool trade in quote-per-base, from its amounts (fee-inclusive, same basis as our fills). */
export function tradePrice(t: PoolTrade, baseMint: string): number | null {
  if (t.fromMint === baseMint) return t.toAmount / t.fromAmount;
  if (t.toMint === baseMint) return t.fromAmount / t.toAmount;
  return null;
}

/** Whether the feed reaches back to time `t` (the feed is the most recent N trades). */
export function feedCovers(trades: PoolTrade[], t: number): boolean {
  if (!trades.length) return false;
  return Math.min(...trades.map((x) => x.time)) <= minuteOf(t);
}

/** Prices of all OTHER trades in the trade's minute (own transaction removed). */
export function otherPrintsInMinute(trades: PoolTrade[], baseMint: string, t: number, ownTx: string): number[] {
  const m = minuteOf(t);
  const out: number[] = [];
  for (const x of trades) {
    if (x.tx === ownTx || x.time < m || x.time >= m + 60) continue;
    const p = tradePrice(x, baseMint);
    if (p != null && p > 0) out.push(p);
  }
  return out;
}

export type SandwichStatus = "sandwiched" | "same-slot-pattern" | "none-found" | "not-checked";

export interface SandwichResult {
  status: SandwichStatus;
  attacker?: string;
  frontTx?: string;
  backTx?: string;
  note?: string;
}

/**
 * Same-slot sandwich check. A sandwich needs, in the victim's slot and pool, one address that trades in the
 * victim's direction (front-run) and against it (back-run). With the block's signature order we also require
 * front < victim < back; without it the pattern is only reported as "same-slot-pattern".
 */
export function sandwichCheck(
  trades: PoolTrade[],
  victim: { tx: string; slot: number; wallet: string; baseMint: string; side: "buy" | "sell" },
  blockOrder?: string[] | null,
): SandwichResult {
  const dir = (t: PoolTrade): "buy" | "sell" | null => (t.toMint === victim.baseMint ? "buy" : t.fromMint === victim.baseMint ? "sell" : null);
  const same = trades.filter((t) => t.slot === victim.slot && t.tx !== victim.tx && t.signer !== victim.wallet);
  const bySigner = new Map<string, PoolTrade[]>();
  for (const t of same) bySigner.set(t.signer, [...(bySigner.get(t.signer) ?? []), t]);
  const idx = blockOrder ? new Map(blockOrder.map((s, i) => [s, i])) : null;
  const vIdx = idx?.get(victim.tx);
  let pattern: SandwichResult | null = null;
  for (const [signer, ts] of bySigner) {
    const fronts = ts.filter((t) => dir(t) === victim.side);
    const backs = ts.filter((t) => dir(t) && dir(t) !== victim.side);
    if (!fronts.length || !backs.length) continue;
    if (idx && vIdx != null) {
      const f = fronts.find((t) => (idx.get(t.tx) ?? Infinity) < vIdx);
      const b = backs.find((t) => (idx.get(t.tx) ?? -Infinity) > vIdx);
      if (f && b) return { status: "sandwiched", attacker: signer, frontTx: f.tx, backTx: b.tx };
    } else {
      pattern ??= { status: "same-slot-pattern", attacker: signer, frontTx: fronts[0].tx, backTx: backs[0].tx, note: "block order not verified" };
    }
  }
  return pattern ?? { status: "none-found" };
}

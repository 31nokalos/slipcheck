import { describe, expect, it } from "vitest";
import { advice, median, groupBy, shareBucket, sizeBucket, toCsv, totals, worst, CSV_HEADER, type TradeRow } from "../src/core/report";
import { computeMetrics, orient, type Reference } from "../src/core/pricing";
import { SOL_MINT, USDC_MINT } from "../src/core/programs";
import type { Swap } from "../src/core/extract";

const TOKEN = "5xpFkGq6bQ7YdBu55UNcqv75XUH3KMA5FqqtMgSupump";
let n = 0;
function row(opts: { usdcPaid: number; tokens: number; ref: number; venue?: string; reserve?: number | null; status?: TradeRow["status"]; band?: [number, number] }): TradeRow {
  const swap: Swap = {
    signature: `sig${++n}`,
    slot: 1,
    blockTime: 1_796_000_000 + n * 60,
    wallet: "W",
    sold: { mint: USDC_MINT, raw: "0", decimals: 6, amount: opts.usdcPaid },
    bought: { mint: TOKEN, raw: "0", decimals: 6, amount: opts.tokens },
    feeLamports: 10000,
    baseFeeLamports: 5000,
    priorityFeeLamports: 5000,
    jitoTipLamports: 0,
    walletSold: { mint: USDC_MINT, raw: "0", decimals: 6, amount: opts.usdcPaid },
    walletBought: { mint: TOKEN, raw: "0", decimals: 6, amount: opts.tokens },
    outsideFees: [],
    accounts: [],
    rentDepositLamports: 0,
    venue: opts.venue ?? "Jupiter",
    route: [],
    via: [],
    programs: [],
    feePayerIsWallet: true,
  };
  const o = orient(swap);
  const r: TradeRow = { swap, o, baseSymbol: "TKN", quoteSymbol: "USDC", status: opts.status ?? "priced" };
  if (r.status === "priced") {
    const [low, high] = opts.band ?? [opts.ref, opts.ref];
    const ref: Reference = { price: opts.ref, low, high, candleTs: 0, ageSec: 10, hasTradeMinute: true, bandSource: "candle" };
    r.metrics = computeMetrics({ o, ref, quoteUsd: 1, solUsd: 100, swap, poolReserveUsd: opts.reserve === undefined ? 1e6 : opts.reserve });
  } else r.reason = "test";
  return r;
}

describe("totals", () => {
  it("sums only priced trades; volume-weighted bps = total cost / total volume", () => {
    const rows = [
      row({ usdcPaid: 101, tokens: 100, ref: 1 }), // $100 notional, $1 cost (100 bps)
      row({ usdcPaid: 1030, tokens: 1000, ref: 1 }), // $1000 notional, $30 cost (300 bps)
      row({ usdcPaid: 999, tokens: 1, ref: 1, status: "unpriced" }),
      row({ usdcPaid: 5, tokens: 1, ref: 1, status: "pending" }),
    ];
    const t = totals(rows);
    expect(t.priced).toBe(2);
    expect(t.unpriced).toBe(1);
    expect(t.pending).toBe(1);
    expect(t.volumeUsd).toBeCloseTo(1100, 9);
    expect(t.costUsd).toBeCloseTo(31, 9);
    expect(t.vwBps).toBeCloseTo((31 / 1100) * 1e4, 9);
    expect(t.feesUsd).toBeCloseTo(2 * 10000e-9 * 100, 12);
  });
  it("empty input", () => {
    expect(totals([])).toMatchObject({ priced: 0, volumeUsd: 0, costUsd: 0, vwBps: 0 });
  });
});

describe("median", () => {
  it("odd, even, empty", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBe(0);
  });
  it("totals.medianBps ignores unpriced trades", () => {
    const rows = [row({ usdcPaid: 101, tokens: 100, ref: 1 }), row({ usdcPaid: 103, tokens: 100, ref: 1 }), row({ usdcPaid: 150, tokens: 100, ref: 1 }), row({ usdcPaid: 1, tokens: 1, ref: 1, status: "unpriced" })];
    expect(totals(rows).medianBps).toBeCloseTo(300, 9);
  });
});

describe("buckets", () => {
  it("size buckets", () => {
    expect(sizeBucket(99.99)).toBe("< $100");
    expect(sizeBucket(100)).toBe("$100 – $1k");
    expect(sizeBucket(9999)).toBe("$1k – $10k");
    expect(sizeBucket(10000)).toBe("≥ $10k");
  });
  it("pool-share buckets", () => {
    expect(shareBucket(null)).toBe("pool size unknown");
    expect(shareBucket(0.0009)).toBe("< 0.1% of pool");
    expect(shareBucket(0.001)).toBe("0.1% – 1% of pool");
    expect(shareBucket(0.01)).toBe("≥ 1% of pool");
  });
});

describe("groupBy / worst", () => {
  it("groups by venue with volume-weighted bps, sorted by cost", () => {
    const rows = [
      row({ usdcPaid: 101, tokens: 100, ref: 1, venue: "A" }),
      row({ usdcPaid: 102, tokens: 100, ref: 1, venue: "A" }),
      row({ usdcPaid: 1010, tokens: 1000, ref: 1, venue: "B" }),
    ];
    const g = groupBy(rows, (r) => r.swap.venue);
    expect(g.map((x) => x.key)).toEqual(["B", "A"]);
    expect(g[1].vwBps).toBeCloseTo((3 / 200) * 1e4, 9);
  });
  it("worst lists only positive-cost trades, highest USD cost first", () => {
    const rows = [row({ usdcPaid: 99, tokens: 100, ref: 1 }), row({ usdcPaid: 150, tokens: 100, ref: 1 }), row({ usdcPaid: 110, tokens: 100, ref: 1 })];
    const w = worst(rows, 5);
    expect(w.map((r) => r.metrics.costUsd.toFixed(2))).toEqual(["50.00", "10.00"]);
  });
});

describe("advice", () => {
  it("flags large-vs-pool trades costing more, with the numbers, only with >= 5 trades per group", () => {
    const big = () => [
      row({ usdcPaid: 1050, tokens: 1000, ref: 1, reserve: 50_000 }), // 2% of pool, 500 bps
      row({ usdcPaid: 1040, tokens: 1000, ref: 1, reserve: 50_000 }), // 400 bps
    ];
    const small = () => [row({ usdcPaid: 101, tokens: 100, ref: 1, reserve: 1e6 }), row({ usdcPaid: 101, tokens: 100, ref: 1, reserve: 1e6 })];
    // 2 vs 2 trades: too few, no size advice
    expect(advice([...big(), ...small()]).join(" ")).not.toMatch(/pool's liquidity/);
    // 6 vs 6 trades
    const rows = [...big(), ...big(), ...big(), ...small(), ...small(), ...small()];
    const a = advice(rows).find((x) => /pool's liquidity/.test(x))!;
    expect(a).toMatch(/measured against today's pool liquidity\) cost you 450 bps vs 100 bps/);
    expect(a).toMatch(/4\.5×/);
    expect(a).toMatch(/6 vs 6 trades/);
  });
  it("reports fills worse than all other prints without calling them MEV", () => {
    const rows = [
      row({ usdcPaid: 110, tokens: 100, ref: 1, band: [0.99, 1.01] }),
      row({ usdcPaid: 100, tokens: 100, ref: 1, band: [0.99, 1.01] }),
      row({ usdcPaid: 100.5, tokens: 100, ref: 1, band: [0.99, 1.01] }),
    ];
    const text = advice(rows).join(" ");
    expect(text).toMatch(/1 of 3 fills were worse than all other market prints/);
    expect(text).not.toMatch(/sandwich/i);
  });
  it("sandwich advice only when the same-slot check found one", () => {
    const rows = [row({ usdcPaid: 105, tokens: 100, ref: 1 }), row({ usdcPaid: 100, tokens: 100, ref: 1 }), row({ usdcPaid: 100, tokens: 100, ref: 1 })];
    rows[0].mev = { status: "sandwiched", attacker: "X", frontTx: "f", backTx: "b" };
    rows[1].mev = { status: "none-found" };
    expect(advice(rows)[0]).toMatch(/^1 trade\(s\) were sandwiched/);
    const t = totals(rows);
    expect([t.sandwiched, t.sandwichChecked]).toEqual([1, 2]);
  });
  it("excluded trades are counted with notional and worst case", () => {
    const ok = row({ usdcPaid: 101, tokens: 100, ref: 1, band: [0.99, 1.01] });
    const ex = row({ usdcPaid: 150, tokens: 100, ref: 1 });
    ex.excludedMetrics = ex.metrics;
    ex.metrics = undefined;
    ex.status = "unpriced";
    const t = totals([ok, ex]);
    expect(t.priced).toBe(1);
    expect(t.excluded).toBe(1);
    expect(t.excludedNotionalUsd).toBeCloseTo(100, 9);
    expect(t.excludedCostUsd).toBeCloseTo(50, 9);
    expect(t.worstInclExcludedUsd).toBeCloseTo(ok.metrics!.costUsdWorst + 50, 9);
    expect(t.costUsd).toBeCloseTo(1, 9); // totals stay clean
  });
  it("says nothing on fewer than 3 priced trades", () => {
    expect(advice([row({ usdcPaid: 200, tokens: 100, ref: 1 })])).toEqual([]);
  });
});

describe("CSV", () => {
  it("has a header and one line per trade, unpriced trades included with empty metrics", () => {
    const rows = [row({ usdcPaid: 101, tokens: 100, ref: 1 }), row({ usdcPaid: 1, tokens: 1, ref: 1, status: "unpriced" })];
    const lines = toCsv(rows).trim().split("\n");
    expect(lines.length).toBe(3);
    expect(lines[0].split(",")).toEqual(CSV_HEADER);
    const first = lines[1].split(",");
    expect(first[CSV_HEADER.indexOf("cost_bps")]).toBe("100.00");
    expect(first[CSV_HEADER.indexOf("solscan")]).toMatch(/^https:\/\/solscan\.io\/tx\//);
    const second = lines[2].split(",");
    expect(second[CSV_HEADER.indexOf("status")]).toBe("unpriced");
    expect(second[CSV_HEADER.indexOf("cost_usd")]).toBe("");
  });
  it("escapes commas and quotes", () => {
    const r = row({ usdcPaid: 1, tokens: 1, ref: 1, status: "unpriced" });
    r.reason = 'a, "b"';
    expect(toCsv([r])).toContain('"a, ""b"""');
  });
});

it("SOL constant sanity", () => {
  expect(SOL_MINT).toBe("So11111111111111111111111111111111111111112");
});

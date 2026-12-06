import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  choosePool,
  computeMetrics,
  crossReference,
  feeAllowanceBps,
  minuteVolatility,
  implausible,
  distanceOutsideBandBps,
  minuteOf,
  orient,
  referenceAt,
  snapBefore,
  uncovered,
  type Candle,
  type PoolInfo,
  type Reference,
} from "../src/core/pricing";
import { parseInfo, parseOhlcv, parsePools } from "../src/core/coingecko";
import { SOL_MINT, USDC_MINT, USDT_MINT } from "../src/core/programs";
import type { Leg } from "../src/core/extract";

const load = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url), "utf8"));
const leg = (mint: string, amount: number, decimals = 6): Leg => ({ mint, amount, decimals, raw: String(Math.round(amount * 10 ** decimals)) });
const TOKEN = "5xpFkGq6bQ7YdBu55UNcqv75XUH3KMA5FqqtMgSupump";
const noFees = { baseFeeLamports: 0, priorityFeeLamports: 0, jitoTipLamports: 0 };

describe("orient", () => {
  it("SOL -> token is a BUY of the token priced in SOL", () => {
    const o = orient({ sold: leg(SOL_MINT, 0.0464, 9), bought: leg(TOKEN, 19750.766893) });
    expect(o.side).toBe("buy");
    expect(o.base.mint).toBe(TOKEN);
    expect(o.quote.mint).toBe(SOL_MINT);
    expect(o.fill).toBeCloseTo(0.0464 / 19750.766893, 15);
  });
  it("SOL -> USDC is a SELL of SOL priced in USDC (USDC outranks SOL as quote)", () => {
    const o = orient({ sold: leg(SOL_MINT, 23.880601561, 9), bought: leg(USDC_MINT, 1435.984662) });
    expect(o.side).toBe("sell");
    expect(o.base.mint).toBe(SOL_MINT);
    expect(o.fill).toBeCloseTo(1435.984662 / 23.880601561, 10);
  });
  it("USDT -> USDC: USDC is the quote", () => {
    const o = orient({ sold: leg(USDT_MINT, 100), bought: leg(USDC_MINT, 99.9) });
    expect(o.quote.mint).toBe(USDC_MINT);
    expect(o.side).toBe("sell");
  });
  it("token -> token: the sold token is the quote", () => {
    const o = orient({ sold: leg(TOKEN, 72382.445489), bought: leg("4nudep46jxo3zfFX17dtVGDSrw2PGGHuVioxXLbypump", 38287.533782) });
    expect(o.side).toBe("buy");
    expect(o.quote.mint).toBe(TOKEN);
  });
});

describe("parsePools + choosePool on a real CoinGecko response (SOL pools)", () => {
  const { pools, tokens } = parsePools(load("cg-pools-sol"));
  it("parses pools and included token symbols", () => {
    expect(pools.length).toBe(20);
    expect(tokens.find((t) => t.address === USDC_MINT)?.symbol).toBe("USDC");
    const czfq = pools.find((p) => p.address === "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE")!;
    expect(czfq.baseMint).toBe(SOL_MINT);
    expect(czfq.quoteMint).toBe(USDC_MINT);
    expect(czfq.dex).toBe("orca");
  });
  it("picks the deep SOL/USDC pool and skips zero-liquidity wash-traded pools", () => {
    const t = Date.parse("2026-12-06T12:00:00Z") / 1000;
    const c = choosePool(pools, SOL_MINT, USDC_MINT, t)!;
    expect(c.pool.address).toBe("Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE");
    expect(c.direct).toBe(true);
    expect(c.baseSide).toBe("base");
    // without a quote preference the highest-volume pool with liquidity wins (FEPE/SOL has $0 reserve)
    const any = choosePool(pools, SOL_MINT, null, t)!;
    expect(any.pool.reserveUsd).toBeGreaterThanOrEqual(1000);
    expect(any.pool.name).not.toMatch(/FEPE/);
  });
  it("never uses a pool created after the trade", () => {
    const t = Date.parse("2026-12-05T13:00:00Z") / 1000;
    for (const p of pools) {
      const c = choosePool([p], SOL_MINT, null, t);
      if (c) expect(c.pool.createdAt! <= t).toBe(true);
    }
  });
});

describe("choosePool rules", () => {
  const base: Omit<PoolInfo, "address" | "quoteMint" | "volume24hUsd" | "reserveUsd"> = { name: "", dex: "x", baseMint: TOKEN, createdAt: 0 };
  it("prefers a direct pool if it has >= 10% of the best volume, else the best pool via cross-rate", () => {
    const pools: PoolInfo[] = [
      { ...base, address: "A", quoteMint: USDC_MINT, volume24hUsd: 1_000_000, reserveUsd: 500_000 },
      { ...base, address: "B", quoteMint: SOL_MINT, volume24hUsd: 150_000, reserveUsd: 100_000 },
    ];
    expect(choosePool(pools, TOKEN, SOL_MINT, 10)!.pool.address).toBe("B");
    expect(choosePool(pools, TOKEN, SOL_MINT, 10)!.direct).toBe(true);
    pools[1].volume24hUsd = 50_000;
    const c = choosePool(pools, TOKEN, SOL_MINT, 10)!;
    expect(c.pool.address).toBe("A");
    expect(c.direct).toBe(false);
  });
  it("rejects pools under $1k liquidity and returns null if nothing is left", () => {
    expect(choosePool([{ ...base, address: "A", quoteMint: SOL_MINT, volume24hUsd: 1e9, reserveUsd: 999 }], TOKEN, SOL_MINT, 10)).toBeNull();
  });
  it("token on the quote side of the pool is detected", () => {
    const c = choosePool([{ ...base, address: "A", baseMint: SOL_MINT, quoteMint: TOKEN, volume24hUsd: 1, reserveUsd: 5000 }], TOKEN, SOL_MINT, 10)!;
    expect(c.baseSide).toBe("quote");
    expect(c.direct).toBe(true);
  });
});

describe("referenceAt (arrival price) on real CoinGecko minute candles", () => {
  const candles = parseOhlcv(load("cg-ohlcv-sol-usdc"));
  it("parses candles", () => {
    expect(candles.length).toBe(30);
    expect(candles[0][0]).toBe(1796557800);
  });
  it("uses the close of the previous minute and the trade minute's low/high as band", () => {
    // Trade at 1796557770 (minute 1796557740). Arrival candle = 1796557680 (close 60.11233758356789).
    const r = referenceAt(candles, 1796557770)!;
    expect(r.candleTs).toBe(1796557680);
    expect(r.price).toBeCloseTo(60.11233758356789, 12);
    expect(r.ageSec).toBe(1796557770 - 1796557740);
    // trade minute 1796557740: high 60.17861231967029, low 60.1105349134534
    expect(r.low).toBeCloseTo(60.1105349134534, 12);
    expect(r.high).toBeCloseTo(60.17861231967029, 12);
    expect(r.hasTradeMinute).toBe(true);
  });
  it("returns null when no candle precedes the trade", () => {
    const oldest = Math.min(...candles.map((c) => c[0]));
    expect(referenceAt(candles, oldest + 5)).toBeNull();
  });
  it("without any history for a volatility estimate, the band stays at the reference", () => {
    const cs: Candle[] = [[600, 1, 1.2, 0.9, 1.1, 5]];
    const r = referenceAt(cs, 725)!; // minute 720, arrival 600 (gap at 660)
    expect(r).toMatchObject({ price: 1.1, low: 1.1, high: 1.1, hasTradeMinute: false, ageSec: 725 - 660, bandSource: "age-widened" });
  });
  it("without a trade-minute print the band widens with the reference age (typical 1-min move × sqrt(minutes))", () => {
    // closes alternate ±1% -> |log return| ≈ 0.00995 each, sigma = 1.4826 × 0.00995
    const cs: Candle[] = [];
    for (let i = 0; i < 20; i++) cs.push([i * 60, 1, 1, 1, i % 2 ? 1.01 : 1, 1]);
    const sigma = 1.4826 * Math.log(1.01);
    expect(minuteVolatility(cs, 20 * 60)).toBeCloseTo(sigma, 9);
    // trade 4 minutes after the arrival candle opened (arrival = candle 19 at 1140, trade at 1380)
    const r = referenceAt(cs, 1380)!;
    expect(r.candleTs).toBe(1140);
    const w = sigma * Math.sqrt(4);
    expect(r.low).toBeCloseTo(1.01 * (1 - w), 9);
    expect(r.high).toBeCloseTo(1.01 * (1 + w), 9);
    expect(r.hasTradeMinute).toBe(false);
  });
});

describe("crossReference", () => {
  it("divides USD prices and widens the band consistently", () => {
    const b: Reference = { price: 2, candleTs: 0, ageSec: 10, low: 1.9, high: 2.1, hasTradeMinute: true, bandSource: "candle" };
    const q: Reference = { price: 0.5, candleTs: 60, ageSec: 30, low: 0.49, high: 0.51, hasTradeMinute: true, bandSource: "candle" };
    const x = crossReference(b, q);
    expect(x.price).toBeCloseTo(4, 12);
    expect(x.low).toBeCloseTo(1.9 / 0.51, 12);
    expect(x.high).toBeCloseTo(2.1 / 0.49, 12);
    expect(x.ageSec).toBe(30);
  });
});

describe("computeMetrics: hand-computed examples", () => {
  const ref = (price: number, low = price, high = price): Reference => ({ price, low, high, candleTs: 0, ageSec: 20, hasTradeMinute: true, bandSource: "candle" });

  it("buy: paid 1% above the reference = +100 bps", () => {
    // buy 1000 TOKEN for 10.1 SOL; reference 0.01 SOL/TOKEN; SOL = $200
    const o = orient({ sold: leg(SOL_MINT, 10.1, 9), bought: leg(TOKEN, 1000) });
    const m = computeMetrics({ o, ref: ref(0.01), quoteUsd: 200, solUsd: 200, swap: noFees, poolReserveUsd: 200_000 });
    expect(m.costBps).toBeCloseTo(100, 9);
    expect(m.notionalUsd).toBeCloseTo(2000, 9); // 1000 * 0.01 SOL * $200
    expect(m.costUsd).toBeCloseTo(20, 9); // 0.1 SOL * $200
    expect(m.poolShare).toBeCloseTo(0.01, 12);
    expect(m.expectedImpactBps).toBeCloseTo(200, 9);
  });

  it("sell: received 2% below the reference = +200 bps; better than reference is negative", () => {
    // sell 10 SOL for 1960 USDC with reference 200 USDC/SOL
    const o = orient({ sold: leg(SOL_MINT, 10, 9), bought: leg(USDC_MINT, 1960) });
    const m = computeMetrics({ o, ref: ref(200), quoteUsd: 1, solUsd: 200, swap: noFees, poolReserveUsd: null });
    expect(m.costBps).toBeCloseTo(200, 9);
    expect(m.costUsd).toBeCloseTo(40, 9);
    const o2 = orient({ sold: leg(SOL_MINT, 10, 9), bought: leg(USDC_MINT, 2010) });
    const m2 = computeMetrics({ o: o2, ref: ref(200), quoteUsd: 1, solUsd: 200, swap: noFees, poolReserveUsd: null });
    expect(m2.costBps).toBeCloseTo(-50, 9);
    expect(m2.costUsd).toBeCloseTo(-10, 9);
    expect(m2.poolShare).toBeNull();
  });

  it("band: best/worst cost from the band edges and outside-band flag", () => {
    // buy at fill 1.05; reference 1.00 with band [0.98, 1.02] -> worse than every print => outside band
    const o = orient({ sold: leg(USDC_MINT, 105), bought: leg(TOKEN, 100) });
    const m = computeMetrics({ o, ref: ref(1, 0.98, 1.02), quoteUsd: 1, solUsd: 100, swap: noFees, poolReserveUsd: 1e6 });
    expect(m.costBps).toBeCloseTo(500, 9);
    expect(m.costBpsBest).toBeCloseTo((1.05 / 1.02 - 1) * 1e4, 9);
    expect(m.costBpsWorst).toBeCloseTo((1.05 / 0.98 - 1) * 1e4, 9);
    expect(m.costUsdBest).toBeCloseTo(105 - 102, 9);
    expect(m.costUsdWorst).toBeCloseTo(105 - 98, 9);
    expect(m.outsideBand).toBe(true);
    // a fill inside the band is not flagged
    const o2 = orient({ sold: leg(USDC_MINT, 101), bought: leg(TOKEN, 100) });
    expect(computeMetrics({ o: o2, ref: ref(1, 0.98, 1.02), quoteUsd: 1, solUsd: 100, swap: noFees, poolReserveUsd: 1e6 }).outsideBand).toBe(false);
  });

  it("outside-band needs a trade-minute candle and must exceed the fee allowance", () => {
    const o = orient({ sold: leg(USDC_MINT, 101), bought: leg(TOKEN, 100) }); // fill 1.01
    const noMinute: Reference = { price: 1, low: 1, high: 1, candleTs: 0, ageSec: 30, hasTradeMinute: false, bandSource: "age-widened" };
    const m1 = computeMetrics({ o, ref: noMinute, quoteUsd: 1, solUsd: 1, swap: noFees, poolReserveUsd: null, allowanceBps: 0 });
    expect(m1.beyondBandBps).toBeCloseTo(100, 9);
    expect(m1.outsideBand).toBe(false); // no candle for the trade's minute => no evidence
    const withMinute: Reference = { ...noMinute, hasTradeMinute: true, bandSource: "candle" };
    expect(computeMetrics({ o, ref: withMinute, quoteUsd: 1, solUsd: 1, swap: noFees, poolReserveUsd: null, allowanceBps: 50 }).outsideBand).toBe(true);
    expect(computeMetrics({ o, ref: withMinute, quoteUsd: 1, solUsd: 1, swap: noFees, poolReserveUsd: null, allowanceBps: 130 }).outsideBand).toBe(false);
  });

  it("fee allowance: Pump.fun bonding curve fees are excluded from CoinGecko prices", () => {
    expect(feeAllowanceBps(["Pump.fun"])).toBe(130);
    expect(feeAllowanceBps(["PumpSwap", "Raydium AMM"])).toBe(50);
  });

  it("fees in USD from lamports", () => {
    const o = orient({ sold: leg(SOL_MINT, 1, 9), bought: leg(TOKEN, 100) });
    const m = computeMetrics({
      o,
      ref: ref(0.01),
      quoteUsd: 150,
      solUsd: 150,
      swap: { baseFeeLamports: 5000, priorityFeeLamports: 15346, jitoTipLamports: 100000, outsideFees: [leg(SOL_MINT, 0.001, 9)] },
      poolReserveUsd: null,
    });
    expect(m.networkFeeUsd).toBeCloseTo(5000e-9 * 150, 12);
    expect(m.priorityFeeUsd).toBeCloseTo(15346e-9 * 150, 12);
    expect(m.tipsUsd).toBeCloseTo(100_000e-9 * 150, 12);
    expect(m.feesUsd).toBeCloseTo(120_346e-9 * 150, 12);
    expect(m.outsideFeeUsd).toBeCloseTo(0.001 * 150, 12);
  });

  it("fees are unknown (null), not $0, when there is no SOL price", () => {
    const o = orient({ sold: leg(USDC_MINT, 10), bought: leg(TOKEN, 100) });
    const m = computeMetrics({ o, ref: ref(0.1), quoteUsd: 1, solUsd: null, swap: { ...noFees, baseFeeLamports: 5000, outsideFees: [leg(SOL_MINT, 0.001, 9)] }, poolReserveUsd: null });
    expect(m.feesUsd).toBeNull();
    expect(m.networkFeeUsd).toBeNull();
    expect(m.outsideFeeUsd).toBeNull();
    expect(m.allInCostUsd).toBeNull();
  });

  it("outside-pool fees in the base or quote token are valued at the reference", () => {
    // buy 100 TOKEN for 10.02 USDC at ref 0.1; fee 0.02 USDC (quote) + 1 TOKEN (base)
    const o = orient({ sold: leg(USDC_MINT, 10), bought: leg(TOKEN, 100) });
    const m = computeMetrics({ o, ref: ref(0.1), quoteUsd: 1, solUsd: 100, swap: { ...noFees, outsideFees: [leg(USDC_MINT, 0.02), leg(TOKEN, 1)] }, poolReserveUsd: null });
    expect(m.outsideFeeUsd).toBeCloseTo(0.02 + 0.1, 12);
    expect(m.allInCostUsd).toBeCloseTo(m.costUsd + 0.12, 12);
  });

  it("real fixture: Orca SOL -> USDC fill vs a CoinGecko arrival candle", () => {
    // Fill: 1435.984662 USDC / 23.880601561 SOL = 60.13181… USDC per SOL.
    const o = orient({ sold: leg(SOL_MINT, 23.880601561, 9), bought: leg(USDC_MINT, 1435.984662) });
    const fill = 1435.984662 / 23.880601561;
    const r = ref(60.2);
    const m = computeMetrics({ o, ref: r, quoteUsd: 1, solUsd: 60.2, swap: noFees, poolReserveUsd: null });
    expect(m.costBps).toBeCloseTo(((60.2 - fill) / 60.2) * 1e4, 9);
    expect(m.costUsd).toBeCloseTo(23.880601561 * 60.2 - 1435.984662, 9);
  });
});

describe("implausible fills", () => {
  it("distance outside band on either side", () => {
    expect(distanceOutsideBandBps(1, 0.9, 1.1)).toBe(0);
    expect(distanceOutsideBandBps(1.21, 1, 1.1)).toBeCloseTo(1000, 9);
    expect(distanceOutsideBandBps(0.5, 1, 1.1)).toBeCloseTo(5000, 9);
  });
  it("a fill at half the market price (lending borrow misread as a sale) is excluded", () => {
    expect(implausible(0.0997657, { low: 0.2065, high: 0.2069 })).toBe(true);
    expect(implausible(0.2068, { low: 0.2065, high: 0.2069 })).toBe(false);
    expect(implausible(1.24, { low: 1, high: 1 })).toBe(false);
  });
});

describe("fetch planning", () => {
  it("uncovered: a trade is covered when a complete window starts before its minute and reaches it", () => {
    const t1 = 1_000_030; // minute 999_960 + 70? -> minuteOf
    const m1 = minuteOf(t1);
    expect(uncovered([t1], [])).toEqual([t1]);
    expect(uncovered([t1], [{ from: m1 - 60, to: m1 }])).toEqual([]);
    expect(uncovered([t1], [{ from: m1, to: m1 + 600 }])).toEqual([t1]); // arrival candle could be older than window
    expect(uncovered([t1], [{ from: -Infinity, to: m1 - 60 }])).toEqual([t1]); // window ends before the trade minute
  });
  it("snapBefore rounds up to 10 minutes but never past the current minute", () => {
    expect(snapBefore(1_000_000, 2_000_000)).toBe(1_000_200);
    expect(snapBefore(1_000_000, 1_000_100)).toBe(minuteOf(1_000_100));
    expect(snapBefore(1_000_200 - 61, 2_000_000) % 600).toBe(0);
  });
});

describe("parseInfo (CoinGecko token info)", () => {
  it("reads risk fields", () => {
    const r = parseInfo(load("cg-info-token"));
    expect(r.mintAuthority === null || typeof r.mintAuthority === "boolean").toBe(true);
    expect(r.gtScore === null || (r.gtScore >= 0 && r.gtScore <= 100)).toBe(true);
  });
  it("handles a missing body", () => {
    expect(parseInfo({})).toEqual({ gtScore: null, mintAuthority: null, freezeAuthority: null, honeypot: null, top10HoldersPct: null, holders: null, verified: null });
  });
});

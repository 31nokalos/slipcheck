// Own-print exclusion and same-slot sandwich check, on the reviewed PERPSPAD trade (real CoinGecko data).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { extractSwap, type ParsedTx } from "../src/core/extract";
import { computeMetrics, orient, referenceAt } from "../src/core/pricing";
import { parseOhlcv } from "../src/core/coingecko";
import { feedCovers, otherPrintsInMinute, parseTrades, sandwichCheck, tradePrice, type PoolTrade } from "../src/core/mev";
import { SOL_MINT } from "../src/core/programs";

const load = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url), "utf8"));
const WALLET = "C9Qy5tGiVrSx5pX2VYctJgYgCUxPru71m561USh64h1c";
const PERPS = "PerPsCe2SJ7Q25CN4R5TTX4fmBdmknE2hQmqCt96fHL";
const POOL = "84uf4YpzybB4vm8RsermBFqjGxThAETpyMbp5HvkVRJQ";
const SIG = "H43W3izwzoU9cCGKibQYNFRLFfueEsBRiAuNpZg9JM8P56rS9xWJdu1qy2qU7j6NUjUxB4R9DUvHg4oZbSpYRN2";

describe("PERPSPAD H43W…: the wallet's own print must not decide the band", () => {
  const r = extractSwap(load("jupiter-damm-v2-buy-platform-fee") as ParsedTx, WALLET);
  if (r.status !== "swap") throw new Error("expected swap");
  const swap = r.swap;
  const o = orient(swap);
  const candles = parseOhlcv(load("cg-ohlcv-perpspad"));
  const trades = parseTrades(load("cg-trades-perpspad"));
  const noFees = { baseFeeLamports: 0, priorityFeeLamports: 0, jitoTipLamports: 0 };

  it("the trade-minute candle (12:08, volume 0.3992 SOL) is exactly this trade", () => {
    const m = Math.floor(swap.blockTime / 60) * 60;
    const c = candles.find((x) => x[0] === m)!;
    expect(c[5]).toBeCloseTo(0.3992, 9);
    expect(swap.sold.amount).toBeCloseTo(0.3992, 12); // pool-side leg
    expect(swap.accounts).toContain(POOL);
  });

  it("old behaviour (own print inside the band) wrongly flags the fill", () => {
    const ref = referenceAt(candles, swap.blockTime, -Infinity, { ownPrintInCandle: false })!;
    const m = computeMetrics({ o, ref, quoteUsd: 60, solUsd: 60, swap: noFees, poolReserveUsd: null, allowanceBps: 50 });
    expect(m.beyondBandBps).toBeGreaterThan(50); // ~101 bps = the DAMM v2 1% pool fee CoinGecko's print excludes
    expect(m.outsideBand).toBe(true);
  });

  it("own print excluded: no independent print in that minute -> age-widened band, not flagged", () => {
    const ref = referenceAt(candles, swap.blockTime, -Infinity, { ownPrintInCandle: true })!;
    expect(ref.bandSource).toBe("age-widened");
    expect(ref.hasTradeMinute).toBe(false);
    expect(ref.price).toBeCloseTo(4.274097528564659e-6, 18); // arrival close (12:06 candle)
    expect(ref.low).toBeLessThanOrEqual(ref.price);
    expect(ref.high).toBeGreaterThanOrEqual(ref.price);
    const m = computeMetrics({ o, ref, quoteUsd: 60, solUsd: 60, swap: noFees, poolReserveUsd: null, allowanceBps: 50 });
    expect(m.outsideBand).toBe(false);
    // the cost itself is unchanged: pool-side fill 0.3992 / 92362.653524 vs arrival 4.2741e-6 ≈ +112 bps
    expect(m.costBps).toBeCloseTo((0.3992 / 92362.653524 / 4.274097528564659e-6 - 1) * 1e4, 6);
  });

  it("CoinGecko's trade feed covers the trade, has no OTHER print in its minute, and matches our pool-side fill", () => {
    expect(feedCovers(trades, swap.blockTime)).toBe(true);
    expect(otherPrintsInMinute(trades, PERPS, swap.blockTime, SIG)).toEqual([]);
    const own = trades.find((t) => t.tx === SIG)!;
    expect(tradePrice(own, PERPS)).toBeCloseTo(o.fill, 15);
    const ref = referenceAt(candles, swap.blockTime, -Infinity, { otherPrints: [] })!;
    expect(ref.bandSource).toBe("age-widened");
  });

  it("same-slot sandwich check on the real feed finds nothing", () => {
    const res = sandwichCheck(trades, { tx: SIG, slot: swap.slot, wallet: WALLET, baseMint: PERPS, side: o.side });
    expect(res.status).toBe("none-found");
  });
});

describe("sandwichCheck logic", () => {
  const t = (tx: string, signer: string, buy: boolean, slot = 100): PoolTrade => ({
    slot,
    time: 1000,
    tx,
    signer,
    fromMint: buy ? SOL_MINT : "TKN",
    toMint: buy ? "TKN" : SOL_MINT,
    fromAmount: 1,
    toAmount: 1,
  });
  const victim = { tx: "V", slot: 100, wallet: "W", baseMint: "TKN", side: "buy" as const };
  const trades = [t("F", "X", true), t("V", "W", true), t("B", "X", false), t("Z", "Y", true)];

  it("same signer buys and sells in the victim's slot -> pattern (order unknown)", () => {
    expect(sandwichCheck(trades, victim)).toMatchObject({ status: "same-slot-pattern", attacker: "X", frontTx: "F", backTx: "B" });
  });
  it("with block order front < victim < back -> sandwiched", () => {
    expect(sandwichCheck(trades, victim, ["F", "V", "B", "Z"])).toMatchObject({ status: "sandwiched", attacker: "X" });
  });
  it("with the wrong order -> none-found", () => {
    expect(sandwichCheck(trades, victim, ["V", "F", "B"]).status).toBe("none-found");
  });
  it("other slots and the wallet's own trades do not count", () => {
    expect(sandwichCheck([t("F", "X", true, 99), t("V", "W", true), t("B", "X", false, 101)], victim).status).toBe("none-found");
    expect(sandwichCheck([t("V", "W", true), t("V2", "W", false)], victim).status).toBe("none-found");
  });
  it("otherPrintsInMinute removes the own trade and keeps only that minute", () => {
    const xs: PoolTrade[] = [
      { ...t("V", "W", true), time: 1020, fromAmount: 2, toAmount: 1 },
      { ...t("A", "Y", true), time: 1030, fromAmount: 3, toAmount: 1 },
      { ...t("C", "Y", false), time: 1080, fromAmount: 1, toAmount: 5 },
    ];
    expect(otherPrintsInMinute(xs, "TKN", 1025, "V")).toEqual([3]); // minute 1020..1079
  });
});

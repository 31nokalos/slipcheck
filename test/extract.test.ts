// Swap extraction against REAL mainnet transactions (test/fixtures/*.json, fetched with scripts/fetch-fixture.mjs).
// Expected values were derived independently from the instruction-level transfers inside each transaction
// (SPL Token transfer amounts, System transfers), not from the extractor's own output.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { extractSwap, rawToAmount, type ParsedTx, type Swap } from "../src/core/extract";
import { SOL_MINT, USDC_MINT } from "../src/core/programs";

const fx = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as ParsedTx;
const payer = (tx: ParsedTx) => {
  const k = tx.transaction.message.accountKeys[0];
  return typeof k === "string" ? k : k.pubkey;
};
function swapOf(name: string, wallet?: string): Swap {
  const tx = fx(name);
  const r = extractSwap(tx, wallet ?? payer(tx));
  if (r.status !== "swap") throw new Error(`${name}: expected swap, got ${r.reason}`);
  return r.swap;
}

const fee = (s: Swap, mint: string) => s.outsideFees.find((f) => f.mint === mint)?.raw ?? "0";

describe("extractSwap: real mainnet swaps", () => {
  it("Jupiter route into PumpSwap: SOL -> token, temp wSOL account, new Token-2022 ATA, fee vault split out", () => {
    // tx LDaFXPfq…, wallet 3CJKVAsk…
    // Instruction level: wallet wraps 46,400,000 lamports; pool vault gets 46,388,532, a protocol fee vault 11,468.
    // Pool sends 19,750,766,893 raw (6 decimals) of 5xpFkG… to the wallet's new ATA (rent 1,513,840 is a refundable deposit).
    const s = swapOf("jupiter-pumpswap-buy");
    expect(s.venue).toBe("Jupiter");
    expect(s.route).toEqual(["PumpSwap"]);
    expect(s.walletSold.raw).toBe("46400000");
    expect(s.sold.mint).toBe(SOL_MINT);
    expect(s.sold.raw).toBe("46388532"); // pool-side
    expect(fee(s, SOL_MINT)).toBe("11468");
    expect(s.bought.mint).toBe("5xpFkGq6bQ7YdBu55UNcqv75XUH3KMA5FqqtMgSupump");
    expect(s.bought.raw).toBe("19750766893");
    expect(s.bought.amount).toBeCloseTo(19750.766893, 9);
    expect(s.feeLamports).toBe(20346);
    expect(s.baseFeeLamports).toBe(5000);
    expect(s.priorityFeeLamports).toBe(15346);
    expect(s.jitoTipLamports).toBe(0);
  });

  it("Jupiter DAMM v2 buy (reviewed trade H43W…): 0.2% platform fee in wSOL is taken outside the pool", () => {
    // tx H43W3izw…, wallet C9Qy5t…: from the temp wSOL account 6GLp1X… the wallet (authority) pays 399,200,000 to the
    // pool vault HsMgCJ… (owner HLnpSz…, which also pays PERPSPAD out = counterparty) and 800,000 to ADKKyz…
    // (owner 6Gfahm…, never pays anything back = fee account). 800,000 / 400,000,000 = 0.2%.
    const s = swapOf("jupiter-damm-v2-buy-platform-fee");
    expect(s.route).toEqual(["Meteora DAMM v2"]);
    expect(s.walletSold.raw).toBe("400000000");
    expect(s.sold.raw).toBe("399200000");
    expect(fee(s, SOL_MINT)).toBe("800000");
    expect(s.bought.raw).toBe("92362653524");
    // pool-side amounts equal CoinGecko's own record of this trade (0.3992 SOL -> 92362.653524)
    expect(s.sold.amount).toBeCloseTo(0.3992, 12);
    expect(s.accounts).toContain("84uf4YpzybB4vm8RsermBFqjGxThAETpyMbp5HvkVRJQ"); // the reference pool was traded
  });

  it("Jupiter CPMM sell (reviewed trade 5Bic…): 0.2% platform fee skimmed from the SOL proceeds", () => {
    // tx 5Bicsws1…: pool pays 1,229,993,009 lamports (wSOL) into the temp account; the wallet forwards 2,459,986 to
    // ADKKyz… (0.2%) and keeps 1,227,533,023.
    const s = swapOf("jupiter-cpmm-sell-platform-fee");
    expect(s.route).toEqual(["Raydium CPMM"]);
    expect(s.sold.raw).toBe("74986548375356");
    expect(s.bought.raw).toBe("1229993009");
    expect(s.walletBought.raw).toBe("1227533023");
    expect(fee(s, SOL_MINT)).toBe("2459986");
    expect(2459986 / 1229993009).toBeCloseTo(0.002, 6);
  });

  it("Jupiter token -> token (multi-DEX), output-token platform fee is split out of the fill", () => {
    // tx 3qFgeubE…: two SPL outs of 5xpFkG…: 58,615,304,356 + 13,767,141,133 = 72,382,445,489.
    // In: 38,479,933,449 of 4nudep…, of which 192,399,667 are forwarded to a fee account => wallet keeps 38,287,533,782.
    const s = swapOf("jupiter-token-to-token");
    expect(s.venue).toBe("Jupiter");
    expect(new Set(s.route)).toEqual(new Set(["Meteora DLMM", "PumpSwap"]));
    expect(s.sold.raw).toBe("72382445489");
    expect(s.bought.mint).toBe("4nudep46jxo3zfFX17dtVGDSrw2PGGHuVioxXLbypump");
    expect(s.bought.raw).toBe("38479933449");
    expect(s.walletBought.raw).toBe("38287533782");
    expect(fee(s, "4nudep46jxo3zfFX17dtVGDSrw2PGGHuVioxXLbypump")).toBe("192399667");
    // 2 signatures => base fee 10,000
    expect(s.baseFeeLamports).toBe(10000);
    expect(s.priorityFeeLamports).toBe(24144 - 10000);
  });

  it("Raydium AMM v4 direct buy with wSOL account and a small relay tip", () => {
    // tx 5JepEZ8t…: SPL out 166,800,266 (wSOL) -> in 979,075,437 raw of GJAFwW…; top-level 6,000 lamports to 5VY91w… (tip).
    const s = swapOf("raydium-amm-buy");
    expect(s.venue).toBe("Raydium AMM");
    expect(s.sold.mint).toBe(SOL_MINT);
    expect(s.sold.raw).toBe("166800266");
    expect(s.bought.raw).toBe("979075437");
    expect(fee(s, SOL_MINT)).toBe("6000");
    expect(s.feeLamports).toBe(17000);
  });

  it("Raydium AMM buy with a Jito tip", () => {
    // tx pFkFX4yx…: SPL out 4,996,807,679 (wSOL) -> in 29,313,949,754; System transfer 106,998 to Jito tip account HFqU5x…
    const s = swapOf("raydium-amm-buy-jito-tip");
    expect(s.sold.raw).toBe("4996807679");
    expect(s.bought.raw).toBe("29313949754");
    expect(s.jitoTipLamports).toBe(106998);
    expect(s.outsideFees).toEqual([]);
    expect(s.priorityFeeLamports).toBe(0);
  });

  it("Pump.fun bonding-curve sell: token paid to an unrecognised pool account stays a swap leg (not a fee)", () => {
    // tx 4sMMX62P…: SPL out 2,696,215,686,059 raw of 8jD3Uz…. Pump.fun pays SOL by direct lamport moves (no transfer ix),
    // so nobody "pays out" via a token transfer; the 5% guard keeps the full token leg.
    // CoinGecko's trade feed reports the gross 0.084177961 SOL; 0.084177961 × (1 − 0.0125) = 0.083125736 SOL net to the wallet.
    const s = swapOf("pumpfun-sell");
    expect(s.venue).toBe("Pump.fun");
    expect(s.sold.raw).toBe("2696215686059");
    expect(s.bought.mint).toBe(SOL_MINT);
    expect(s.bought.raw).toBe("83125736");
    expect(Math.round(0.084177961 * (1 - 0.0125) * 1e9)).toBe(83125736);
    expect(s.jitoTipLamports).toBe(5000);
    expect(s.outsideFees).toEqual([]);
  });

  it("PumpSwap direct buy: pool leg = the pool transfer, protocol/creator/app transfers are outside-pool fees", () => {
    // tx 21fFHFHG…: wSOL outs 3,431,823 (pool) + 857 + 15,413 + 856 (fee accounts) = 3,448,949 lamports; in 93,326,071.
    // CoinGecko's record of this trade: 0.003431823 SOL -> 93.326071, i.e. exactly the pool-side leg.
    const s = swapOf("pumpswap-buy");
    expect(s.venue).toBe("PumpSwap");
    expect(s.walletSold.raw).toBe(String(3431823 + 857 + 15413 + 856));
    expect(s.sold.raw).toBe("3431823");
    expect(fee(s, SOL_MINT)).toBe(String(857 + 15413 + 856));
    expect(s.bought.raw).toBe("93326071");
  });

  it("Orca Whirlpool SOL -> USDC (wSOL held in a persistent token account)", () => {
    // tx B6HSaqv1…: SPL out 23,880,601,561 wSOL -> in 1,435,984,662 USDC (6 decimals)
    const s = swapOf("orca-sol-to-usdc");
    expect(s.venue).toBe("Orca Whirlpool");
    expect(s.sold.mint).toBe(SOL_MINT);
    expect(s.sold.raw).toBe("23880601561");
    expect(s.bought.mint).toBe(USDC_MINT);
    expect(s.bought.raw).toBe("1435984662");
    expect(s.bought.amount).toBeCloseTo(1435.984662, 6);
    expect(s.outsideFees).toEqual([]);
  });

  it("GMGN router token -> USDC: USDC app fee and SOL app fee are both outside-pool fees", () => {
    // tx 4i1dYqqk…: out 595,491,528,836 raw of Bfmhr1…; pool pays 1,722,207 USDC, the wallet forwards 17,222 (1%).
    // Plus a top-level 1,000,000 lamport System transfer to gmgniQ… (app fee).
    const s = swapOf("gmgn-token-to-usdc");
    expect(s.venue).toBe("GMGN");
    expect(s.sold.raw).toBe("595491528836");
    expect(s.bought.mint).toBe(USDC_MINT);
    expect(s.bought.raw).toBe("1722207");
    expect(s.walletBought.raw).toBe(String(1722207 - 17222));
    expect(fee(s, USDC_MINT)).toBe("17222");
    expect(fee(s, SOL_MINT)).toBe("1000000");
  });

  it("custom bot router: 1% SOL app fee is split out, intermediate USDC hop nets to zero", () => {
    // tx 2XpuTUDN…: inner System transfer 950,000,000 into the swap; top-level 9,500,000 + 100,000 lamports to fee/tip accounts.
    // Intermediate USDC (in 56,922,078 / out 56,922,078) and TTWof… (in 247,303 / out 247,303) cancel out.
    const s = swapOf("bot-router-with-app-fee");
    expect(s.sold.mint).toBe(SOL_MINT);
    expect(s.sold.raw).toBe("950000000");
    expect(s.walletSold.raw).toBe("959600000");
    expect(s.bought.mint).toBe("9hjBLBrc7WZW2H8UQvBAvG5WiTZotXUv2Bdcn4f4pump");
    expect(s.bought.raw).toBe("63798732908");
    expect(fee(s, SOL_MINT)).toBe("9600000");
    expect(s.venue).toBe("Multi-DEX route");
    expect(s.via.length).toBeGreaterThan(0);
  });
});

describe("extractSwap: transactions that must be ignored", () => {
  it("plain SOL transfer (Jito tip only) is not a swap", () => {
    const tx = fx("sol-transfer-not-a-swap");
    const r = extractSwap(tx, payer(tx));
    expect(r.status).toBe("ignored");
  });
  it("failed transaction is ignored", () => {
    const tx = fx("failed-tx");
    const r = extractSwap(tx, payer(tx));
    expect(r).toMatchObject({ status: "ignored", reason: "failed transaction" });
  });
  it("arbitrage leg where the wallet only pays (1 out, 0 in) is not a swap", () => {
    const tx = fx("arb-not-a-swap");
    const r = extractSwap(tx, payer(tx));
    expect(r.status).toBe("ignored");
  });
  it("Jupiter Lend operation (1 asset out, 1 in) is not a swap: no DEX/aggregator program", () => {
    // tx 4NUcZq26…: JUP collateral out, USDC borrowed in, via jupr81Yt… only. Would be a 5000+ bps "cost" if priced.
    const tx = fx("jupiter-lend-not-a-swap");
    const r = extractSwap(tx, "8HaVEnu5A2Q8agUoDhggPFs3iBZDMiGri2isB2GpmvNX");
    expect(r.status).toBe("ignored");
    if (r.status === "ignored") expect(r.reason).toMatch(/no known DEX or aggregator/);
  });
  it("a wallet that is not part of the transaction has no swap", () => {
    const tx = fx("jupiter-pumpswap-buy");
    const r = extractSwap(tx, "9sdtCBadNXG18oh51wKKctvYzamCZA4PqippXzV4wmz");
    expect(r.status).toBe("ignored");
  });
});

describe("rawToAmount", () => {
  it("keeps precision for large raw integers", () => {
    expect(rawToAmount(2696215686059n, 6)).toBe(2696215.686059);
    expect(rawToAmount(123456789012345678901n, 9)).toBeCloseTo(123456789012.3456789, 6);
    expect(rawToAmount(-5n, 0)).toBe(-5);
  });
});

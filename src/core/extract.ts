// Swap extraction from a jsonParsed Solana transaction (getTransaction, encoding "jsonParsed",
// maxSupportedTransactionVersion 0). Pure: no network, no clock.
//
// Method: a swap is identified by the wallet's NET balance changes, not by decoding DEX instructions.
//   - Token legs: sum(post - pre) of every token account OWNED by the wallet, per mint (raw integer amounts).
//   - SOL leg: native lamports of the wallet + lamports of every wallet-owned token account (this folds
//     wSOL wrap/unwrap and token-account rent in and out), then the transaction fee (if the wallet paid it),
//     Jito tips, other top-level SOL transfers (relay tips / app fees) and rent for new non-token accounts
//     the wallet funded are added back, because they are costs/deposits, not part of the swap price.
//   - Exactly one asset down and one asset up => swap. Anything else is ignored with a reason.

import { JITO_TIP_ACCOUNTS, PROGRAMS, SOL_MINT, programLabel } from "./programs";

export interface ParsedIx {
  programId: string;
  program?: string;
  parsed?: { type?: string; info?: Record<string, unknown> } | string;
  accounts?: string[];
  data?: string;
}

export interface TokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  programId?: string;
  uiTokenAmount: { amount: string; decimals: number; uiAmount?: number | null; uiAmountString?: string };
}

export interface ParsedTx {
  slot: number;
  blockTime: number | null;
  version?: number | "legacy";
  meta: {
    err: unknown;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: TokenBalance[] | null;
    postTokenBalances?: TokenBalance[] | null;
    innerInstructions?: { index: number; instructions: ParsedIx[] }[] | null;
    logMessages?: string[] | null;
    computeUnitsConsumed?: number;
  } | null;
  transaction: {
    signatures: string[];
    message: {
      accountKeys: ({ pubkey: string; signer?: boolean; writable?: boolean; source?: string } | string)[];
      instructions: ParsedIx[];
    };
  };
}

export interface Leg {
  mint: string;
  /** Raw integer amount (no decimals), as a decimal string. */
  raw: string;
  decimals: number;
  /** Human amount = raw / 10^decimals. */
  amount: number;
}

export interface Swap {
  signature: string;
  slot: number;
  blockTime: number;
  wallet: string;
  /** What the pool(s) received / paid: wallet net change with fees taken outside the pool removed. Used for the fill. */
  sold: Leg;
  bought: Leg;
  /** The wallet's net balance change for the same assets (includes outside-pool fees). */
  walletSold: Leg;
  walletBought: Leg;
  /**
   * Fees the wallet paid OUTSIDE the pool in this tx (app/frontend/referral fees such as Jupiter platform fees,
   * protocol/creator fee vaults, non-Jito relay tips), per mint; native SOL and wSOL are both under SOL_MINT.
   */
  outsideFees: Leg[];
  /** Total transaction fee in lamports (base + priority), only if the wallet paid it, else 0. */
  feeLamports: number;
  baseFeeLamports: number;
  priorityFeeLamports: number;
  jitoTipLamports: number;
  /** Rent deposited into new non-token accounts funded by the wallet (refundable deposit, not a cost). */
  rentDepositLamports: number;
  /** Venue label: aggregator if one was used, else the DEX(es), else the entry program. */
  venue: string;
  /** DEX programs touched (labels). */
  route: string[];
  /** Unknown programs invoked at top level (custom routers / trading bots), shortened IDs. */
  via: string[];
  programs: string[];
  /** All account keys of the transaction (used to tell whether the reference pool itself was traded). */
  accounts: string[];
  feePayerIsWallet: boolean;
}

export type ExtractResult =
  | { status: "swap"; swap: Swap }
  | { status: "ignored"; signature: string; blockTime: number | null; reason: string };

const WSOL = SOL_MINT;
/** SOL changes at or below this (lamports) are treated as noise when two SPL tokens moved. */
export const SOL_DUST_LAMPORTS = 100_000; // 0.0001 SOL
/** A top-level transfer into a brand-new account up to this size is treated as a rent deposit. */
export const RENT_DEPOSIT_MAX_LAMPORTS = 10_000_000; // 0.01 SOL
/** A transfer to a non-pool account counts as an outside-pool fee only up to this share of its leg. */
export const OUTSIDE_FEE_MAX_SHARE = 0.05;

function keyOf(k: { pubkey: string } | string): string {
  return typeof k === "string" ? k : k.pubkey;
}

function allInstructions(tx: ParsedTx): { ix: ParsedIx; topLevel: boolean }[] {
  const out: { ix: ParsedIx; topLevel: boolean }[] = [];
  for (const ix of tx.transaction.message.instructions) out.push({ ix, topLevel: true });
  for (const g of tx.meta?.innerInstructions ?? []) for (const ix of g.instructions) out.push({ ix, topLevel: false });
  return out;
}

function parsedInfo(ix: ParsedIx): { type?: string; info: Record<string, unknown> } | null {
  if (!ix.parsed || typeof ix.parsed === "string") return null;
  return { type: ix.parsed.type, info: (ix.parsed.info ?? {}) as Record<string, unknown> };
}

function toLeg(mint: string, raw: bigint, decimals: number): Leg {
  const abs = raw < 0n ? -raw : raw;
  return { mint, raw: abs.toString(), decimals, amount: rawToAmount(abs, decimals) };
}

/** Exact-ish conversion of a raw integer amount to a float without losing precision for big integers. */
export function rawToAmount(raw: bigint, decimals: number): number {
  const neg = raw < 0n;
  const a = neg ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  const frac = a % base;
  const v = Number(whole) + (decimals > 0 ? Number(frac) / Number(base) : 0);
  return neg ? -v : v;
}

export function extractSwap(tx: ParsedTx, wallet: string, signatureHint?: string): ExtractResult {
  const signature = tx.transaction?.signatures?.[0] ?? signatureHint ?? "";
  const blockTime = tx.blockTime ?? null;
  const ignored = (reason: string): ExtractResult => ({ status: "ignored", signature, blockTime, reason });
  const meta = tx.meta;
  if (!meta) return ignored("no transaction metadata");
  if (meta.err) return ignored("failed transaction");
  if (blockTime == null) return ignored("no block time");

  const keys = tx.transaction.message.accountKeys.map(keyOf);
  const walletIdx = keys.indexOf(wallet);
  const feePayerIsWallet = keys[0] === wallet;
  const pre = meta.preTokenBalances ?? [];
  const post = meta.postTokenBalances ?? [];

  // ---- token accounts: owner + mint of every token account that appears in the balances ----
  const ownerOf = new Map<string, string>();
  const mintOf = new Map<string, string>();
  const decimalsByMint = new Map<string, number>();
  for (const b of [...pre, ...post]) {
    const k = keys[b.accountIndex];
    if (b.owner) ownerOf.set(k, b.owner);
    mintOf.set(k, b.mint);
    decimalsByMint.set(b.mint, b.uiTokenAmount.decimals);
  }
  decimalsByMint.set(WSOL, 9);

  // ---- wallet's net token changes (owner == wallet), raw integers ----
  const walletTokenAccounts = new Set<number>();
  const deltaByMint = new Map<string, bigint>();
  for (const b of pre) {
    if (b.owner !== wallet) continue;
    walletTokenAccounts.add(b.accountIndex);
    deltaByMint.set(b.mint, (deltaByMint.get(b.mint) ?? 0n) - BigInt(b.uiTokenAmount.amount));
  }
  for (const b of post) {
    if (b.owner !== wallet) continue;
    walletTokenAccounts.add(b.accountIndex);
    deltaByMint.set(b.mint, (deltaByMint.get(b.mint) ?? 0n) + BigInt(b.uiTokenAmount.amount));
  }
  // wSOL is folded into the SOL leg through the token accounts' lamports (see below).
  deltaByMint.delete(WSOL);
  const walletTokenKeys = new Set([...walletTokenAccounts].map((i) => keys[i]));
  const idxOf = new Map(keys.map((k, i) => [k, i]));
  const isTemp = (k: string) => {
    const i = idxOf.get(k);
    return i != null && meta.preBalances[i] === 0 && (meta.postBalances[i] ?? 0) === 0;
  };
  const isNew = (k: string) => {
    const i = idxOf.get(k);
    return i != null && meta.preBalances[i] === 0 && (meta.postBalances[i] ?? 0) > 0;
  };

  const fee = feePayerIsWallet ? meta.fee : 0;
  const nSig = tx.transaction.signatures.length || 1;
  const baseFee = feePayerIsWallet ? Math.min(meta.fee, 5000 * nSig) : 0;
  const priorityFee = feePayerIsWallet ? Math.max(0, meta.fee - baseFee) : 0;

  // ---- counterparties: whoever pays tokens out in this tx without the wallet's signature authority (pools,
  // bonding curves, vault authorities). Money the wallet sends to them is the swap; money it sends to anyone
  // else (fee vaults, referral/app accounts, relays) is a fee taken OUTSIDE the pool. ----
  const instr = allInstructions(tx);
  const counterparties = new Set<string>();
  for (const { ix } of instr) {
    const p = parsedInfo(ix);
    if (!p || !(p.type === "transfer" || p.type === "transferChecked")) continue;
    if (ix.programId === "11111111111111111111111111111111") continue;
    const auth = String(p.info.authority ?? p.info.multisigAuthority ?? "");
    if (!auth || auth === wallet) continue;
    counterparties.add(auth);
    const srcOwner = ownerOf.get(String(p.info.source));
    if (srcOwner) counterparties.add(srcOwner);
  }
  const isCounterparty = (acct: string) => counterparties.has(acct) || counterparties.has(ownerOf.get(acct) ?? "");
  const internal = (acct: string) => acct === wallet || walletTokenKeys.has(acct) || ownerOf.get(acct) === wallet || isTemp(acct);

  let jitoTip = 0;
  let rentDeposit = 0;
  /** Candidate outside-pool fees per mint (native SOL and wSOL both under SOL_MINT). */
  const feeCand = new Map<string, bigint>();
  let topLevelNativeFees = 0n;
  const addFee = (mint: string, raw: bigint) => feeCand.set(mint, (feeCand.get(mint) ?? 0n) + raw);

  for (const { ix, topLevel } of instr) {
    const p = parsedInfo(ix);
    if (!p) continue;
    const info = p.info;
    if (ix.programId === "11111111111111111111111111111111") {
      if ((p.type === "transfer" || p.type === "transferWithSeed") && info.source === wallet) {
        const dest = String(info.destination);
        const amt = Number(info.lamports ?? 0);
        if (internal(dest)) continue; // wrapping SOL into the wallet's own / a temporary account
        if (JITO_TIP_ACCOUNTS.has(dest)) jitoTip += amt;
        else if (isNew(dest) && amt <= RENT_DEPOSIT_MAX_LAMPORTS) rentDeposit += amt; // e.g. ATA via transfer+allocate
        else if (isCounterparty(dest)) continue; // paid into the pool / bonding curve: part of the swap
        else {
          addFee(WSOL, BigInt(amt));
          if (topLevel) topLevelNativeFees += BigInt(amt);
        }
      } else if ((p.type === "createAccount" || p.type === "createAccountWithSeed") && info.source === wallet) {
        const acct = String(info.newAccount);
        if (walletTokenKeys.has(acct)) continue; // already counted via the token accounts' lamports
        if (isNew(acct)) rentDeposit += Number(info.lamports ?? 0);
      }
      continue;
    }
    // SPL Token / Token-2022 transfers signed by the wallet
    if ((p.type === "transfer" || p.type === "transferChecked") && (ix.program === "spl-token" || ix.program === "spl-token-2022")) {
      const auth = String(info.authority ?? info.multisigAuthority ?? "");
      const src = String(info.source);
      if (auth !== wallet && ownerOf.get(src) !== wallet) continue;
      const dest = String(info.destination);
      if (internal(dest)) continue;
      const destOwner = ownerOf.get(dest);
      if (!destOwner || isCounterparty(dest)) continue; // unknown or the pool: swap leg
      const mint = String(info.mint ?? mintOf.get(dest) ?? mintOf.get(src) ?? "");
      const raw = String(info.amount ?? (info.tokenAmount as { amount?: string } | undefined)?.amount ?? "0");
      if (mint) addFee(mint, BigInt(raw));
    }
  }

  // ---- SOL leg: wallet lamports + its token accounts' lamports (wSOL + rent), costs and deposits added back ----
  let lamports = 0;
  if (walletIdx >= 0) lamports += meta.postBalances[walletIdx] - meta.preBalances[walletIdx];
  for (const i of walletTokenAccounts) lamports += (meta.postBalances[i] ?? 0) - (meta.preBalances[i] ?? 0);
  const solNet = BigInt(lamports + fee + jitoTip + rentDeposit);

  // ---- pool-side deltas: wallet net + fees paid outside the pool (a fee is accepted only if it is small vs.
  // the leg it was taken from, so a pool we failed to recognise is never mistaken for a fee) ----
  const netByMint = new Map<string, bigint>(deltaByMint);
  if (solNet !== 0n) netByMint.set(WSOL, solNet);
  const outsideFees = new Map<string, bigint>();
  for (const [mint, f] of feeCand) {
    const net = netByMint.get(mint) ?? 0n;
    const poolSide = net + f;
    const abs = poolSide < 0n ? -poolSide : poolSide;
    // SOL paid on a token↔token swap (no SOL leg) is a fee; for any other asset the fee must be small vs. its leg,
    // otherwise the "fee" is really the swap leg paid to a pool we could not recognise (e.g. a Pump.fun sell).
    const noSolLeg = mint === WSOL && abs <= BigInt(SOL_DUST_LAMPORTS);
    if (!noSolLeg && (abs === 0n || f * BigInt(Math.round(1 / OUTSIDE_FEE_MAX_SHARE)) > abs)) {
      if (mint === WSOL && topLevelNativeFees > 0n) return ignored("swap mixed with a SOL transfer (ambiguous)");
      continue; // too large to be a fee: leave it in the leg
    }
    outsideFees.set(mint, f);
    netByMint.set(mint, poolSide);
  }

  // ---- classify ----
  const changes: { mint: string; raw: bigint; decimals: number }[] = [];
  for (const [mint, d] of netByMint) {
    if (mint === WSOL || d === 0n) continue;
    changes.push({ mint, raw: d, decimals: decimalsByMint.get(mint) ?? 0 });
  }
  const tokenChanges = changes.length;
  const sol = netByMint.get(WSOL) ?? 0n;
  const solAbs = sol < 0n ? -sol : sol;
  if (sol !== 0n && solAbs > BigInt(tokenChanges >= 2 ? SOL_DUST_LAMPORTS : 0)) changes.push({ mint: WSOL, raw: sol, decimals: 9 });

  const outs = changes.filter((c) => c.raw < 0n);
  const ins = changes.filter((c) => c.raw > 0n);
  if (changes.length === 0) return ignored("no balance change for this wallet");
  if (outs.length !== 1 || ins.length !== 1) return ignored(`not a swap (${outs.length} asset(s) out, ${ins.length} in)`);
  // An NFT (decimals 0, amount 1) bought for SOL is a purchase, not a swap.
  if (ins[0].decimals === 0 || outs[0].decimals === 0) return ignored("not a fungible-token swap (0-decimal asset)");

  const feeLegs: Leg[] = [...outsideFees.entries()].filter(([, f]) => f > 0n).map(([mint, f]) => toLeg(mint, f, decimalsByMint.get(mint) ?? 0));
  const walletLeg = (mint: string) => {
    const f = outsideFees.get(mint) ?? 0n;
    const c = changes.find((x) => x.mint === mint)!;
    return toLeg(mint, c.raw - f, c.decimals);
  };

  // ---- venue ----
  const programIds = [...new Set(instr.map((x) => x.ix.programId))];
  const route = [...new Set(programIds.filter((id) => PROGRAMS[id]?.kind === "dex").map(programLabel))];
  const aggregators = programIds.filter((id) => PROGRAMS[id]?.kind === "aggregator").map(programLabel);
  const topUnknown = [...new Set(tx.transaction.message.instructions.map((i) => i.programId).filter((id) => !PROGRAMS[id]))];
  // Require a known DEX or aggregator: "one asset out, one in" also matches lending (deposit collateral + borrow),
  // limit-order / OTC / RFQ settlements and bridges, which must not be judged against a market price.
  if (!aggregators.length && !route.length) {
    return ignored(`no known DEX or aggregator program (${topUnknown.map(programLabel).join(", ") || "none"}): lending, limit orders, OTC/RFQ and unknown venues are skipped`);
  }
  let venue: string;
  if (aggregators.length) venue = aggregators[0];
  else if (route.length === 1) venue = route[0];
  else venue = "Multi-DEX route";

  return {
    status: "swap",
    swap: {
      signature,
      slot: tx.slot,
      blockTime,
      wallet,
      sold: toLeg(outs[0].mint, outs[0].raw, outs[0].decimals),
      bought: toLeg(ins[0].mint, ins[0].raw, ins[0].decimals),
      walletSold: walletLeg(outs[0].mint),
      walletBought: walletLeg(ins[0].mint),
      outsideFees: feeLegs,
      feeLamports: fee,
      baseFeeLamports: baseFee,
      priorityFeeLamports: priorityFee,
      jitoTipLamports: jitoTip,
      rentDepositLamports: rentDeposit,
      accounts: keys,
      venue,
      route,
      via: topUnknown.map(programLabel),
      programs: programIds,
      feePayerIsWallet,
    },
  };
}

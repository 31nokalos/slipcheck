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
  sold: Leg;
  bought: Leg;
  /** Total transaction fee in lamports (base + priority), only if the wallet paid it, else 0. */
  feeLamports: number;
  baseFeeLamports: number;
  priorityFeeLamports: number;
  jitoTipLamports: number;
  /** Other SOL sent by the wallet in top-level System transfers to accounts it does not own (other relays' tips, app fees). */
  otherTransferLamports: number;
  /** Rent deposited into new non-token accounts funded by the wallet (refundable deposit, not a cost). */
  rentDepositLamports: number;
  /** Venue label: aggregator if one was used, else the DEX(es), else the entry program. */
  venue: string;
  /** DEX programs touched (labels). */
  route: string[];
  /** Unknown programs invoked at top level (custom routers / trading bots), shortened IDs. */
  via: string[];
  programs: string[];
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

  // ---- token legs (owner == wallet) ----
  const pre = meta.preTokenBalances ?? [];
  const post = meta.postTokenBalances ?? [];
  const walletTokenAccounts = new Set<number>();
  const deltaByMint = new Map<string, bigint>();
  const decimalsByMint = new Map<string, number>();
  for (const b of pre) {
    if (b.owner !== wallet) continue;
    walletTokenAccounts.add(b.accountIndex);
    decimalsByMint.set(b.mint, b.uiTokenAmount.decimals);
    deltaByMint.set(b.mint, (deltaByMint.get(b.mint) ?? 0n) - BigInt(b.uiTokenAmount.amount));
  }
  for (const b of post) {
    if (b.owner !== wallet) continue;
    walletTokenAccounts.add(b.accountIndex);
    decimalsByMint.set(b.mint, b.uiTokenAmount.decimals);
    deltaByMint.set(b.mint, (deltaByMint.get(b.mint) ?? 0n) + BigInt(b.uiTokenAmount.amount));
  }
  // wSOL is folded into the SOL leg through the token accounts' lamports (see below).
  deltaByMint.delete(WSOL);

  // ---- SOL leg ----
  let lamports = 0;
  if (walletIdx >= 0) lamports += meta.postBalances[walletIdx] - meta.preBalances[walletIdx];
  for (const i of walletTokenAccounts) lamports += (meta.postBalances[i] ?? 0) - (meta.preBalances[i] ?? 0);

  const fee = feePayerIsWallet ? meta.fee : 0;
  const nSig = tx.transaction.signatures.length || 1;
  const baseFee = feePayerIsWallet ? Math.min(meta.fee, 5000 * nSig) : 0;
  const priorityFee = feePayerIsWallet ? Math.max(0, meta.fee - baseFee) : 0;

  let jitoTip = 0;
  let otherTransfers = 0;
  let rentDeposit = 0;
  const walletTokenKeys = new Set([...walletTokenAccounts].map((i) => keys[i]));
  const instr = allInstructions(tx);
  for (const { ix, topLevel } of instr) {
    if (ix.programId !== "11111111111111111111111111111111") continue;
    const p = parsedInfo(ix);
    if (!p) continue;
    const info = p.info;
    if ((p.type === "transfer" || p.type === "transferWithSeed") && info.source === wallet) {
      const dest = String(info.destination);
      const amt = Number(info.lamports ?? 0);
      if (dest === wallet || walletTokenKeys.has(dest)) continue; // internal (wrap SOL)
      if (JITO_TIP_ACCOUNTS.has(dest)) jitoTip += amt;
      else if (topLevel) {
        // Top-level SOL transfer to an account the wallet does not own. If the destination was created in
        // this tx it is a rent deposit (e.g. ATA create via transfer+allocate), otherwise a tip/app fee.
        const di = keys.indexOf(dest);
        const isNew = di >= 0 && meta.preBalances[di] === 0;
        if (isNew && (meta.postBalances[di] ?? 0) === 0) continue; // temporary account (e.g. wSOL) closed back in this tx
        if (isNew && amt <= RENT_DEPOSIT_MAX_LAMPORTS) rentDeposit += amt;
        else otherTransfers += amt;
      }
    } else if ((p.type === "createAccount" || p.type === "createAccountWithSeed") && info.source === wallet) {
      const acct = String(info.newAccount);
      if (walletTokenKeys.has(acct)) continue; // already counted via token accounts' lamports
      const ai = keys.indexOf(acct);
      if (ai >= 0 && (meta.postBalances[ai] ?? 0) > 0) rentDeposit += Number(info.lamports ?? 0);
    }
  }
  const solDelta = lamports + fee + jitoTip + otherTransfers + rentDeposit;

  // ---- classify ----
  const changes: { mint: string; raw: bigint; decimals: number }[] = [];
  for (const [mint, d] of deltaByMint) if (d !== 0n) changes.push({ mint, raw: d, decimals: decimalsByMint.get(mint) ?? 0 });
  const tokenChanges = changes.length;
  const solMatters = Math.abs(solDelta) > (tokenChanges >= 2 ? SOL_DUST_LAMPORTS : 0);
  if (solDelta !== 0 && solMatters) changes.push({ mint: WSOL, raw: BigInt(solDelta), decimals: 9 });

  const outs = changes.filter((c) => c.raw < 0n);
  const ins = changes.filter((c) => c.raw > 0n);
  if (changes.length === 0) return ignored("no balance change for this wallet");
  if (outs.length !== 1 || ins.length !== 1) return ignored(`not a swap (${outs.length} asset(s) out, ${ins.length} in)`);
  // An NFT (decimals 0, amount 1) bought for SOL is a purchase, not a swap.
  if (ins[0].decimals === 0 || outs[0].decimals === 0) return ignored("not a fungible-token swap (0-decimal asset)");

  // Plausibility guard: an "other transfer" larger than 10% of the SOL leg is more likely a payment than a fee.
  const solLeg = outs[0].mint === WSOL ? -outs[0].raw : ins[0].mint === WSOL ? ins[0].raw : 0n;
  if (otherTransfers > 0 && solLeg > 0n && BigInt(otherTransfers) * 10n > solLeg) {
    return ignored("swap mixed with a SOL transfer (ambiguous)");
  }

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
      feeLamports: fee,
      baseFeeLamports: baseFee,
      priorityFeeLamports: priorityFee,
      jitoTipLamports: jitoTip,
      otherTransferLamports: otherTransfers,
      rentDepositLamports: rentDeposit,
      venue,
      route,
      via: topUnknown.map(programLabel),
      programs: programIds,
      feePayerIsWallet,
    },
  };
}

// Known Solana program IDs. Only IDs we are sure about are listed; everything else is shown as a
// shortened program ID ("unknown router") instead of guessing a name.

export type ProgramKind = "aggregator" | "dex" | "infra";

export interface ProgramInfo {
  label: string;
  kind: ProgramKind;
}

export const PROGRAMS: Record<string, ProgramInfo> = {
  // Aggregators / routers
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: { label: "Jupiter", kind: "aggregator" },
  JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB: { label: "Jupiter v4", kind: "aggregator" },
  "6m2CDdhRgxpH4WjvdzxAYbGxwdGUz5MziiL5jek2kBma": { label: "OKX DEX", kind: "aggregator" },
  DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH: { label: "DFlow", kind: "aggregator" },
  GMGNreQcJFufBiCTLDBgKhYEfEe9B454UjpDr5CaSLA1: { label: "GMGN", kind: "aggregator" },
  // DEXes
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": { label: "Raydium AMM", kind: "dex" },
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: { label: "Raydium CLMM", kind: "dex" },
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: { label: "Raydium CPMM", kind: "dex" },
  LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj: { label: "Raydium LaunchLab", kind: "dex" },
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: { label: "Orca Whirlpool", kind: "dex" },
  "9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP": { label: "Orca v2", kind: "dex" },
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: { label: "Meteora DLMM", kind: "dex" },
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: { label: "Meteora DAMM v1", kind: "dex" },
  cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: { label: "Meteora DAMM v2", kind: "dex" },
  dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN: { label: "Meteora DBC", kind: "dex" },
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": { label: "Pump.fun", kind: "dex" },
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: { label: "PumpSwap", kind: "dex" },
  PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY: { label: "Phoenix", kind: "dex" },
  opnb2LAfJYbRMAHHvqjCwQxanZn7ReEHp1k81EohpZb: { label: "OpenBook v2", kind: "dex" },
  SSwpkEEcbUqx4vtoEByFjSkhKdCT862DNVb52nZg1UZ: { label: "Saber", kind: "dex" },
  // Infrastructure (never a venue)
  "11111111111111111111111111111111": { label: "System", kind: "infra" },
  ComputeBudget111111111111111111111111111111: { label: "Compute Budget", kind: "infra" },
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: { label: "SPL Token", kind: "infra" },
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: { label: "Token-2022", kind: "infra" },
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: { label: "Associated Token", kind: "infra" },
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: { label: "Memo", kind: "infra" },
  Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo: { label: "Memo v1", kind: "infra" },
  L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95: { label: "Lighthouse", kind: "infra" },
};

/** Jito tip accounts (official list from Jito's getTipAccounts). */
export const JITO_TIP_ACCOUNTS = new Set([
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
]);

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

export function shortId(id: string): string {
  return id.length > 10 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id;
}

export function programLabel(id: string): string {
  return PROGRAMS[id]?.label ?? shortId(id);
}

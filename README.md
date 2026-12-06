# SlipCheck — what did your Solana swaps really cost?

Paste any Solana wallet (or connect one, address only). SlipCheck finds the wallet's recent DEX swaps on-chain,
prices every fill against the **CoinGecko on-chain market price at that minute**, and shows the hidden cost of
slippage, price impact, fees and likely MEV — per trade and in total — with the method and the uncertainty visible.

**Live:** https://slipcheck.zuhause-server.workers.dev · try the demo wallet button, or
`https://slipcheck.zuhause-server.workers.dev/?wallet=<address>&n=100`

Built from scratch in December 2026 for the Superteam Earn track *"Long Tail: Trading & Financial Markets with
CoinGecko Data"*. Data by [CoinGecko API](https://www.coingecko.com/en/api?utm_source=slipcheck&utm_medium=referral).

![Summary](docs/screenshots/1-summary.png)

| Advice, worst trades, breakdowns | Every swap with its market band | Mobile |
|---|---|---|
| ![](docs/screenshots/2-advice-worst.png) | ![](docs/screenshots/3-trades.png) | ![](docs/screenshots/4-mobile.png) |

## Who it is for

An active Solana DEX trader or a small treasury asking: *"How much did my execution actually cost me, which
venues and tokens were worst, and what should I change (slippage setting, trade size, pools)?"*

## What it shows

- **Hidden execution cost** in USD and volume-weighted bps (plus the median trade), with a best/worst-case band.
- **Explicit fees** separately: network fee, priority fee, Jito tips and other tips/app fees paid in SOL.
- **Fills outside the market band**: fills worse than every CoinGecko print in that minute, beyond normal fees —
  the strongest on-chain-only evidence of a sandwich or a bad fill.
- **Breakdowns** by venue (Jupiter, Raydium, Orca, Meteora, Pump.fun, PumpSwap, …), by token, by trade size and by
  size relative to the reference pool's liquidity.
- **Risk next to each token**: reference-pool liquidity and age, CoinGecko/GeckoTerminal trust score, mint/freeze
  authority, honeypot flag, top-10 holder share.
- **Advice derived from the data** (each line quotes its numbers), the **worst 5 trades** with Solscan links,
  **CSV export**, and a **shareable `?wallet=` URL**.
- Trades that cannot be priced are listed as **unpriced with the reason** and excluded from every total.

## How CoinGecko API is used

All calls go through the worker (`/api/cg/*`), which holds the Demo key as a secret and caches responses with the
Cache API. Network: `solana`. Base `https://api.coingecko.com/api/v3`, header `x-cg-demo-api-key`.

| Endpoint | Used for | Cache |
|---|---|---|
| `GET /onchain/networks/solana/tokens/{token}/pools?sort=h24_volume_usd_desc&include=base_token,quote_token` | candidate reference pools (liquidity, 24h volume, creation time, pair), token symbols | 15 min |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&before_timestamp=…&limit=1000&currency=token\|usd&token={token}` | arrival price + the trade minute's low/high; `currency=token` gives the price natively in the paired token (no FX noise), `currency=usd` for USD conversion and cross rates | 30 days for windows that ended > 10 min ago, else 30 s |
| `GET /onchain/networks/solana/tokens/{token}/info` | risk column: trust score, mint/freeze authority, honeypot, holder concentration (top 10 traded tokens) | 1 h |

Verified on the Demo plan (Dec 2026): all three work; minute OHLCV is limited to the last 180 days.
Budget: the browser serializes CoinGecko calls at ≥ 2.2 s spacing (≈ 27/min, under the ~30/min Demo limit), cache
hits do not count, 429 answers are retried after `Retry-After`, and the progress panel shows calls, cache hits
and rate-limit waits. One minute-OHLCV call returns up to 1000 candles, so trades of the same token are priced
together; `before_timestamp` is snapped to 10-minute boundaries so other wallets and re-runs hit the cache.
A fresh 100-transaction wallet with ~20 different tokens takes ~50 calls (about 2 minutes, results stream in);
a cached run takes seconds.

## How Solana is used

- `getSignaturesForAddress` (last 50/100/200 signatures, failed ones skipped) via the worker
  (`/api/rpc/sigs/{address}`).
- `getTransaction` (`jsonParsed`, `maxSupportedTransactionVersion: 0`) for each signature, called by the browser
  directly against public RPC (`solana-rpc.publicnode.com`, then `api.mainnet-beta.solana.com`) so a shared server
  IP is not rate-limited; on failure it falls back to the worker proxy (`/api/rpc/tx/{sig}`, cached 7 days,
  retries + endpoint fallback).
- Swap extraction from the parsed transaction (pure module, `src/core/extract.ts`):
  - token legs = sum of `post − pre` over every token account **owned by the wallet**, per mint (raw integers);
  - SOL leg = wallet lamports + lamports of the wallet's token accounts (so wrap/unwrap of wSOL and token-account
    rent cancel out), with the network fee (if the wallet paid it), Jito tips (8 official tip accounts), other
    top-level SOL transfers (relay tips / app fees) and rent for newly created accounts added back;
  - exactly one asset down and one up ⇒ swap; failed txs, transfers, liquidity actions, NFT buys, multi-asset txs
    and transactions without a known DEX/aggregator program (lending, limit orders, OTC/RFQ) are skipped with a reason;
  - fee split: base fee = 5000 lamports × signatures, priority fee = fee − base;
  - venue = aggregator if present (Jupiter, OKX, DFlow, GMGN) else the DEX program(s) invoked (Raydium AMM/CLMM/CPMM/
    LaunchLab, Orca Whirlpool, Meteora DLMM/DAMM/DBC, Pump.fun, PumpSwap, Phoenix, OpenBook, Saber).
- Optional wallet connect via Wallet Standard (`@wallet-standard/app`), used only to read the public address.

## Methodology

1. **Orientation.** The quote ("money") side is USDC > USDT > SOL; for token↔token swaps the sold token is the quote.
   Fill price = quote amount / base amount, from the wallet's actual net balance changes.
2. **Reference pool.** From CoinGecko's pools for the base token: drop pools with < $1k liquidity (kills
   zero-liquidity wash-trade pools) or created after the trade; take the highest 24h-volume pool, preferring one
   paired with the trade's own quote token if it has ≥ 10% of the top pool's volume.
3. **Reference price (arrival price).** Close of the last 1-minute candle that ended before the trade's minute.
   Direct pools are read natively (`currency=token`); otherwise base-USD / quote-USD from CoinGecko ("cross").
   Stale references are rejected (> 60 min direct, > 15 min cross).
4. **Cost.** Buy: `(fill − ref) / ref`; sell: `(ref − fill) / ref`, in bps. Positive = worse than market.
   USD cost = cost in quote units × the quote token's CoinGecko USD price at that minute.
   Totals are volume-weighted: `Σ cost_usd / Σ notional_usd`.
5. **Uncertainty.** Band = arrival close ∪ the trade minute's low/high. Best/worst-case cost uses the band edges.
   A fill is flagged *outside band* only if a candle exists for the trade's minute and the fill is worse than every
   print by more than a fee allowance (50 bps; 130 bps on the Pump.fun bonding curve, whose ~1.25% fee is outside
   CoinGecko's trade prices). A fill more than 25% away from every print is treated as not-a-market-swap and
   excluded (unpriced) instead of polluting totals.
6. **Size vs liquidity.** Trade notional / current `reserve_in_usd` of the reference pool, and a naïve
   constant-product impact estimate (2 × size / liquidity).

### What the cost includes (and what it doesn't)

The execution cost is all-in versus CoinGecko's market prints: price impact, slippage, MEV, LP fees and any
protocol/creator/app fee taken inside the swap (CoinGecko's trade amounts are pool-side, so fees taken outside the
pool show up as cost — see the hand check below: ~20 bps on PumpSwap/Raydium CPMM). SOL-denominated network fees,
priority fees and tips are reported separately as explicit fees.

## Hand-checked trades (6 Dec 2026, demo wallet `C9Qy5tGiVrSx5pX2VYctJgYgCUxPru71m561USh64h1c`)

For each trade the wallet's balance changes were recomputed from the raw `getTransaction` output (the same data
Solscan's *Balance Changes* tab shows), the arrival candle and SOL/USD were fetched again directly from CoinGecko,
the cost was recomputed by hand, and the result was compared with CoinGecko's own record of the trade
(`/pools/{pool}/trades`). Solscan's pages are behind a bot check, so the visual Solscan comparison is left to the
reader via the links.

| Trade | On-chain (wallet net) | SlipCheck | Hand calc | CoinGecko trade record |
|---|---|---|---|---|
| [H43W3izw…](https://solscan.io/tx/H43W3izwzoU9cCGKibQYNFRLFfueEsBRiAuNpZg9JM8P56rS9xWJdu1qy2qU7j6NUjUxB4R9DUvHg4oZbSpYRN2) buy PERPSPAD, Jupiter → Meteora DAMM v2 | SOL −400,010,918 lamports incl. fee 10,918 ⇒ 0.4 SOL; +92,362.653524 PERPSPAD | fill 4.33075e-6 SOL, ref 4.27410e-6 (candle 1796558760), **+133 bps, $0.31**, flagged outside band | 132.6 bps, $0.3149, notional $23.76 | 0.3992 SOL → 92,362.653524: pool got 0.2% less than the wallet paid (fees outside the pool) |
| [5Bicsws1…](https://solscan.io/tx/5Bicsws1fjTEZfTdXEZgvH6PtfTgy6cogJ2HAux5Yv5zFETnag3ndEstTAasCQJVSzFU8PrLyninRWASpDkf8ZfR) sell KITTY, Jupiter → Raydium CPMM | −74,986.548375356 KITTY; SOL +1,227,522,369 + fee 10,654 ⇒ 1.227533023 SOL | fill 1.63700e-5, ref 1.65166e-5, **+89 bps, $0.66** | 88.7 bps, $0.6613, notional $74.53 | 74,986.548375356 → 1.229993009 SOL gross |
| [5z8C8tdk…](https://solscan.io/tx/5z8C8tdkStYKczy2fecUJjW4d9Ehj2zEx5KFSAhG91Vk7UvtQTVYaTsHwMTWZYvANKcCvsx6U152XmxYKxdJ8Bhj) sell Chiikawa, Jupiter → PumpSwap | −521,689.745779 Chiikawa; SOL +1,721,027,712 + fee 11,554 ⇒ 1.721039266 SOL | fill 3.29897e-6, ref 3.31950e-6, **+62 bps, $0.64** | 61.8 bps, $0.6437, notional $104.08 | 521,689.745779 → 1.724488242 SOL gross |

All amounts matched to the last unit; bps and USD matched the hand calculation to rounding. The unit tests also
pin extraction results for 10 real transactions to values derived from their instruction-level transfers (e.g. the
Pump.fun sell nets exactly `0.084177961 × (1 − 0.0125)` SOL, CoinGecko's gross amount minus the bonding-curve fee).

## Limitations

- Pool liquidity, 24h volume and the "size vs pool" figures are today's values, not those at trade time.
- A minute candle is not a tick: in very volatile minutes (memecoins moving 10–30% within a minute) a single
  trade's cost is dominated by noise; the band shows it, and the median is reported next to the volume-weighted mean.
- If the trade went through the reference pool, its own print is inside the trade-minute candle.
- Multi-hop routes are judged end-to-end; transactions with more than two net assets are skipped.
- Swaps through programs SlipCheck does not recognise (e.g. RFQ / order-engine fills) are skipped rather than guessed.
- CoinGecko Demo plan: minute OHLCV only for the last 180 days, ~30 calls/min.
- The CP impact estimate overstates impact for concentrated-liquidity pools.

## Run it yourself

Requirements: Node 20+ (tested with Node 24), a free CoinGecko Demo API key.

```bash
git clone https://github.com/31nokalos/slipcheck && cd slipcheck
npm install
cp .env.example .dev.vars      # put your CoinGecko Demo key in .dev.vars (gitignored)
npm test                       # 57 unit tests (vitest) on real mainnet fixtures
npm run worker:dev             # builds the frontend and serves app + API on http://127.0.0.1:8795
```

Deploy to your own Cloudflare account (Workers free plan is enough):

```bash
npx wrangler login
npm run deploy                                  # worker "slipcheck" with static assets
npx wrangler secret put CG_DEMO_KEY             # paste your Demo key
```

Other scripts: `npm run dev` (Vite only, port 8796, no API), `node scripts/fetch-fixture.mjs <sig> <name>` (save a
mainnet tx as a test fixture), `node scripts/e2e.mjs <url> <wallet> [n]` (headless end-to-end run),
`node scripts/shots.mjs <url> <wallet> <n> <dir>` (screenshots).

## Layout

```
src/core/       pure, unit-tested logic: extract.ts (swaps), pricing.ts (pool choice, candles, metrics),
                report.ts (totals, buckets, advice, CSV), coingecko.ts (response parsers), programs.ts
src/client/     api.ts (rate limiter, RPC), pipeline.ts (orchestration), wallet.ts (Wallet Standard)
src/main.ts     UI (vanilla TypeScript, no framework)
worker/         Cloudflare Worker: static assets + /api/cg/* and /api/rpc/* proxy with Cache API
test/           vitest suites + fixtures (real mainnet transactions and CoinGecko responses)
```

## Attribution & license

Price and pool data: [CoinGecko API](https://www.coingecko.com/en/api?utm_source=slipcheck&utm_medium=referral)
(on-chain / GeckoTerminal endpoints). Not affiliated with or endorsed by CoinGecko. MIT licensed, see `LICENSE`.

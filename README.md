# SlipCheck — what did your Solana swaps really cost?

Paste any Solana wallet (or connect one, address only). SlipCheck finds the wallet's recent DEX swaps on-chain,
prices every fill against the **CoinGecko on-chain market price at that minute**, and shows the hidden cost of
slippage, price impact, fees and likely MEV — per trade and in total — with the method and the uncertainty visible.

**Live:** https://slipcheck.zuhause-server.workers.dev · try the demo wallet button, or
`https://slipcheck.zuhause-server.workers.dev/?wallet=<address>&n=100`

Built from scratch for this hackathon (all code written from 6 Dec 2026, after the 1 Dec start; see git history) for the Superteam Earn track *"Long Tail: Trading & Financial Markets with
CoinGecko Data"*. Data by [CoinGecko API](https://www.coingecko.com/en/api?utm_source=slipcheck&utm_medium=referral).

![Summary](docs/screenshots/1-summary.png)

| Advice, worst trades, breakdowns | Every swap with its market band | Mobile |
|---|---|---|
| ![](docs/screenshots/2-advice-worst.png) | ![](docs/screenshots/3-trades.png) | ![](docs/screenshots/4-mobile.png) |

## Who it is for

An active Solana DEX trader or a small treasury asking: *"How much did my execution actually cost me, which
venues and tokens were worst, and what should I change (slippage setting, trade size, pools)?"*

## What it shows

- **Execution cost at the pool** in USD and volume-weighted bps (plus the median trade), with a best/worst-case band:
  price impact, slippage, pool fees and MEV versus CoinGecko's arrival price.
- **Fees outside the pool**, per trade and in total: aggregator platform/referral fees (e.g. Jupiter's 0.2% fee
  account), app fees, protocol/creator fee vaults, non-Jito relay tips. Plus the all-in cost.
- **Network fees & Jito tips** separately (shown as "unknown", never $0, when no SOL price is available), and
  refundable rent deposits (not a cost).
- **Same-slot sandwich check**: an address trading in your direction right before you and against you right after,
  in the same slot and pool (CoinGecko trade feed + `getBlock` ordering). Only that is called a sandwich.
- **Fills worse than all other prints**: worse than every *other* market print around the trade (own print
  removed) by more than 50 bps — reported as such (pool fees, impact or MEV), not as a sandwich verdict.
- **Exclusions in the headline**: trades excluded for a stale reference or an implausible fill are counted, with
  their notional and a worst case including them.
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
| `GET /onchain/networks/solana/pools/{pool}/trades` | tick-level prints (last 24 h / 300 trades): the other trades in your trade's minute (own print removed) and the same-slot sandwich check | 5 min |
| `GET /onchain/networks/solana/tokens/{token}/info` | risk column: trust score, mint/freeze authority, honeypot, holder concentration (top 10 traded tokens) | 1 h |

Verified on the Demo plan (Dec 2026): all four work; minute OHLCV is limited to the last 180 days.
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
- `getBlock` (`transactionDetails: "signatures"`) only when a same-slot pattern is found, to verify that the
  front-run comes before and the back-run after the wallet's transaction.
- Swap extraction from the parsed transaction (pure module, `src/core/extract.ts`):
  - token legs = sum of `post − pre` over every token account **owned by the wallet**, per mint (raw integers);
  - SOL leg = wallet lamports + lamports of the wallet's token accounts (so wrap/unwrap of wSOL and token-account
    rent cancel out), with the network fee (if the wallet paid it), Jito tips (8 official tip accounts) and rent
    for newly created accounts (top-level or inner) added back;
  - every SOL and SPL transfer the wallet signs (top-level and inner) is classified: paid to a counterparty that
    pays tokens back in the same tx (pool / bonding curve) = swap leg; ≤ 5% of the leg to an account that never
    pays back = **fee outside the pool**. The fill uses the pool-side legs; the wallet's net legs and the fees are
    kept separately;
  - exactly one asset down and one up ⇒ swap; failed txs, transfers, liquidity actions, NFT buys, multi-asset txs
    and transactions without a known DEX/aggregator program (lending, limit orders, OTC/RFQ) are skipped with a reason;
  - fee split: base fee = 5000 lamports × signatures, priority fee = fee − base;
  - venue = aggregator if present (Jupiter, OKX, DFlow, GMGN) else the DEX program(s) invoked (Raydium AMM/CLMM/CPMM/
    LaunchLab, Orca Whirlpool, Meteora DLMM/DAMM/DBC, Pump.fun, PumpSwap, Phoenix, OpenBook, Saber).
- Optional wallet connect via Wallet Standard (`@wallet-standard/app`), used only to read the public address.

## Methodology

1. **Orientation.** The quote ("money") side is USDC > USDT > SOL; for token↔token swaps the sold token is the quote.
   Fill price = pool-side quote amount / pool-side base amount (fees taken outside the pool removed).
2. **Reference pool.** From CoinGecko's pools for the base token: drop pools with < $1k liquidity (kills
   zero-liquidity wash-trade pools) or created after the trade; take the highest 24h-volume pool, preferring one
   paired with the trade's own quote token if it has ≥ 10% of the top pool's volume.
3. **Reference price (arrival price).** Close of the last 1-minute candle that ended before the trade's minute.
   Direct pools are read natively (`currency=token`); otherwise base-USD / quote-USD from CoinGecko ("cross").
4. **Cost.** Buy: `(fill − ref) / ref`; sell: `(ref − fill) / ref`, in bps. Positive = worse than market.
   USD cost = cost in quote units × the quote token's CoinGecko USD price at that minute.
   Totals are volume-weighted: `Σ cost_usd / Σ notional_usd`. All-in = cost + fees outside the pool.
5. **Uncertainty band — never containing your own print.** If the transaction touched the reference pool, its own
   print is in CoinGecko's data. Then (a) for trades in the last 24 h the band is built from the *other* trades of
   that minute in CoinGecko's trade feed (prices from their amounts, own tx removed); (b) otherwise the trade-minute
   candle is dropped. Without an independent print the band is the arrival price ± the pool's typical 1-minute
   move (robust MAD of the last 30 candles) × √(minutes since the arrival candle opened), capped at 20%. If the
   trade went through another pool, the trade-minute candle's low/high is used. Best/worst-case cost come from the
   band edges.
6. **Flags.** *Worse than all other prints*: fill beyond the band by > 50 bps (130 bps on Pump.fun's bonding curve);
   wording says it can be pool fees, impact or MEV. *Sandwiched*: same address trades in your direction and
   against you in your slot and pool, ordered front < you < back in the block. Advice comparisons need ≥ 5 trades
   per group and say when they rely on today's pool liquidity.
7. **Exclusions.** Stale references (> 60 min direct, > 15 min cross) and fills > 25% from every print are excluded
   from totals; the headline shows their count, notional, cost at the last reference and the worst case incl. them.
   Network fees without a SOL price are "unknown", not $0. Failed fetches are counted apart from non-swaps.

### What the costs include

*Execution cost at the pool* = price impact, slippage, MEV and the pool's own LP/protocol fee where CoinGecko's
print excludes it (venues differ: Raydium CPMM prints include the pool fee, Meteora DAMM v2 prints exclude it).
*Fees outside the pool* = transfers the wallet made to non-pool accounts inside the swap tx — on the demo wallet
mostly Jupiter's 0.2% platform fee (wSOL to fee account `ADKKyz…`, owner `6Gfahm…`), plus PumpSwap
protocol/creator fee vaults. *Network fees* = base + priority fee + Jito tips.

## Hand-checked trades (6 Dec 2026, demo wallet `C9Qy5tGiVrSx5pX2VYctJgYgCUxPru71m561USh64h1c`)

For each trade the wallet's balance changes were recomputed from the raw `getTransaction` output (the same data
Solscan's *Balance Changes* tab shows) and its inner transfers, the arrival candle and SOL/USD were fetched again
directly from CoinGecko, the cost was recomputed by hand, and compared with CoinGecko's own record of the trade
(`/pools/{pool}/trades`). Solscan's pages are behind a bot check, so the visual Solscan comparison is left to the
reader via the links. An independent review recomputed PERPSPAD and KITTY exactly.

| Trade | On-chain | Pool-side (SlipCheck) | Cost at pool | Outside-pool fee | All-in = hand calc on wallet amounts |
|---|---|---|---|---|---|
| [H43W3izw…](https://solscan.io/tx/H43W3izwzoU9cCGKibQYNFRLFfueEsBRiAuNpZg9JM8P56rS9xWJdu1qy2qU7j6NUjUxB4R9DUvHg4oZbSpYRN2) buy PERPSPAD, Jupiter → Meteora DAMM v2 | wallet −0.4 SOL (−400,010,918 lamports incl. fee 10,918); +92,362.653524 PERPSPAD | 0.3992 SOL to pool = CoinGecko's record; 800,000 lamports (0.2%) to Jupiter fee account | +112 bps, $0.27 (incl. the 1% DAMM v2 pool fee CoinGecko's print excludes); band: no other print in that minute → age-widened, not flagged | $0.048 | $0.315 = 132.6 bps by hand ✓ |
| [5Bicsws1…](https://solscan.io/tx/5Bicsws1fjTEZfTdXEZgvH6PtfTgy6cogJ2HAux5Yv5zFETnag3ndEstTAasCQJVSzFU8PrLyninRWASpDkf8ZfR) sell KITTY, Jupiter → Raydium CPMM | −74,986.548375356 KITTY; wallet +1.227533023 SOL | pool paid 1.229993009 SOL = CoinGecko's record; 2,459,986 lamports (0.2%) forwarded to the fee account | +69 bps, $0.51 | $0.148 | $0.661 = 88.7 bps by hand ✓ |
| [5z8C8tdk…](https://solscan.io/tx/5z8C8tdkStYKczy2fecUJjW4d9Ehj2zEx5KFSAhG91Vk7UvtQTVYaTsHwMTWZYvANKcCvsx6U152XmxYKxdJ8Bhj) sell Chiikawa, Jupiter → PumpSwap | −521,689.745779 Chiikawa; wallet +1.721039266 SOL | pool paid 1.724488242 SOL = CoinGecko's record | +42 bps, $0.44 | $0.207 | $0.644 = 61.8 bps by hand ✓ |

All amounts matched to the last unit, and cost at pool + outside-pool fee equals the hand calculation on the
wallet's net amounts. The unit tests pin these two reviewed trades plus 11 other real transactions to values derived
from their instruction-level transfers (e.g. the Pump.fun sell nets exactly `0.084177961 × (1 − 0.0125)` SOL).

## Limitations

- Pool liquidity, 24h volume and the "size vs pool" figures are today's values, not those at trade time.
- A minute candle is not a tick: in very volatile minutes (memecoins moving 10–30% within a minute) a single
  trade's cost is dominated by noise; the band shows it, and the median is reported next to the volume-weighted mean.
- The tick-level band and the sandwich check only work for trades through CoinGecko's reference pool within its
  24 h / 300-trade feed; others are "not checked" (shown per trade and in the headline).
- CoinGecko prints differ by venue in whether the pool fee is included, so pool fees are part of the execution
  cost; outside-pool fees are detected by transfer pattern (≤ 5% of the leg to an account that never pays back).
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
npm test                       # 74 unit tests (vitest) on real mainnet fixtures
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
src/core/       pure, unit-tested logic: extract.ts (swaps, outside-pool fees), pricing.ts (pool choice, candles,
                band, metrics), mev.ts (trade feed, own-print removal, same-slot sandwich check),
                report.ts (totals, buckets, advice, CSV), coingecko.ts (response parsers), programs.ts
src/client/     api.ts (rate limiter, RPC), pipeline.ts (orchestration), wallet.ts (Wallet Standard)
src/main.ts     UI (vanilla TypeScript, no framework)
worker/         Cloudflare Worker: static assets + /api/cg/* and /api/rpc/* proxy with Cache API
test/           vitest suites + fixtures (real mainnet transactions and CoinGecko responses)
```

## Attribution & license

Price and pool data: [CoinGecko API](https://www.coingecko.com/en/api?utm_source=slipcheck&utm_medium=referral)
(on-chain / GeckoTerminal endpoints). Not affiliated with or endorsed by CoinGecko. MIT licensed, see `LICENSE`.

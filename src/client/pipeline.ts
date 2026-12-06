// Orchestrates one analysis: signatures -> transactions -> swaps -> CoinGecko reference prices -> metrics.
// All math lives in ../core (unit-tested); this file only fetches and wires.

import { cgGet, pool, rpcDirect, rpcGet } from "./api";
import { extractSwap, type ParsedTx } from "../core/extract";
import { parseInfo, parseOhlcv, parsePools, type TokenMeta, type TokenRisk } from "../core/coingecko";
import {
  MAX_REF_AGE_CROSS_SEC,
  MAX_REF_AGE_DIRECT_SEC,
  choosePool,
  computeMetrics,
  crossReference,
  feeAllowanceBps,
  implausible,
  orient,
  referenceAt,
  snapBefore,
  uncovered,
  type Candle,
  type PoolChoice,
  type PoolInfo,
  type Reference,
} from "../core/pricing";
import type { TradeRow } from "../core/report";
import { SOL_MINT, USDC_MINT, USDT_MINT, shortId } from "../core/programs";

export interface Progress {
  phase: "idle" | "signatures" | "transactions" | "pricing" | "risk" | "done" | "error";
  sigTotal: number;
  sigFailed: number;
  txDone: number;
  txTotal: number;
  ignored: number;
  error?: string;
}

export interface AnalysisState {
  wallet: string;
  rows: TradeRow[];
  progress: Progress;
  symbols: Map<string, TokenMeta>;
  risk: Map<string, TokenRisk | "loading" | "error">;
  pools: Map<string, PoolInfo[]>;
  oldest?: number;
  newest?: number;
}

const KNOWN: Record<string, TokenMeta> = {
  [SOL_MINT]: { address: SOL_MINT, symbol: "SOL", name: "Solana" },
  [USDC_MINT]: { address: USDC_MINT, symbol: "USDC", name: "USD Coin" },
  [USDT_MINT]: { address: USDT_MINT, symbol: "USDT", name: "Tether USD" },
};

const OHLCV_LIMIT = 1000;
const RISK_INFO_MAX = 10;

interface Series {
  candles: Map<number, Candle>;
  windows: { from: number; to: number }[];
  failed?: string;
}

export class Analysis {
  state: AnalysisState;
  private series = new Map<string, Series>();
  private poolReq = new Map<string, Promise<PoolInfo[]>>();
  private cancelled = false;

  constructor(wallet: string, private limit: number, private onUpdate: (s: AnalysisState) => void) {
    this.state = {
      wallet,
      rows: [],
      progress: { phase: "idle", sigTotal: 0, sigFailed: 0, txDone: 0, txTotal: 0, ignored: 0 },
      symbols: new Map(Object.entries(KNOWN)),
      risk: new Map(),
      pools: new Map(),
    };
  }

  cancel() {
    this.cancelled = true;
  }

  private emit() {
    if (!this.cancelled) this.onUpdate(this.state);
  }

  symbol(mint: string): string {
    return this.state.symbols.get(mint)?.symbol ?? shortId(mint);
  }

  async run() {
    const st = this.state;
    try {
      st.progress.phase = "signatures";
      this.emit();
      const sigs = await rpcGet<{ signature: string; err: unknown; blockTime: number | null }[]>(
        `/api/rpc/sigs/${st.wallet}?limit=${this.limit}`,
      );
      if (this.cancelled) return;
      st.progress.sigTotal = sigs.length;
      const ok = sigs.filter((s) => !s.err);
      st.progress.sigFailed = sigs.length - ok.length;
      st.progress.txTotal = ok.length;
      st.progress.phase = "transactions";
      this.emit();

      await pool(ok, 5, async (s) => {
        if (this.cancelled) return;
        const tx = await rpcDirect<ParsedTx | null>(
          "getTransaction",
          [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }],
          `/api/rpc/tx/${s.signature}`,
        ).catch(() => null);
        st.progress.txDone++;
        if (!tx) {
          st.progress.ignored++;
        } else {
          const r = extractSwap(tx, st.wallet, s.signature);
          if (r.status === "swap") {
            const o = orient(r.swap);
            st.rows.push({ swap: r.swap, o, baseSymbol: this.symbol(o.base.mint), quoteSymbol: this.symbol(o.quote.mint), status: "pending" });
            st.rows.sort((a, b) => b.swap.blockTime - a.swap.blockTime);
          } else st.progress.ignored++;
        }
        this.emit();
      });
      if (this.cancelled) return;
      if (st.rows.length) {
        st.oldest = Math.min(...st.rows.map((r) => r.swap.blockTime));
        st.newest = Math.max(...st.rows.map((r) => r.swap.blockTime));
      }

      st.progress.phase = "pricing";
      this.emit();
      await this.priceAll();
      if (this.cancelled) return;

      st.progress.phase = "risk";
      this.emit();
      await this.loadRisk();
      st.progress.phase = "done";
      this.emit();
    } catch (e) {
      st.progress.phase = "error";
      st.progress.error = e instanceof Error ? e.message : String(e);
      this.emit();
    }
  }

  // ---------- CoinGecko data ----------

  private pools(mint: string): Promise<PoolInfo[]> {
    let p = this.poolReq.get(mint);
    if (!p) {
      p = cgGet<unknown>(`/api/cg/pools/${mint}`).then((j) => {
        const { pools, tokens } = parsePools(j);
        for (const t of tokens) if (!KNOWN[t.address]) this.state.symbols.set(t.address, t);
        this.state.pools.set(mint, pools);
        return pools;
      });
      this.poolReq.set(mint, p);
    }
    return p;
  }

  /** Make sure candles of a series cover every given trade time (fetching windows of up to 1000 minute candles). */
  private async ensure(key: string, poolAddr: string, token: string, currency: "usd" | "token", times: number[]): Promise<Series> {
    let s = this.series.get(key);
    if (!s) {
      s = { candles: new Map(), windows: [] };
      this.series.set(key, s);
    }
    const now = Math.floor(Date.now() / 1000);
    for (let guard = 0; guard < 8 && !s.failed; guard++) {
      const todo = uncovered(times, s.windows);
      if (!todo.length) break;
      const before = snapBefore(Math.max(...todo), now);
      try {
        const j = await cgGet<unknown>(`/api/cg/ohlcv/${poolAddr}?before=${before}&token=${token}&currency=${currency}&limit=${OHLCV_LIMIT}`);
        const cs = parseOhlcv(j);
        for (const c of cs) s.candles.set(c[0], c);
        const from = cs.length >= OHLCV_LIMIT ? Math.min(...cs.map((c) => c[0])) : -Infinity;
        s.windows.push({ from, to: before });
      } catch (e) {
        s.failed = e instanceof Error ? e.message : String(e);
      }
    }
    return s;
  }

  private ref(s: Series, t: number): Reference | null {
    return referenceAt([...s.candles.values()], t);
  }

  /** USD series for a mint: its highest-volume pool, priced in USD for that token. */
  private async usdRef(mint: string, times: number[]): Promise<Map<number, Reference | null>> {
    const out = new Map<number, Reference | null>();
    const pools = await this.pools(mint).catch(() => [] as PoolInfo[]);
    const byPool = new Map<string, { choice: PoolChoice; ts: number[] }>();
    for (const t of times) {
      const c = choosePool(pools, mint, mint === USDC_MINT ? SOL_MINT : USDC_MINT, t);
      if (!c) {
        out.set(t, null);
        continue;
      }
      const g = byPool.get(c.pool.address) ?? { choice: c, ts: [] };
      g.ts.push(t);
      byPool.set(c.pool.address, g);
    }
    for (const [addr, g] of byPool) {
      const s = await this.ensure(`${addr}|${mint}|usd`, addr, mint, "usd", g.ts);
      for (const t of g.ts) out.set(t, this.ref(s, t));
    }
    return out;
  }

  private async priceAll() {
    const st = this.state;
    const rows = st.rows;
    // SOL/USD first: every trade needs it for fees, most trades for the quote leg.
    const solUsd = await this.usdRef(SOL_MINT, rows.map((r) => r.swap.blockTime));
    // group by base token, most-traded first
    const groups = new Map<string, TradeRow[]>();
    for (const r of rows) groups.set(r.o.base.mint, [...(groups.get(r.o.base.mint) ?? []), r]);
    const order = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
    const quoteUsdCache = new Map<string, Map<number, Reference | null>>();
    quoteUsdCache.set(SOL_MINT, solUsd);

    for (const [mint, grp] of order) {
      if (this.cancelled) return;
      let pools: PoolInfo[] = [];
      try {
        pools = await this.pools(mint);
      } catch (e) {
        for (const r of grp) this.unpriced(r, `CoinGecko has no pool data for this token (${(e as Error).message.slice(0, 60)})`);
        this.emit();
        continue;
      }
      for (const r of grp) {
        r.baseSymbol = this.symbol(r.o.base.mint);
        r.quoteSymbol = this.symbol(r.o.quote.mint);
      }
      // quote USD references for every trade of this group
      const byQuote = new Map<string, number[]>();
      for (const r of grp) byQuote.set(r.o.quote.mint, [...(byQuote.get(r.o.quote.mint) ?? []), r.swap.blockTime]);
      for (const [q, ts] of byQuote) {
        const have = quoteUsdCache.get(q) ?? new Map();
        const missing = ts.filter((t) => !have.has(t));
        if (missing.length) {
          const got = await this.usdRef(q, missing);
          for (const [t, v] of got) have.set(t, v);
        }
        quoteUsdCache.set(q, have);
      }
      for (const r of grp) r.quoteSymbol = this.symbol(r.o.quote.mint);
      // choose a pool per trade, group trades by series
      const plan = new Map<string, { choice: PoolChoice; rows: TradeRow[] }>();
      for (const r of grp) {
        const c = choosePool(pools, mint, r.o.quote.mint, r.swap.blockTime);
        if (!c) {
          this.unpriced(r, "no CoinGecko pool with ≥ $1k liquidity that existed at trade time");
          continue;
        }
        const key = `${c.pool.address}|${c.direct ? "direct" : "usd"}`;
        const g = plan.get(key) ?? { choice: c, rows: [] };
        g.rows.push(r);
        plan.set(key, g);
      }
      for (const { choice, rows: prs } of plan.values()) {
        const times = prs.map((r) => r.swap.blockTime);
        const currency = choice.direct ? "token" : "usd";
        const s = await this.ensure(`${choice.pool.address}|${mint}|${currency}`, choice.pool.address, mint, currency, times);
        for (const r of prs) {
          const t = r.swap.blockTime;
          if (s.failed) {
            this.unpriced(r, `CoinGecko OHLCV unavailable (${s.failed.slice(0, 80)})`);
            continue;
          }
          const baseRef = this.ref(s, t);
          const qUsd = quoteUsdCache.get(r.o.quote.mint)?.get(t) ?? null;
          const sol = solUsd.get(t) ?? null;
          if (!baseRef) {
            this.unpriced(r, "no CoinGecko candle before this trade in the reference pool");
            continue;
          }
          if (!qUsd) {
            this.unpriced(r, `no USD reference for ${r.quoteSymbol} at this minute`);
            continue;
          }
          let ref: Reference;
          if (choice.direct) ref = baseRef;
          else ref = crossReference(baseRef, qUsd);
          const maxAge = choice.direct ? MAX_REF_AGE_DIRECT_SEC : MAX_REF_AGE_CROSS_SEC;
          if (ref.ageSec > maxAge) {
            this.unpriced(r, `reference price is stale (last market trade ${Math.round(ref.ageSec / 60)} min before)`);
            continue;
          }
          if (implausible(r.o.fill, ref)) {
            this.unpriced(r, "fill is > 25% away from every market price in that minute: likely not a market swap, excluded");
            continue;
          }
          r.metrics = computeMetrics({ o: r.o, ref, quoteUsd: qUsd.price, solUsd: sol?.price ?? null, swap: r.swap, poolReserveUsd: choice.pool.reserveUsd, allowanceBps: feeAllowanceBps(r.swap.route) });
          r.pool = choice;
          r.method = choice.direct ? "direct" : "cross";
          r.refAgeSec = ref.ageSec;
          r.status = "priced";
          r.reason = undefined;
        }
        this.emit();
      }
    }
  }

  private unpriced(r: TradeRow, reason: string) {
    r.status = "unpriced";
    r.reason = reason;
  }

  private async loadRisk() {
    // CoinGecko token info for the 10 most-traded tokens (by priced volume) to stay inside the Demo rate limit.
    const vol = new Map<string, number>();
    for (const r of this.state.rows) vol.set(r.o.base.mint, (vol.get(r.o.base.mint) ?? 0) + (r.metrics?.notionalUsd ?? 0));
    const mints = [...vol.entries()].filter(([m]) => !KNOWN[m]).sort((a, b) => b[1] - a[1]).slice(0, RISK_INFO_MAX).map(([m]) => m);
    for (const m of mints) this.state.risk.set(m, "loading");
    this.emit();
    for (const m of mints) {
      if (this.cancelled) return;
      try {
        this.state.risk.set(m, parseInfo(await cgGet<unknown>(`/api/cg/info/${m}`)));
      } catch {
        this.state.risk.set(m, "error");
      }
      this.emit();
    }
  }
}

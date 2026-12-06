import "./style.css";
import { Analysis, type AnalysisState } from "./client/pipeline";
import { setStatsListener, stats } from "./client/api";
import { connectWallet, onWalletsChanged, solanaWallets } from "./client/wallet";
import {
  SHARE_BUCKETS,
  SIZE_BUCKETS,
  advice,
  groupBy,
  priced,
  shareBucket,
  sizeBucket,
  sortByBuckets,
  toCsv,
  totals,
  worst,
  type GroupRow,
  type TradeRow,
} from "./core/report";
import type { TokenRisk } from "./core/coingecko";

/** Public mainnet wallet with frequent DEX swaps (picked from CoinGecko pool trades; see README). */
export const DEMO_WALLET = "C9Qy5tGiVrSx5pX2VYctJgYgCUxPru71m561USh64h1c";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const out = $<HTMLElement>("out");
const form = $<HTMLFormElement>("form");
const input = $<HTMLInputElement>("wallet");
const limitSel = $<HTMLSelectElement>("limit");
const walletMsg = $<HTMLSpanElement>("walletmsg");

let current: Analysis | null = null;
let lastState: AnalysisState | null = null;
let raf = 0;

// ---------------- formatting ----------------
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
function usd(x: number, signed = false): string {
  const a = Math.abs(x);
  const s = a >= 1000 ? a.toLocaleString("en-US", { maximumFractionDigits: 0 }) : a >= 1 ? a.toFixed(2) : a >= 0.01 ? a.toFixed(2) : a === 0 ? "0.00" : a.toPrecision(2);
  const sign = x < 0 ? "−" : signed && x > 0 ? "+" : "";
  return `${sign}$${s}`;
}
function bps(x: number): string {
  const r = Math.round(x);
  return `${r > 0 ? "+" : r < 0 ? "−" : ""}${Math.abs(r).toLocaleString("en-US")} bps`;
}
function sig(x: number, d = 4): string {
  if (!Number.isFinite(x)) return "–";
  if (x === 0) return "0";
  const a = Math.abs(x);
  if (a >= 1e6) return x.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (a >= 1) return x.toLocaleString("en-US", { maximumFractionDigits: Math.max(0, d - Math.floor(Math.log10(a)) - 1) });
  return x.toLocaleString("en-US", { maximumSignificantDigits: d });
}
function amt(x: number): string {
  return sig(x, 5);
}
function when(t: number): string {
  return new Date(t * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
function ago(sec: number): string {
  const d = sec / 86400;
  if (d >= 365) return `${(d / 365).toFixed(1)} y`;
  if (d >= 1) return `${Math.floor(d)} d`;
  const h = sec / 3600;
  return h >= 1 ? `${Math.floor(h)} h` : `${Math.max(1, Math.floor(sec / 60))} min`;
}
const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;
const cgAttr = () =>
  `<a class="cg-attr" href="https://www.coingecko.com/en/api?utm_source=slipcheck&utm_medium=referral" target="_blank" rel="noopener">Data by CoinGecko API <img src="/coingecko-logo.svg" alt="CoinGecko" height="16" /></a>`;

/** Inline SVG: market band (grey), arrival reference (white tick), fill (dot; red if outside the band). */
function bandSvg(r: TradeRow): string {
  const m = r.metrics!;
  const lo = Math.min(m.refLow, m.fill);
  const hi = Math.max(m.refHigh, m.fill);
  const W = 96;
  const H = 14;
  const pad = 5;
  const x = (v: number) => (hi === lo ? W / 2 : pad + ((v - lo) / (hi - lo)) * (W - 2 * pad));
  const col = m.outsideBand ? "#f87171" : m.costBps > 0 ? "#fbbf24" : "#34d399";
  return `<svg class="band" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-label="fill vs market band">
    <rect x="${x(m.refLow).toFixed(1)}" y="4" width="${Math.max(2, x(m.refHigh) - x(m.refLow)).toFixed(1)}" height="6" rx="3" fill="#334155"/>
    <line x1="${x(m.ref).toFixed(1)}" x2="${x(m.ref).toFixed(1)}" y1="1" y2="13" stroke="#e5e7eb" stroke-width="1.5"/>
    <circle cx="${x(m.fill).toFixed(1)}" cy="7" r="3.6" fill="${col}"/></svg>`;
}

// ---------------- rendering ----------------
function schedule(s: AnalysisState) {
  lastState = s;
  (globalThis as unknown as { __slipcheckState: AnalysisState }).__slipcheckState = s;
  if (!raf) raf = requestAnimationFrame(() => {
    raf = 0;
    if (lastState) render(lastState);
  });
}
setStatsListener(() => lastState && schedule(lastState));

function progressPanel(s: AnalysisState): string {
  const p = s.progress;
  const t = totals(s.rows);
  const phases = ["signatures", "transactions", "pricing", "prints", "risk", "done"];
  const idx = phases.indexOf(p.phase);
  const txFrac = p.txTotal ? p.txDone / p.txTotal : 0;
  const priceFrac = t.trades ? (t.priced + t.unpriced) / t.trades : 1;
  const pct = p.phase === "done" ? 100 : p.phase === "signatures" ? 3 : p.phase === "transactions" ? 5 + 45 * txFrac : p.phase === "pricing" ? 50 + 40 * priceFrac : p.phase === "prints" ? 92 : 97;
  const wait = stats.waitingUntil ? Math.max(0, Math.ceil((stats.waitingUntil - Date.now()) / 1000)) : 0;
  const cls = (i: number) => (idx > i || p.phase === "done" ? "on" : idx === i ? "on" : "");
  return `<div class="panel progress">
    <h2><span>Analyzing <span class="mono">${esc(short(s.wallet))}</span></span>
      <span class="right small muted">${p.phase === "done" ? "done" : p.phase === "error" ? "stopped" : "working…"}</span></h2>
    <div class="bar"><div style="width:${pct.toFixed(0)}%"></div></div>
    <div class="steps">
      <span class="${cls(0)}">Signatures <b>${p.sigTotal}</b>${p.sigFailed ? ` (${p.sigFailed} failed tx skipped)` : ""}</span>
      <span class="${cls(1)}">Transactions <b>${p.txDone}/${p.txTotal}</b></span>
      <span class="${cls(1)}">Swaps found <b>${s.rows.length}</b> · not swaps <b>${p.ignored}</b>${p.fetchFailed ? ` · <span class="warn">could not fetch <b>${p.fetchFailed}</b></span>` : ""}</span>
      <span class="${cls(2)}">Priced <b>${t.priced}</b> · unpriced <b>${t.unpriced}</b>${t.pending ? ` · pending <b>${t.pending}</b>` : ""}</span>
      ${p.phase === "prints" ? `<span class="on">Checking other prints &amp; same-slot sandwiches…</span>` : ""}
      <span>CoinGecko calls <b>${stats.cgCalls}</b> (+${stats.cgCacheHits} from cache)</span>
      ${wait ? `<span class="warn">${esc(stats.note)} ${wait}s (Demo plan ≈ 30 calls/min)</span>` : ""}
    </div>
    ${p.error ? `<p class="err">Error: ${esc(p.error)}</p>` : ""}
  </div>`;
}

function kpis(s: AnalysisState): string {
  const t = totals(s.rows);
  if (!t.priced) return "";
  const span = s.oldest && s.newest ? `${when(s.oldest)} – ${when(s.newest)}` : "";
  const fb = t.volumeUsd > 0 ? (t.outsideFeeUsd / t.volumeUsd) * 1e4 : 0;
  const noRef = t.unpriced - t.excluded;
  const mevNote =
    t.sandwichChecked > 0
      ? `checked ${t.sandwichChecked} of ${t.trades} trades in their slot (CoinGecko 24 h trade feed)${t.sandwichPattern ? ` · ${t.sandwichPattern} same-slot pattern, order unverified` : ""}`
      : "no trade could be checked (needs a trade through CoinGecko's reference pool in the last 24 h)";
  let html = `<div class="kpis">
    <div class="kpi"><div class="label">Execution cost at the pool</div>
      <div class="value ${t.costUsd > 0 ? "bad" : "good"}">${usd(t.costUsd)}</div>
      <div class="note">band ${usd(t.costUsdBest)} … ${usd(t.costUsdWorst)} · impact, slippage, pool fees, MEV vs CoinGecko arrival price</div></div>
    <div class="kpi"><div class="label">Volume-weighted cost</div>
      <div class="value ${t.vwBps > 0 ? "bad" : "good"}">${bps(t.vwBps)}</div>
      <div class="note">on ${usd(t.volumeUsd)} priced volume · median trade ${bps(t.medianBps)}</div></div>
    <div class="kpi"><div class="label">Fees outside the pool</div>
      <div class="value ${t.outsideFeeUsd > 0 ? "warn" : ""}">${usd(t.outsideFeeUsd)}</div>
      <div class="note">${bps(fb)} of volume · app/frontend &amp; referral fees, protocol/creator vaults, relay tips${t.outsideFeeUnknown ? ` · ${t.outsideFeeUnknown} not valued` : ""} · all-in ${usd(t.allInCostUsd)}</div></div>
    <div class="kpi"><div class="label">Network fees &amp; tips</div>
      <div class="value">${usd(t.feesUsd)}${t.feesUnknown ? `<span class="muted" style="font-size:14px"> + ${t.feesUnknown} unknown</span>` : ""}</div>
      <div class="note">network ${usd(t.networkFeeUsd)} · priority ${usd(t.priorityFeeUsd)} · Jito tips ${usd(t.tipsUsd)}${t.rentDepositSol > 0 ? ` · refundable rent ${t.rentDepositSol.toFixed(4)} SOL (not a cost)` : ""}</div></div>
    <div class="kpi"><div class="label">Trades</div>
      <div class="value">${t.priced}<span class="muted" style="font-size:15px"> priced</span></div>
      <div class="note">${t.excluded} excluded · ${noRef} without reference${t.pending ? ` · ${t.pending} pending` : ""} · ${esc(span)}</div></div>
    <div class="kpi"><div class="label">Sandwiches found</div>
      <div class="value ${t.sandwiched ? "bad" : "good"}">${t.sandwiched}</div>
      <div class="note">${mevNote} · ${t.outsideBand} fill(s) worse than all other prints (may include fees)</div></div>
  </div>`;
  if (t.excluded > 0) {
    html += `<div class="panel small"><b class="warn">Excluded from totals:</b> ${t.excluded} trade(s), ${usd(t.excludedNotionalUsd)} notional (stale reference or fill &gt; 25% from every print). Priced at their last reference they would add ${usd(t.excludedCostUsd, true)}; <b>worst case including them: ${usd(t.worstInclExcludedUsd)}</b>.</div>`;
  }
  return html;
}

function groupTable(title: string, rows: GroupRow[], note = ""): string {
  if (!rows.length) return "";
  const maxAbs = Math.max(...rows.map((r) => Math.abs(r.vwBps)), 1);
  return `<div class="panel"><h2><span>${esc(title)}</span><span class="right small muted">${esc(note)}</span></h2><div class="tablewrap"><table>
    <thead><tr><th>Group</th><th class="num">Trades</th><th class="num">Volume</th><th class="num">Cost</th><th class="num">VW bps</th><th class="hide-sm"></th></tr></thead><tbody>
    ${rows
      .map(
        (g) => `<tr><td>${esc(g.key)}</td><td class="num">${g.n}</td><td class="num">${usd(g.volumeUsd)}</td><td class="num ${g.costUsd > 0 ? "bad" : "good"}">${usd(g.costUsd)}</td>
        <td class="num">${bps(g.vwBps)}</td><td class="hide-sm" style="width:90px"><div class="hbar"><div class="${g.vwBps < 0 ? "neg" : ""}" style="width:${((Math.abs(g.vwBps) / maxAbs) * 100).toFixed(0)}%"></div></div></td></tr>`,
      )
      .join("")}
    </tbody></table></div></div>`;
}

function riskCell(r: TokenRisk | "loading" | "error" | undefined): string {
  if (!r) return `<span class="muted" title="Token info is loaded for the 10 most-traded tokens">–</span>`;
  if (r === "loading") return `<span class="muted">loading…</span>`;
  if (r === "error") return `<span class="muted">n/a</span>`;
  const pills: string[] = [];
  if (r.gtScore != null) pills.push(`<span class="pill ${r.gtScore >= 70 ? "green" : r.gtScore >= 40 ? "amber" : "red"}" title="GeckoTerminal trust score">GT ${r.gtScore.toFixed(0)}</span>`);
  if (r.mintAuthority) pills.push(`<span class="pill red" title="Mint authority still enabled">mint auth</span>`);
  if (r.freezeAuthority) pills.push(`<span class="pill red" title="Freeze authority still enabled">freeze auth</span>`);
  if (r.honeypot === "yes") pills.push(`<span class="pill red">honeypot</span>`);
  if (r.top10HoldersPct != null) pills.push(`<span class="pill ${r.top10HoldersPct > 50 ? "amber" : ""}" title="Share held by top 10 holders">top10 ${r.top10HoldersPct.toFixed(0)}%</span>`);
  return pills.join(" ") || `<span class="muted">no flags</span>`;
}

function tokenTable(s: AnalysisState): string {
  const groups = groupBy(s.rows, (r) => r.o.base.mint);
  if (!groups.length) return "";
  const now = Date.now() / 1000;
  const rowsHtml = groups
    .map((g) => {
      const any = s.rows.find((r) => r.o.base.mint === g.key && r.pool);
      const sym = any?.baseSymbol ?? short(g.key);
      const pool = any?.pool?.pool;
      return `<tr><td><a href="https://solscan.io/token/${esc(g.key)}" target="_blank" rel="noopener">${esc(sym)}</a></td><td class="num">${g.n}</td>
        <td class="num ${g.costUsd > 0 ? "bad" : "good"}">${usd(g.costUsd)}</td><td class="num">${bps(g.vwBps)}</td>
        <td class="num">${pool ? usd(pool.reserveUsd) : "–"}</td><td class="num">${pool?.createdAt ? ago(now - pool.createdAt) : "–"}</td>
        <td>${riskCell(s.risk.get(g.key))}</td></tr>`;
    })
    .join("");
  return `<div class="panel"><h2><span>By token · liquidity and risk</span><span class="right small muted">pool = CoinGecko reference pool (current liquidity)</span></h2><div class="tablewrap"><table>
    <thead><tr><th>Token</th><th class="num">Trades</th><th class="num">Cost</th><th class="num">VW bps</th><th class="num">Pool liquidity</th><th class="num">Pool age</th><th>CoinGecko token info</th></tr></thead>
    <tbody>${rowsHtml}</tbody></table></div></div>`;
}

function tradeDesc(r: TradeRow): string {
  const o = r.o;
  return `<span class="side-${o.side}">${o.side === "buy" ? "Buy" : "Sell"}</span> ${amt(o.base.amount)} <b>${esc(r.baseSymbol)}</b> ${o.side === "buy" ? "for" : "→"} ${amt(o.quote.amount)} ${esc(r.quoteSymbol)}`;
}

function bandLabel(r: TradeRow): string {
  if (r.bandSource === "other-prints") return "other trades of that minute from CoinGecko's trade feed (your own trade removed)";
  if (r.bandSource === "candle") return "low/high of the trade-minute candle (your trade went through another pool)";
  return "arrival price ± the pool's typical move for the reference age (no independent print in the trade minute)";
}

function outsideFeeCell(r: TradeRow): string {
  const m = r.metrics;
  if (!r.swap.outsideFees.length || !m) return "";
  const what = r.swap.outsideFees
    .map((f) => `${sig(f.amount)} ${f.mint === r.o.quote.mint ? r.quoteSymbol : f.mint === r.o.base.mint ? r.baseSymbol : short(f.mint)}`)
    .join(", ");
  const val = m.outsideFeeUsd == null ? "not valued" : `+${usd(m.outsideFeeUsd)}`;
  return `<div class="small warn" title="Paid outside the pool (app/frontend/referral fee, protocol/creator vault or relay tip): ${esc(what)}">${val} outside pool</div>`;
}

function tradesTable(rows: TradeRow[], title: string, note = ""): string {
  if (!rows.length) return "";
  const body = rows
    .map((r) => {
      const m = r.metrics;
      const link = `<a href="https://solscan.io/tx/${esc(r.swap.signature)}" target="_blank" rel="noopener" title="Open on Solscan">${esc(short(r.swap.signature))} ↗</a>`;
      const venue = `${esc(r.swap.venue)}${r.swap.route.length && !(r.swap.route.length === 1 && r.swap.route[0] === r.swap.venue) ? `<div class="small muted">${esc(r.swap.route.join(" + "))}</div>` : ""}${r.swap.via.length && r.swap.venue !== r.swap.via[0] ? `<div class="small muted">via ${esc(r.swap.via.join(", "))}</div>` : ""}`;
      if (r.status !== "priced" || !m) {
        return `<tr class="${r.status}"><td class="small">${when(r.swap.blockTime)}</td><td>${tradeDesc(r)}</td><td>${venue}</td>
          <td colspan="4" class="small">${r.status === "pending" ? "pricing…" : `<span class="pill${r.excludedMetrics ? " amber" : ""}">${r.excludedMetrics ? "excluded" : "unpriced"}</span> ${esc(r.reason ?? "")}${r.excludedMetrics ? ` <span class="muted">(at last reference: ${bps(r.excludedMetrics.costBps)}, ${usd(r.excludedMetrics.costUsd)})</span>` : ""}`}</td><td>${link}</td></tr>`;
      }
      const qUsd = m.notionalUsd / (r.o.base.amount * m.ref);
      const fillUsd = m.fill * qUsd;
      const refUsd = m.ref * qUsd;
      const flags = [
        r.mev?.status === "sandwiched" ? `<span class="pill red" title="Same address traded right before and after this swap in slot ${r.swap.slot} (front ${esc(r.mev.frontTx ?? "")}, back ${esc(r.mev.backTx ?? "")})">sandwiched by ${esc(short(r.mev.attacker ?? ""))}</span>` : "",
        r.mev?.status === "same-slot-pattern" ? `<span class="pill amber" title="Same address traded both directions in this slot; block order not verified">same-slot pattern</span>` : "",
        m.outsideBand ? `<span class="pill amber" title="Fill ${Math.round(m.beyondBandBps)} bps worse than all other market prints around it (own print removed). Can be pool fees, price impact or MEV.">worse than all other prints</span>` : "",
        r.method === "cross" ? `<span class="pill" title="Reference via USD cross-rate (no pool pairs this token with ${esc(r.quoteSymbol)})">cross</span>` : "",
        m.poolShare != null && m.poolShare >= 0.01 ? `<span class="pill amber" title="Trade size vs reference pool liquidity">${(m.poolShare * 100).toFixed(1)}% of pool</span>` : "",
      ].join(" ");
      return `<tr><td class="small">${when(r.swap.blockTime)}</td><td>${tradeDesc(r)}<div class="small muted">${usd(m.notionalUsd)} notional</div></td><td>${venue}</td>
        <td>${bandSvg(r)}<div class="small muted" title="Pool-side fill vs CoinGecko arrival price, in USD per ${esc(r.baseSymbol)}. Band: ${bandLabel(r)}">fill $${sig(fillUsd)} · mkt $${sig(refUsd)}</div></td>
        <td class="num ${m.costBps > 0 ? "bad" : "good"}">${bps(m.costBps)}<div class="small muted">${bps(m.costBpsBest)} … ${bps(m.costBpsWorst)}</div></td>
        <td class="num ${m.costUsd > 0 ? "bad" : "good"}">${usd(m.costUsd)}</td>
        <td class="num">${m.feesUsd == null ? `<span class="muted" title="no SOL price at that minute">unknown</span>` : usd(m.feesUsd)}${outsideFeeCell(r)}${r.swap.rentDepositLamports ? `<div class="small muted" title="refundable rent for accounts created in this tx (not a cost)">rent ${(r.swap.rentDepositLamports / 1e9).toFixed(4)} SOL</div>` : ""}</td>
        <td>${link}<div>${flags}</div></td></tr>`;
    })
    .join("");
  return `<div class="panel"><h2><span>${esc(title)}</span><span class="right small muted">${note}</span></h2><div class="tablewrap"><table>
    <thead><tr><th>Time</th><th>Trade</th><th>Venue</th><th>Fill vs market</th><th class="num">Cost (band)</th><th class="num">Cost $</th><th class="num">Fees $</th><th>Tx</th></tr></thead>
    <tbody>${body}</tbody></table></div><div class="attrline">${cgAttr()}</div></div>`;
}

function render(s: AnalysisState) {
  const t = totals(s.rows);
  const p = s.progress;
  let html = progressPanel(s);
  if (p.phase !== "signatures" && p.phase !== "transactions" && p.phase !== "idle" && !s.rows.length && p.phase !== "error") {
    html += `<div class="panel">No DEX swaps found in the last ${p.sigTotal} transactions of this wallet. Try a larger window (200) or another wallet.</div>`;
  }
  html += kpis(s);
  if (t.priced >= 1) {
    const adv = advice(s.rows);
    if (adv.length) html += `<div class="panel"><h2>What to change</h2><ul class="advice">${adv.map((a) => `<li>${esc(a)}</li>`).join("")}</ul></div>`;
    const w = worst(s.rows, 5);
    if (w.length) html += tradesTable(w, "Worst 5 trades", "by USD cost");
    html += `<div class="grid2" style="margin-top:16px">
      ${groupTable("By venue", groupBy(s.rows, (r) => r.swap.venue))}
      ${groupTable("By trade size", sortByBuckets(groupBy(s.rows, (r) => sizeBucket(r.metrics.notionalUsd)), SIZE_BUCKETS))}
      ${groupTable("By size vs pool liquidity", sortByBuckets(groupBy(s.rows, (r) => shareBucket(r.metrics.poolShare)), SHARE_BUCKETS), "current liquidity")}
    </div>`;
    html += tokenTable(s);
  }
  if (s.rows.length) {
    html += `<div class="panel toolbar"><button type="button" id="csv">Export CSV</button><button type="button" id="share">Copy share link</button>
      <span class="muted small">${priced(s.rows).length} priced · ${t.unpriced} unpriced or excluded trades are listed but not in the totals.</span></div>`;
    html += tradesTable(s.rows, `All swaps (${s.rows.length})`, "white tick = arrival price · grey = band of other market prints · dot = your pool-side fill");
  }
  out.innerHTML = html;
  $<HTMLButtonElement>("csv")?.addEventListener("click", () => downloadCsv(s));
  $<HTMLButtonElement>("share")?.addEventListener("click", () => {
    navigator.clipboard?.writeText(shareUrl(s.wallet)).then(() => ($<HTMLButtonElement>("share").textContent = "Link copied"));
  });
}

function shareUrl(wallet: string): string {
  const u = new URL(location.href);
  u.search = "";
  u.searchParams.set("wallet", wallet);
  if (limitSel.value !== "50") u.searchParams.set("n", limitSel.value);
  return u.toString();
}

function downloadCsv(s: AnalysisState) {
  const blob = new Blob([toCsv(s.rows)], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `slipcheck-${s.wallet.slice(0, 8)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function start(wallet: string) {
  wallet = wallet.trim();
  if (!B58.test(wallet)) {
    out.innerHTML = `<div class="panel err">That does not look like a Solana address (base58, 32–44 characters).</div>`;
    return;
  }
  current?.cancel();
  input.value = wallet;
  history.replaceState(null, "", shareUrl(wallet));
  stats.cgCalls = 0;
  stats.cgCacheHits = 0;
  stats.rpcCalls = 0;
  const a = new Analysis(wallet, Number(limitSel.value) || 50, schedule);
  current = a;
  schedule(a.state);
  void a.run();
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  start(input.value);
});
$<HTMLButtonElement>("demo").addEventListener("click", () => {
  limitSel.value = "100";
  start(DEMO_WALLET);
});

// ---- optional wallet connect: fills the address only ----
$<HTMLButtonElement>("connect").addEventListener("click", async () => {
  const ws = solanaWallets();
  if (!ws.length) {
    walletMsg.textContent = "No Solana wallet extension found. Paste an address instead.";
    return;
  }
  const pick = async (i: number) => {
    try {
      const addr = await connectWallet(ws[i]);
      if (addr) start(addr);
      walletMsg.textContent = addr ? `Connected ${ws[i].name} (read-only, address only)` : "";
    } catch (e) {
      walletMsg.textContent = `Connect cancelled (${(e as Error).message ?? e})`;
    }
  };
  if (ws.length === 1) return pick(0);
  walletMsg.innerHTML = `<span class="walletpick">${ws.map((w, i) => `<button type="button" class="ghost" data-i="${i}">${esc(w.name)}</button>`).join("")}</span>`;
  walletMsg.querySelectorAll<HTMLButtonElement>("button").forEach((b) => b.addEventListener("click", () => pick(Number(b.dataset.i))));
});
onWalletsChanged(() => undefined);

// ---- shareable URL ----
const params = new URLSearchParams(location.search);
const n = params.get("n");
if (n && ["50", "100", "200"].includes(n)) limitSel.value = n;
const w = params.get("wallet");
if (w) start(w);

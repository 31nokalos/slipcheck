// End-to-end smoke run in headless Chromium: load ?wallet=…, wait for the analysis to finish, print a summary,
// optionally save screenshots. Usage: node scripts/e2e.mjs <baseUrl> <wallet> [n] [shotDir]
import { chromium } from "playwright";
const [base, wallet, n = "50", shotDir] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 2 });
const errors = [];
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("pageerror", (e) => errors.push(String(e)));
const t0 = Date.now();
await page.goto(`${base}/?wallet=${wallet}&n=${n}`);
let firstPriced = null;
for (let i = 0; i < 400; i++) {
  await page.waitForTimeout(1500);
  const txt = await page.locator(".progress").innerText().catch(() => "");
  if (!firstPriced && /Priced (\d+)/.test(txt) && Number(txt.match(/Priced (\d+)/)[1]) > 0) firstPriced = (Date.now() - t0) / 1000;
  if (i % 10 === 0) console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, txt.replace(/\s+/g, " ").slice(0, 300));
  const head = await page.locator(".progress h2 .right").innerText().catch(() => "");
  if (/done|stopped/.test(head)) break;
}
console.log("first priced trade after", firstPriced, "s; total", (Date.now() - t0) / 1000, "s");
console.log((await page.locator(".progress").innerText()).replace(/\s+/g, " "));
console.log((await page.locator(".kpis").innerText().catch(() => "no kpis")).replace(/\n+/g, " | "));
console.log("ADVICE:", (await page.locator(".advice").innerText().catch(() => "none")).replace(/\n+/g, " || "));
if (shotDir) {
  await page.screenshot({ path: `${shotDir}/full.png`, fullPage: true });
}
const log = await page.evaluate(() => globalThis.__slipcheckCgLog);
const kinds = {};
for (const l of log) { const k = l.path.split("/")[3] + (l.hit ? ":hit" : ":miss") + (l.status !== 200 ? ":" + l.status : ""); kinds[k] = (kinds[k] ?? 0) + 1; }
console.log("CG requests:", JSON.stringify(kinds));
if (process.env.LOG) for (const l of log) console.log(l.at, l.status, l.hit ? "HIT " : "MISS", l.path);
if (process.env.ROWS) {
  const rows = await page.evaluate(() => globalThis.__slipcheckState.rows.map((r) => ({ sig: r.swap.signature, t: r.swap.blockTime, venue: r.swap.venue, route: r.swap.route.join("+"), side: r.o.side, base: r.baseSymbol, quote: r.quoteSymbol, b: r.o.base.amount, q: r.o.quote.amount, status: r.status, reason: r.reason, ex: r.excludedMetrics && Math.round(r.excludedMetrics.costBps), mevS: r.mev?.status, mevN: r.mev?.note, method: r.method, pool: r.pool?.pool.dex, poolAddr: r.pool?.pool.address, direct: r.pool?.direct, quoteMint: r.o.quote.mint, baseMint: r.o.base.mint, fee: r.swap.feeLamports, m: r.metrics && { notional: r.metrics.notionalUsd, costUsdFull: r.metrics.costUsd, fill: r.metrics.fill, ref: r.metrics.ref, lo: r.metrics.refLow, hi: r.metrics.refHigh, bps: Math.round(r.metrics.costBps), usd: +r.metrics.notionalUsd.toFixed(2), cost: +r.metrics.costUsd.toFixed(4), out: r.metrics.outsideBand, age: r.refAgeSec, band: r.bandSource, own: r.ownPrintInPool, ofee: r.metrics.outsideFeeUsd, mev: r.mev?.status, mevNote: r.mev?.note } })));
  for (const r of rows) console.log(JSON.stringify(r));
}
console.log("console errors:", errors.slice(0, 10));
await browser.close();

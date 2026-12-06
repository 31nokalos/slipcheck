// Screenshots for the README (headless Chromium). Usage: node scripts/shots.mjs <baseUrl> <wallet> <n> <outDir>
import { chromium } from "playwright";
const [base, wallet, n = "100", outDir] = process.argv.slice(2);
const browser = await chromium.launch();
async function run(viewport, scale) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: scale });
  await page.goto(`${base}/?wallet=${wallet}&n=${n}`);
  for (let i = 0; i < 300; i++) {
    await page.waitForTimeout(1000);
    const head = await page.locator(".progress h2 .right").innerText().catch(() => "");
    if (/done|stopped/.test(head)) break;
  }
  await page.waitForTimeout(500);
  return page;
}
const page = await run({ width: 1360, height: 1000 }, 2);
await page.screenshot({ path: `${outDir}/1-summary.png` });
await page.locator(".advice").scrollIntoViewIfNeeded();
const adv = await page.locator(".panel:has(.advice)").boundingBox();
await page.screenshot({ path: `${outDir}/2-advice-worst.png`, clip: { x: 0, y: adv.y - 10, width: 1360, height: 1000 }, fullPage: true });
const all = await page.locator(".panel:has-text('All swaps')").boundingBox();
await page.screenshot({ path: `${outDir}/3-trades.png`, clip: { x: 0, y: all.y - 10, width: 1360, height: Math.min(1000, all.height + 20) }, fullPage: true });
const mobile = await run({ width: 390, height: 844 }, 3);
await mobile.screenshot({ path: `${outDir}/4-mobile.png` });
await browser.close();
console.log("saved");

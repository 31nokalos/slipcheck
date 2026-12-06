// Save a real mainnet transaction (jsonParsed) as a test fixture.
// Usage: node scripts/fetch-fixture.mjs <signature> <name>
import { writeFileSync } from "node:fs";
const [sig, name] = process.argv.slice(2);
if (!sig || !name) {
  console.error("usage: node scripts/fetch-fixture.mjs <signature> <name>");
  process.exit(1);
}
const RPCS = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"];
for (let i = 0; i < 6; i++) {
  const r = await fetch(RPCS[i % 2], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }] }),
  });
  if (r.ok) {
    const j = await r.json();
    if (j.result) {
      writeFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), JSON.stringify(j.result, null, 1));
      console.log(`saved test/fixtures/${name}.json`);
      process.exit(0);
    }
  }
  await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
}
console.error("not found");
process.exit(1);

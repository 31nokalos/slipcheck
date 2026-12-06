// SlipCheck worker: serves the static frontend (Workers static assets) and proxies
//   /api/cg/*  -> CoinGecko API (on-chain endpoints, Demo key kept server-side as secret CG_DEMO_KEY)
//   /api/rpc/* -> Solana JSON-RPC (public endpoints, fallback + backoff on 429)
// Every upstream answer that cannot change any more (old candles, confirmed transactions) is cached with the
// Cache API so that repeated analyses cost no CoinGecko calls. Same-origin only (no CORS headers).

export interface Env {
  ASSETS: Fetcher;
  CG_DEMO_KEY?: string;
  SOLANA_RPC?: string;
  SOLANA_RPC_FALLBACK?: string;
}

const CG_BASE = "https://api.coingecko.com/api/v3";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIG = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...extra } });
}

async function cached(cacheUrl: string, ctx: ExecutionContext, fetcher: () => Promise<{ res: Response; ttl: number }>): Promise<Response> {
  const cache = caches.default;
  const key = new Request(cacheUrl, { method: "GET" });
  const hit = await cache.match(key);
  if (hit) {
    const r = new Response(hit.body, hit);
    r.headers.set("X-Cache", "HIT");
    return r;
  }
  const { res, ttl } = await fetcher();
  if (res.ok && ttl > 0) {
    const copy = new Response(res.body, res);
    copy.headers.set("Cache-Control", `public, max-age=${ttl}`);
    copy.headers.set("X-Cache", "MISS");
    ctx.waitUntil(cache.put(key, copy.clone()));
    return copy;
  }
  res.headers.set("X-Cache", "MISS");
  return res;
}

async function coingecko(env: Env, path: string): Promise<Response> {
  if (!env.CG_DEMO_KEY) return json({ error: "server not configured: CG_DEMO_KEY secret missing" }, 500);
  const r = await fetch(CG_BASE + path, { headers: { "x-cg-demo-api-key": env.CG_DEMO_KEY, Accept: "application/json", "User-Agent": "slipcheck/1.0" } });
  const text = await r.text();
  if (!r.ok) {
    const status = r.status === 429 ? 429 : r.status === 404 ? 404 : r.status === 401 ? 403 : 502;
    const extra: Record<string, string> = {};
    if (status === 429) extra["Retry-After"] = r.headers.get("Retry-After") ?? "20";
    return json({ error: "coingecko", status: r.status, detail: text.slice(0, 300) }, status, extra);
  }
  return new Response(text, { status: 200, headers: { "Content-Type": "application/json", "X-Data-Source": "CoinGecko API" } });
}

async function rpc(env: Env, method: string, params: unknown[]): Promise<Response> {
  const endpoints = [env.SOLANA_RPC || "https://solana-rpc.publicnode.com", env.SOLANA_RPC_FALLBACK || "https://api.mainnet-beta.solana.com"];
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  let last = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    const url = endpoints[attempt % endpoints.length];
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      const text = await r.text();
      if (r.ok && text.includes('"result"')) {
        return new Response(text, { status: 200, headers: { "Content-Type": "application/json" } });
      }
      last = `${r.status} ${text.slice(0, 200)}`;
    } catch (e) {
      last = String(e).slice(0, 200);
    }
    await new Promise((res) => setTimeout(res, 300 * 2 ** attempt));
  }
  return json({ error: "rpc", detail: last }, 503, { "Retry-After": "5" });
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
    const parts = url.pathname.split("/").filter(Boolean); // ["api", group, route, id]
    const q = url.searchParams;
    const origin = url.origin;
    const now = Math.floor(Date.now() / 1000);
    try {
      if (parts[1] === "health") return json({ ok: true, coingecko: env.CG_DEMO_KEY ? "demo-key" : "missing", data: "Data by CoinGecko API" });

      if (parts[1] === "cg") {
        const route = parts[2];
        const id = parts[3] ?? "";
        if (!B58.test(id)) return json({ error: "bad address" }, 400);
        if (route === "pools") {
          // Pools of a token, ranked by 24h volume, with token metadata (symbols, decimals).
          return cached(`${origin}/api/cg/pools/${id}`, ctx, async () => ({
            res: await coingecko(env, `/onchain/networks/solana/tokens/${id}/pools?page=1&sort=h24_volume_usd_desc&include=base_token,quote_token`),
            ttl: 900,
          }));
        }
        if (route === "trades") {
          // Last 24 h / 300 trades of a pool: tick-level prints for the own-print exclusion and the sandwich check.
          return cached(`${origin}/api/cg/trades/${id}`, ctx, async () => ({ res: await coingecko(env, `/onchain/networks/solana/pools/${id}/trades`), ttl: 120 }));
        }
        if (route === "info") {
          return cached(`${origin}/api/cg/info/${id}`, ctx, async () => ({ res: await coingecko(env, `/onchain/networks/solana/tokens/${id}/info`), ttl: 3600 }));
        }
        if (route === "ohlcv") {
          const before = Number(q.get("before"));
          const token = q.get("token") ?? "base";
          const currency = q.get("currency") === "token" ? "token" : "usd";
          const limit = Math.min(1000, Math.max(1, Number(q.get("limit") ?? 1000) | 0));
          if (!Number.isInteger(before) || before < 1_500_000_000 || before > now + 3600) return json({ error: "bad before" }, 400);
          if (!(token === "base" || token === "quote" || B58.test(token))) return json({ error: "bad token" }, 400);
          // Candles that ended more than 10 minutes ago never change: cache for 30 days; recent windows 30 s.
          const ttl = before < now - 600 ? 30 * 86400 : 30;
          return cached(`${origin}/api/cg/ohlcv/${id}?before=${before}&token=${token}&currency=${currency}&limit=${limit}`, ctx, async () => ({
            res: await coingecko(env, `/onchain/networks/solana/pools/${id}/ohlcv/minute?aggregate=1&before_timestamp=${before}&limit=${limit}&currency=${currency}&token=${token}`),
            ttl,
          }));
        }
        return json({ error: "not found" }, 404);
      }

      if (parts[1] === "rpc") {
        const route = parts[2];
        const id = parts[3] ?? "";
        if (route === "sigs") {
          if (!B58.test(id)) return json({ error: "bad address" }, 400);
          const limit = Math.min(1000, Math.max(1, Number(q.get("limit") ?? 50) | 0));
          const before = q.get("before");
          if (before && !SIG.test(before)) return json({ error: "bad before" }, 400);
          const opts: Record<string, unknown> = { limit, commitment: "confirmed" };
          if (before) opts.before = before;
          return cached(`${origin}/api/rpc/sigs/${id}?limit=${limit}&before=${before ?? ""}`, ctx, async () => ({ res: await rpc(env, "getSignaturesForAddress", [id, opts]), ttl: 15 }));
        }
        if (route === "block") {
          // Ordered signatures of a block (to verify front-run < victim < back-run); fallback for the browser.
          const slot = Number(id);
          if (!Number.isInteger(slot) || slot <= 0) return json({ error: "bad slot" }, 400);
          return cached(`${origin}/api/rpc/block/${slot}`, ctx, async () => ({
            res: await rpc(env, "getBlock", [slot, { transactionDetails: "signatures", rewards: false, maxSupportedTransactionVersion: 0, commitment: "confirmed" }]),
            ttl: 86400,
          }));
        }
        if (route === "tx") {
          if (!SIG.test(id)) return json({ error: "bad signature" }, 400);
          return cached(`${origin}/api/rpc/tx/${id}`, ctx, async () => {
            const res = await rpc(env, "getTransaction", [id, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
            // Only cache found transactions (result != null). Confirmed transactions are immutable.
            const peek = res.ok ? await res.clone().text() : "";
            const found = res.ok && !peek.includes('"result":null');
            return { res, ttl: found ? 7 * 86400 : 0 };
          });
        }
        return json({ error: "not found" }, 404);
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: "internal", detail: String(e).slice(0, 200) }, 500);
    }
  },
};

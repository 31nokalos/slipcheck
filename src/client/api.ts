// Browser-side access to the worker's /api routes with a CoinGecko rate limiter (Demo plan ≈ 30 calls/min)
// and retry/backoff for both CoinGecko and Solana RPC.

export interface ApiStats {
  cgCalls: number;
  cgCacheHits: number;
  rpcCalls: number;
  waitingUntil: number; // ms epoch while backing off for a rate limit, else 0
  note: string;
}

export const stats: ApiStats = { cgCalls: 0, cgCacheHits: 0, rpcCalls: 0, waitingUntil: 0, note: "" };
/** Request log for debugging / the e2e script (path, HTTP status, cache hit, ms since page load). */
export const cgLog: { path: string; status: number; hit: boolean; at: number }[] = [];
(globalThis as unknown as { __slipcheckCgLog: typeof cgLog }).__slipcheckCgLog = cgLog;
let onStats: () => void = () => {};
export function setStatsListener(fn: () => void) {
  onStats = fn;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Minimum spacing between CoinGecko calls that actually hit CoinGecko (cache misses). */
const CG_SPACING_MS = 2200;
let cgChain: Promise<unknown> = Promise.resolve();
let cgNextAt = 0;

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function waitWithNote(ms: number, note: string) {
  stats.waitingUntil = Date.now() + ms;
  stats.note = note;
  onStats();
  await sleep(ms);
  stats.waitingUntil = 0;
  stats.note = "";
  onStats();
}

/** GET a CoinGecko-backed route. Calls are serialized; cache hits do not consume rate budget. */
export function cgGet<T>(path: string): Promise<T> {
  const run = async (): Promise<T> => {
    for (let attempt = 0; attempt < 6; attempt++) {
      const wait = cgNextAt - Date.now();
      if (wait > 0) await sleep(wait);
      const r = await fetch(path);
      const hit = r.headers.get("X-Cache") === "HIT";
      cgLog.push({ path, status: r.status, hit, at: Math.round(performance.now()) });
      if (hit) stats.cgCacheHits++;
      else {
        stats.cgCalls++;
        cgNextAt = Date.now() + CG_SPACING_MS;
      }
      onStats();
      if (r.status === 429) {
        const ra = Number(r.headers.get("Retry-After") ?? "20");
        await waitWithNote(Math.min(60, Math.max(5, ra)) * 1000, "CoinGecko rate limit reached, waiting");
        continue;
      }
      if (r.status >= 500 && r.status !== 503) {
        await sleep(1500 * (attempt + 1));
        if (attempt < 2) continue;
      }
      if (!r.ok) {
        let detail = "";
        try {
          detail = JSON.stringify(await r.json()).slice(0, 200);
        } catch {
          /* ignore */
        }
        throw new ApiError(r.status, `CoinGecko ${r.status} ${detail}`);
      }
      return (await r.json()) as T;
    }
    throw new ApiError(429, "CoinGecko rate limit: gave up after retries");
  };
  const p = cgChain.then(run, run);
  cgChain = p.catch(() => undefined);
  return p;
}

/** GET a Solana RPC route via the worker, with retries. Returns the JSON-RPC `result`. */
export async function rpcGet<T>(path: string): Promise<T> {
  let last = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    stats.rpcCalls++;
    onStats();
    try {
      const r = await fetch(path);
      if (r.ok) {
        const j = (await r.json()) as { result?: T; error?: unknown };
        if ("result" in j) return j.result as T;
        last = JSON.stringify(j.error ?? j).slice(0, 200);
      } else {
        last = `${r.status}`;
        if (r.status === 400) throw new ApiError(400, `RPC request rejected: ${await r.text()}`);
      }
    } catch (e) {
      if (e instanceof ApiError) throw e;
      last = String(e);
    }
    await sleep(800 * 2 ** attempt);
  }
  throw new ApiError(503, `Solana RPC unavailable (${last})`);
}

/** Public RPC endpoints the browser can call directly (both send CORS headers). */
export const PUBLIC_RPCS = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"];

/**
 * JSON-RPC call straight from the browser to a public endpoint (the user's own IP, so no shared rate limit),
 * falling back to the worker proxy (`fallbackPath`, cached at the edge) when the public endpoints refuse.
 */
export async function rpcDirect<T>(method: string, params: unknown[], fallbackPath: string): Promise<T> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  for (let attempt = 0; attempt < 4; attempt++) {
    const url = PUBLIC_RPCS[attempt % PUBLIC_RPCS.length];
    stats.rpcCalls++;
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      if (r.ok) {
        const j = (await r.json()) as { result?: T; error?: unknown };
        if ("result" in j && j.result !== undefined) return j.result as T;
      }
    } catch {
      /* network / CORS error: try the next endpoint */
    }
    await sleep(400 * (attempt + 1));
  }
  return rpcGet<T>(fallbackPath);
}

/** Run `fn` over items with at most `n` in flight. */
export async function pool<T>(items: T[], n: number, fn: (x: T, i: number) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      await fn(items[k], k);
    }
  });
  await Promise.all(workers);
}

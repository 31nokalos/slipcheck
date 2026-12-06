// Parsers for CoinGecko on-chain API responses (pure).

import type { Candle, PoolInfo } from "./pricing";

export interface TokenMeta {
  address: string;
  symbol: string;
  name: string;
  decimals?: number;
  image?: string | null;
}

interface CgPoolsResponse {
  data?: {
    id: string;
    attributes: {
      address: string;
      name: string;
      reserve_in_usd: string | null;
      pool_created_at: string | null;
      volume_usd?: { h24?: string | null };
    };
    relationships: {
      base_token: { data: { id: string } };
      quote_token: { data: { id: string } };
      dex: { data: { id: string } };
    };
  }[];
  included?: { id: string; type: string; attributes: { address: string; symbol: string; name: string; decimals?: number; image_url?: string | null } }[];
}

/** "solana_<mint>" -> "<mint>" */
export function stripNetwork(id: string): string {
  const i = id.indexOf("_");
  return i >= 0 ? id.slice(i + 1) : id;
}

export function parsePools(json: unknown): { pools: PoolInfo[]; tokens: TokenMeta[] } {
  const j = json as CgPoolsResponse;
  const pools: PoolInfo[] = (j.data ?? []).map((p) => ({
    address: p.attributes.address,
    name: p.attributes.name,
    dex: p.relationships.dex.data.id,
    baseMint: stripNetwork(p.relationships.base_token.data.id),
    quoteMint: stripNetwork(p.relationships.quote_token.data.id),
    reserveUsd: Number(p.attributes.reserve_in_usd ?? 0),
    volume24hUsd: Number(p.attributes.volume_usd?.h24 ?? 0),
    createdAt: p.attributes.pool_created_at ? Math.floor(Date.parse(p.attributes.pool_created_at) / 1000) : null,
  }));
  const tokens: TokenMeta[] = (j.included ?? [])
    .filter((x) => x.type === "token")
    .map((x) => ({ address: x.attributes.address, symbol: x.attributes.symbol, name: x.attributes.name, decimals: x.attributes.decimals, image: x.attributes.image_url }));
  return { pools, tokens };
}

export function parseOhlcv(json: unknown): Candle[] {
  const list = (json as { data?: { attributes?: { ohlcv_list?: number[][] } } })?.data?.attributes?.ohlcv_list ?? [];
  return list
    .filter((c) => Array.isArray(c) && c.length >= 5 && c.slice(0, 5).every((x) => typeof x === "number" && Number.isFinite(x)))
    .map((c) => [c[0], c[1], c[2], c[3], c[4], c[5] ?? 0] as Candle);
}

export interface TokenRisk {
  gtScore: number | null;
  mintAuthority: boolean | null;
  freezeAuthority: boolean | null;
  honeypot: string | null; // "yes" | "no" | "unknown"
  top10HoldersPct: number | null;
  holders: number | null;
  verified: boolean | null;
}

export function parseInfo(json: unknown): TokenRisk {
  const a = ((json as { data?: { attributes?: Record<string, unknown> } })?.data?.attributes ?? {}) as Record<string, any>;
  const yn = (v: unknown) => (v === "yes" ? true : v === "no" ? false : null);
  const top10 = a.holders?.distribution_percentage?.top_10;
  return {
    gtScore: typeof a.gt_score === "number" ? a.gt_score : null,
    mintAuthority: yn(a.mint_authority),
    freezeAuthority: yn(a.freeze_authority),
    honeypot: typeof a.is_honeypot === "string" ? a.is_honeypot : a.is_honeypot === true ? "yes" : a.is_honeypot === false ? "no" : null,
    top10HoldersPct: top10 != null && Number.isFinite(Number(top10)) ? Number(top10) : null,
    holders: typeof a.holders?.count === "number" ? a.holders.count : null,
    verified: typeof a.gt_verified === "boolean" ? a.gt_verified : null,
  };
}

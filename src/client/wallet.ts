// Optional wallet connect (Wallet Standard), used only to read the public address. Never signs anything.
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";

type ConnectFeature = { "standard:connect": { connect: (input?: { silent?: boolean }) => Promise<{ accounts: readonly WalletAccount[] }> } };

export function solanaWallets(): Wallet[] {
  return getWallets()
    .get()
    .filter((w) => "standard:connect" in w.features && w.chains.some((c) => c.startsWith("solana:")));
}

export async function connectWallet(w: Wallet): Promise<string | null> {
  const f = (w.features as unknown as ConnectFeature)["standard:connect"];
  const { accounts } = await f.connect();
  const acc = accounts.find((a) => a.chains.some((c) => c.startsWith("solana:"))) ?? accounts[0];
  return acc?.address ?? null;
}

export function onWalletsChanged(fn: () => void): void {
  const api = getWallets();
  api.on("register", fn);
  api.on("unregister", fn);
}

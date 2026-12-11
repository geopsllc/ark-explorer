/**
 * Named addresses that are not validators: the protocol's donation addresses (every block's
 * reward pays 5% to each, /network/configuration `donations`).
 */
export type KnownType = "exchange" | "team" | "contract";
export interface KnownWallet {
  address: string;
  name: string;
  type: KnownType;
}

export const known = $state({
  list: [
    { address: "tice1pasmy4t9zzaw4az9wnws69ryzzu3g8lmw8vx6z5v05529caccuyqs4w0gz", name: "Donation address 1", type: "contract" },
    { address: "tice1m9wm88uw5g7g9dxxr3yyqm2r6rxc455ed35ns72r8xenuj2srspscu45ls", name: "Donation address 2", type: "contract" },
  ] as KnownWallet[],
});
const byAddress = new Map(known.list.map((k) => [k.address, k]));

export function knownWallet(address: string | undefined | null): KnownWallet | undefined {
  return address ? byAddress.get(address.toLowerCase()) : undefined;
}

export function knownByName(name: string): KnownWallet | undefined {
  const n = name.trim().toLowerCase();
  return known.list.find((k) => k.name.toLowerCase() === n);
}

/** Kept for App.svelte: nothing to load. */
export function startKnown() {}

export const knownLabel = (k: KnownWallet) => (k.type === "contract" ? "protocol" : k.type === "team" ? "team" : "exchange");

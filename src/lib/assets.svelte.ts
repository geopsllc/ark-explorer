/**
 * Native assets (Seedbed): the registry of every asset on the chain (ROOT included), from the
 * relay's /asset/list (the indexer has no asset routes). One request per page of 100, loaded only
 * by pages that show a native asset, and cached for 5 minutes.
 */
import { relay } from "./api";

export const ROOT_ID = "0".repeat(64);
export const isRootAsset = (id: string | undefined | null) => !id || /^0+$/.test(id);

export interface AssetInfo {
  id: string;
  name: string;
  symbol: string;
  decimals: number;
  /** in circulation (issued − burned − moved out), base units */
  supply: string;
  issued: string;
  burned: string;
  /** moved to another chain (ASSET_EXIT), base units */
  migratedOut: string;
  /** held in open time locks and hash locks, base units */
  locked: string;
  /** "fixed", "protocol", … */
  policy?: string;
  creator?: string;
  createdHeight?: number;
  createdTx?: string;
  /** who may change it ("protocol" for ROOT), and a handover proposed but not accepted yet */
  authority?: string;
  pendingAuthority?: string;
  metadata?: { uri: string; contentHash?: string } | null;
}

export const assetReg = $state<{ byId: Record<string, AssetInfo>; loaded: boolean }>({ byId: {}, loaded: false });

function mapAsset(a: any): AssetInfo {
  const auth = a.authorities?.asset;
  return {
    id: String(a.currency?.metadata?.asset_id ?? ROOT_ID),
    name: String(a.name ?? a.currency?.symbol ?? ""),
    symbol: String(a.currency?.symbol ?? "?"),
    decimals: Number(a.currency?.decimals ?? 0),
    supply: String(a.supply ?? "0"),
    issued: String(a.counters?.issued ?? a.supply ?? "0"),
    burned: String(a.counters?.burned ?? "0"),
    migratedOut: String(a.counters?.migrated_out ?? "0"),
    locked: String(a.locked ?? "0"),
    policy: a.supply_policy ? String(a.supply_policy) : undefined,
    creator: a.created?.creator,
    createdHeight: a.created?.height,
    createdTx: a.created?.transaction_identifier?.hash,
    authority: typeof auth === "object" && auth ? auth.holder : auth,
    pendingAuthority: typeof auth === "object" && auth ? (auth.pending?.holder ?? auth.pending ?? undefined) : undefined,
    metadata: a.metadata ? { uri: String(a.metadata.uri ?? ""), contentHash: a.metadata.content_hash } : null,
  };
}

let loading: Promise<void> | null = null;
let loadedAt = 0;

/** Load (or refresh) the registry; concurrent callers share one load. */
export function loadAssets(force = false): Promise<void> {
  if (loading && !force && Date.now() - loadedAt < 300_000) return loading;
  loadedAt = Date.now();
  loading = (async () => {
    const byId: Record<string, AssetInfo> = {};
    for (let offset = 0; offset < 10_000; ) {
      const r = await relay("/asset/list", { offset, limit: 100 }, "background");
      const got: any[] = r.assets ?? [];
      for (const a of got) {
        const m = mapAsset(a);
        byId[m.id] = m;
      }
      // the answer carries total_count, no next_offset
      offset += got.length;
      if (!got.length || offset >= Number(r.total_count ?? 0)) break;
    }
    assetReg.byId = byId;
    assetReg.loaded = true;
  })();
  loading.catch(() => {
    loading = null;
  });
  return loading;
}

/** An asset's record, if loaded. */
export const assetOf = (id: string | undefined | null): AssetInfo | undefined => assetReg.byId[isRootAsset(id) ? ROOT_ID : id!];

/** The symbol to show for an asset id (ROOT's own glyph is the Sym component; this is text). */
export const assetSymbol = (id: string | undefined | null, fallback = "?") => (isRootAsset(id) ? "ROOT" : (assetOf(id)?.symbol ?? fallback));

/**
 * Base units as text in the asset's decimals: grouped whole part, the fraction trimmed of zeros
 * and cut (not rounded) at `maxFrac` digits; dust below that shows in full.
 */
export function unitsText(value: string | bigint, decimals: number, maxFrac = 6): string {
  let v = typeof value === "bigint" ? value : BigInt(value || "0");
  const neg = v < 0n;
  if (neg) v = -v;
  const d = 10n ** BigInt(decimals);
  const whole = (v / d).toLocaleString("en-US");
  let frac = decimals ? (v % d).toString().padStart(decimals, "0") : "";
  const cut = frac.slice(0, maxFrac).replace(/0+$/, "");
  frac = cut || (v / d === 0n ? frac.replace(/0+$/, "") : "");
  return (neg ? "-" : "") + whole + (frac ? "." + frac : "");
}

/** Every asset, ROOT first, then oldest first. */
export const assetList = () =>
  Object.values(assetReg.byId).sort((a, b) => (isRootAsset(a.id) ? -1 : isRootAsset(b.id) ? 1 : (a.createdHeight ?? 0) - (b.createdHeight ?? 0)));

/** An asset by id, or by symbol when only one asset has it (symbols need not be unique). */
export function findAsset(q: string): AssetInfo | undefined {
  const s = q.trim();
  if (/^[0-9a-f]{64}$/i.test(s)) return assetOf(s.toLowerCase());
  const hits = Object.values(assetReg.byId).filter((a) => a.symbol.toLowerCase() === s.toLowerCase());
  return hits.length === 1 ? hits[0] : undefined;
}

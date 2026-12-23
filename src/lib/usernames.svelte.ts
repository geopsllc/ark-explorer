/**
 * Registered account names, by address, from the indexer's /name/list (alphabetical, 100 per request,
 * the current holder after a claim). The list grows with the network, so it is read whole once a day at
 * most; in between, live blocks and two searches for what came since (one per type) keep it current.
 * An account holds one name at most, and a name moves in one way only: NAME_CLAIM.
 */
import { indexer } from "./api";
import { firstLoad, live, onGap, onNewBlocks } from "./live.svelte";
import { STORE } from "./site";
import { load, save } from "./storage";
import type { Transaction } from "./types";

const FULL_TTL = 24 * 3600_000;
const CATCH_UP_MS = 30 * 60_000;
/** A cap for a large network: names past it show as addresses (the search still finds them). */
const MAX_NAMES = 5000;
const TYPES = ["NAME_REGISTER", "NAME_CLAIM"];
const key = () => `${STORE}:names`;

interface Row {
  address: string;
  name: string;
}
interface Saved {
  /** when the whole list was read */
  at: number;
  /** current up to this height */
  height: number;
  rows: Row[];
}

const byAddress = new Map<string, string>();
const byName = new Map<string, string>();
const state = $state({ version: 0 });
let readAt = 0;
let height = 0;

/** The name an address holds, if any. Reads a version so templates re-render. */
export function usernameOf(address: string | undefined | null): string | undefined {
  void state.version;
  return address ? byAddress.get(address.toLowerCase()) : undefined;
}

/** Every known name with its holder. */
export function usernames(): Row[] {
  void state.version;
  return [...byAddress].map(([address, name]) => ({ address, name }));
}

/** Oldest first: a claimed name leaves the account that held it. */
function apply(rows: Row[]) {
  for (const r of rows) {
    if (!r.address || !r.name) continue;
    const address = r.address.toLowerCase();
    const holder = byName.get(r.name);
    if (holder && holder !== address) byAddress.delete(holder);
    byAddress.set(address, r.name);
    byName.set(r.name, address);
  }
  state.version++;
}

const persist = () => save(key(), { at: readAt, height, rows: usernames() } satisfies Saved);
const fromTx = (t: any): Row => ({ address: String(t?.metadata?.sender ?? t?.sender ?? ""), name: String(t?.metadata?.body?.name ?? t?.body?.name ?? "") });

async function loadAll() {
  const rows: Row[] = [];
  let block: { index: number; hash: string } | undefined;
  for (let offset = 0; offset < MAX_NAMES; ) {
    // the first page's block on the others too: one view of the list
    const r = await indexer("/name/list", { offset, limit: 100, ...(block ? { block_identifier: block } : {}) }, "background");
    block ??= r.block_identifier;
    for (const n of (r.names ?? []) as any[]) rows.push({ address: String(n.holder ?? ""), name: String(n.name ?? "") });
    if (r.next_offset === undefined || r.next_offset === null) break;
    offset = Number(r.next_offset);
  }
  byAddress.clear();
  byName.clear();
  apply(rows);
  readAt = Date.now();
  height = Number(block?.index ?? 0);
  persist();
}

/** The names registered or claimed after `height`. */
async function catchUp() {
  const rows: (Row & { height: number })[] = [];
  // complete up to the older of the two answers' tips
  let tip = Infinity;
  for (const type of TYPES) {
    const r = await indexer("/search/transactions", { type, min_block: height + 1, limit: 100 }, "background");
    if (Number(r.total_count ?? 0) > 100) return loadAll();
    for (const e of (r.transactions ?? []) as any[]) rows.push({ ...fromTx(e.transaction), height: Number(e.block_identifier?.index ?? 0) });
    tip = Math.min(tip, Number(r.block_identifier?.index ?? height));
  }
  apply(rows.sort((a, b) => a.height - b.height));
  height = Math.max(height, tip);
  persist();
}

let started = false;
export function startUsernames() {
  if (started) return;
  started = true;
  const cached = load<Saved>(key());
  if (cached?.rows?.length && cached.height) {
    apply(cached.rows);
    readAt = cached.at;
    height = cached.height;
  }
  let checked = 0;
  const refresh = async (): Promise<void> => {
    try {
      checked = Date.now();
      await (Date.now() - readAt > FULL_TTL ? loadAll() : catchUp());
    } catch {
      setTimeout(refresh, 60_000);
    }
  };
  // after the first blocks: these share the indexer's heavy-read lane
  void firstLoad.then(() => {
    // nothing can be missing when the blocks on screen reach back to the last check
    if (!readAt || !live.blocks.length || live.blocks[live.blocks.length - 1].height > height) void refresh();
  });
  setInterval(() => {
    if (!document.hidden && Date.now() - checked > CATCH_UP_MS - 1000) void refresh();
  }, CATCH_UP_MS);
  onGap(() => void refresh());
  onNewBlocks((_b, txs: Transaction[]) => {
    const fresh = txs.filter((t) => TYPES.includes(t.typeName)).map(fromTx);
    if (fresh.length) apply(fresh);
  });
}

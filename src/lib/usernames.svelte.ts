/**
 * Registered account names (NAME_REGISTER / NAME_CLAIM), by address. The API has no names list,
 * but a transaction search by type returns every registration with its sender and, in the body,
 * the name: one search per 100 registrations (17 on the testnet as of 2026-12-14). Loaded once,
 * cached for TTL, and kept current from live blocks. A later registration by the same address
 * replaces its earlier name. Names cannot be transferred or released on the chain today; if that
 * changes, this needs the indexer's own names route.
 */
import { indexer } from "./api";
import { firstLoad, onNewBlocks } from "./live.svelte";
import { STORE } from "./site";
import { load, save } from "./storage";
import type { Transaction } from "./types";

const TTL = 30 * 60_000;
const TYPES = ["NAME_REGISTER", "NAME_CLAIM"];
const key = () => `${STORE}:usernames`;

const byAddress = new Map<string, string>();
const state = $state({ version: 0 });

/** The name an address registered, if any. Reads a version so templates re-render. */
export function usernameOf(address: string | undefined | null): string | undefined {
  void state.version;
  return address ? byAddress.get(address.toLowerCase()) : undefined;
}

function apply(rows: { sender: string; name: string }[]) {
  for (const r of rows) if (r.sender && r.name) byAddress.set(r.sender.toLowerCase(), r.name);
  state.version++;
}

const fromTx = (t: any) => ({ sender: String(t?.metadata?.sender ?? t?.sender ?? ""), name: String(t?.metadata?.body?.name ?? t?.body?.name ?? "") });

async function loadAll() {
  const rows: { sender: string; name: string; height: number }[] = [];
  for (const type of TYPES) {
    for (let offset = 0; offset < 5000; offset += 100) {
      const r = await indexer("/search/transactions", { type, offset, limit: 100 }, "background");
      const got = (r.transactions ?? []) as any[];
      for (const e of got) rows.push({ ...fromTx(e.transaction), height: Number(e.block_identifier?.index ?? 0) });
      if (got.length < 100) break;
    }
  }
  rows.sort((a, b) => a.height - b.height); // oldest first, so a newer registration wins
  byAddress.clear();
  apply(rows);
  save(key(), { at: Date.now(), rows: rows.map(({ sender, name }) => ({ sender, name })) });
}

let started = false;
export function startUsernames() {
  if (started) return;
  started = true;
  const cached = load<{ at: number; rows: { sender: string; name: string }[] }>(key());
  if (cached?.rows) apply(cached.rows);
  const reload = () => loadAll().catch(() => setTimeout(reload, 60_000));
  // after the first blocks: searches by type share the indexer's heavy-read lane
  if (!cached || Date.now() - cached.at > TTL) void firstLoad.then(reload);
  setInterval(() => {
    if (!document.hidden) reload();
  }, TTL);
  onNewBlocks((_b, txs: Transaction[]) => {
    const fresh = txs.filter((t) => TYPES.includes(t.typeName)).map(fromTx);
    if (fresh.length) apply(fresh);
  });
}

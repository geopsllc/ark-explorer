import { get, listWait } from "./api";
import { live } from "./live.svelte";
import type { Block, Transaction } from "./types";

const known = new Map<string, number>(); // blockId -> height (immutable)
/** Bumped when heights arrive after their rows were shown (see `heightOf`). */
const late = $state({ version: 0 });

/** Up to this many unknown blocks are always read one by one (`/blocks/{id}`, not limited). */
const SINGLE_MAX = 6;

/**
 * Fill in `height` for transactions. The API only gives blockId and a confirmations count that
 * depends on its own (unknown) tip, so heights are looked up exactly: blocks we already have are
 * free, a few unknown ones are read one by one, and more take one `/blocks?id=a,b,c` list query
 * per 50 IDs. api.ark.io throttles list queries to ~1 per 25 s (see src/lib/api.ts): when the list
 * lane is busy the rows are returned at once and their heights fill in when the lane opens
 * (tables read them through `heightOf`), instead of spending a request per row.
 */
export async function attachHeights(txs: Transaction[], signal?: AbortSignal) {
  for (const b of live.blocks) known.set(b.id, b.height);
  const missing = [...new Set(txs.filter((t) => !known.has(t.blockId)).map((t) => t.blockId))];
  if (missing.length && missing.length <= SINGLE_MAX) {
    const rows = await Promise.all(
      missing.map((id) => get(`/blocks/${id}`, "interactive", signal).then((b) => b.data as Block, () => null)),
    );
    for (const b of rows) if (b) known.set(b.id, b.height);
  } else if (missing.length && listWait() === 0) {
    await lookup(missing, "interactive", signal);
  } else if (missing.length) {
    // tied to the page's signal: leaving the page (or switching its filter) drops the lookup
    void lookup(missing, "background", signal).then(
      () => late.version++,
      () => {},
    );
  }
  for (const t of txs) {
    const h = known.get(t.blockId);
    if (h) t.height = h;
  }
  return txs;
}

async function lookup(ids: string[], priority: "interactive" | "background", signal?: AbortSignal) {
  try {
    for (let i = 0; i < ids.length; i += 50) {
      const body = await get(`/blocks?id=${ids.slice(i, i + 50).join(",")}&limit=100`, priority, signal);
      for (const b of body.data as Block[]) known.set(b.id, b.height);
    }
  } catch (e: any) {
    if (e?.name === "AbortError") throw e;
    /* heights are a nicety: rows still link to the block by ID */
  }
}

/** A transaction's height, including one that arrived after the row was shown. */
export function heightOf(t: Pick<Transaction, "height" | "blockId">): number | undefined {
  void late.version;
  return t.height ?? known.get(t.blockId);
}

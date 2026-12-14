import { get, listWait } from "./api";
import { live } from "./live.svelte";
import type { Block, Transaction } from "./types";

const known = new Map<string, number>(); // blockId -> height (immutable)

/**
 * Fill in `height` for transactions. The API only gives blockId and a confirmations count that
 * depends on its own (unknown) tip, so heights are looked up exactly: blocks we already have are
 * free. The rest take one `/blocks?id=a,b,c` list query per 50 IDs when the list lane is open
 * (api.ark.io throttles list queries to ~1 per 25 s, see src/lib/api.ts), else one `/blocks/{id}`
 * each (not limited) for up to SINGLE_MAX IDs; beyond that the list query waits for the lane.
 */
const SINGLE_MAX = 25;

export async function attachHeights(txs: Transaction[], signal?: AbortSignal) {
  for (const b of live.blocks) known.set(b.id, b.height);
  const missing = [...new Set(txs.filter((t) => !known.has(t.blockId)).map((t) => t.blockId))];
  if (missing.length) {
    try {
      if (listWait() > 0 && missing.length <= SINGLE_MAX) {
        const rows = await Promise.all(
          missing.map((id) => get(`/blocks/${id}`, "interactive", signal).then((b) => b.data as Block, () => null)),
        );
        for (const b of rows) if (b) known.set(b.id, b.height);
      } else {
        for (let i = 0; i < missing.length; i += 50) {
          const ids = missing.slice(i, i + 50);
          const body = await get(`/blocks?id=${ids.join(",")}&limit=100`, "interactive", signal);
          for (const b of body.data as Block[]) known.set(b.id, b.height);
        }
      }
    } catch (e: any) {
      if (e?.name === "AbortError") throw e;
      /* heights are a nicety: rows still link to the block by ID */
    }
  }
  for (const t of txs) {
    const h = known.get(t.blockId);
    if (h) t.height = h;
  }
  return txs;
}

/**
 * Block times without reading blocks. The transaction search gives a block's height, not its time,
 * but on IceRoot a block's time follows from its height: genesis is slot 0, every block takes the
 * next slot after its parent's unless slots stayed empty, and a block's timestamp is its slot's
 * start. So
 *
 *   slot(h) = h − 1 + (empty slots before block h),  time(h) = epoch + slot(h) × blockTime.
 *
 * The empty slots are the indexer's missed slots, each listed with the height of the block that
 * followed the gap. The whole list is kept here as an append-only index (localStorage): read once
 * (the testnet has had few), then only what is new (min_block). Every block in the live window
 * checks the formula; if one disagrees (the rules changed, the index is incomplete) the index is
 * dropped and times come from the blocks themselves (one /block each, cached).
 */
import { indexer } from "./api";
import { chain } from "./chain";
import { live, onNewBlocks } from "./live.svelte";
import { timestamp } from "./ice";
import { load, save } from "./storage";
import { GENESIS_HASH, STORE } from "./site";
import type { Transaction } from "./types";

interface MissIndex {
  genesis: string;
  /** heights up to this one are covered */
  hi: number;
  /** for each missed slot, the height of the block after the gap (ascending) */
  next: number[];
}

const key = `${STORE}:missindex`;
/** Beyond this many missed slots the index is not worth its requests: read block times instead. */
const MAX_MISSES = 5000;
let index: MissIndex | null = (() => {
  const s = load<MissIndex>(key);
  return s && s.genesis === GENESIS_HASH && Array.isArray(s.next) ? s : null;
})();
let broken = false;
let updating: Promise<void> | null = null;

/** Missed slots whose gap ended at or before height h. */
function missesUpTo(h: number): number {
  const a = index!.next;
  let lo = 0,
    hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] <= h) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const timeOf = (h: number) => chain.epochMs + (h - 1 + missesUpTo(h)) * chain.blocktime * 1000;

/** Bring the index up to `upTo` (all missed slots reported by blocks after index.hi). */
async function update(upTo: number, signal?: AbortSignal): Promise<void> {
  if (index && index.hi >= upTo) return;
  updating ??= (async () => {
    const from = index?.hi ?? 0;
    const found: number[] = [];
    let stamp = 0;
    for (let offset = 0; ; ) {
      const body: Record<string, unknown> = { min_block: from + 1, offset, limit: 100 };
      if (stamp) body.max_block = stamp;
      const r = await indexer("/search/missed-slots", body, "interactive", signal);
      stamp ||= Number(r.block_identifier?.index ?? upTo);
      if (Number(r.total_count ?? 0) + (index?.next.length ?? 0) > MAX_MISSES) {
        broken = true;
        return;
      }
      for (const m of (r.missed_slots ?? []) as any[]) found.push(Number(m.next_block_identifier?.index));
      if (r.next_offset === undefined || r.next_offset === null) break;
      offset = Number(r.next_offset);
    }
    index = { genesis: GENESIS_HASH, hi: stamp, next: [...(index?.next ?? []), ...found.sort((a, b) => a - b)] };
    save(key, index);
  })().finally(() => (updating = null));
  return updating;
}

/** Live blocks move the index on by themselves: a gap between two consecutive blocks is missed slots. */
onNewBlocks((blocks) => {
  if (!index || broken) return;
  let changed = false;
  for (const b of blocks) {
    if (b.height !== index.hi + 1) continue;
    const prevSlot = index.hi - 1 + missesUpTo(index.hi);
    for (let k = b.slot - prevSlot - 1; k > 0; k--) index.next.push(b.height);
    index.hi = b.height;
    changed = true;
  }
  if (changed) save(key, index);
});

/** The formula must agree with every block we hold: otherwise stop using it. */
function verified(): boolean {
  if (!index || broken) return false;
  for (const b of live.blocks) {
    if (b.height > index.hi) continue;
    if (timeOf(b.height) !== b.timestamp.unix * 1000) {
      console.warn(`Block ${b.height}: time from slots ${timeOf(b.height)} ≠ ${b.timestamp.unix * 1000}; reading block times instead`);
      broken = true;
      return false;
    }
  }
  return true;
}

// ---------- fallback: read the blocks (cached; times never change) ----------
const times = new Map<number, number>();
async function readTimes(heights: number[], signal?: AbortSignal) {
  for (const b of live.blocks) times.set(b.height, b.timestamp.unix * 1000);
  const want = [...new Set(heights)].filter((h) => h > 0 && !times.has(h));
  await Promise.all(
    want.map(async (h) => {
      try {
        const r = await indexer("/block", { block_identifier: { index: h } }, "interactive", signal);
        if (r.block?.timestamp) times.set(h, Number(r.block.timestamp));
      } catch (e: any) {
        if (e?.name === "AbortError") throw e;
      }
    }),
  );
}

/** Fill `timestamp` of transactions from their blocks' heights. */
export async function attachTimes(txs: Transaction[], signal?: AbortSignal): Promise<Transaction[]> {
  const heights = txs.map((t) => t.height ?? 0).filter((h) => h > 0);
  if (!heights.length) return txs;
  const top = Math.max(...heights, live.tip?.height ?? 0);
  if (!broken) await update(top, signal).catch((e) => {
    if (e?.name === "AbortError") throw e;
  });
  const exact = verified() && index!.hi >= Math.max(...heights);
  if (!exact) await readTimes(heights, signal);
  for (const t of txs) {
    if (!t.height || t.timestamp) continue;
    const ms = exact ? timeOf(t.height) : times.get(t.height);
    if (ms) t.timestamp = timestamp(ms);
  }
  return txs;
}

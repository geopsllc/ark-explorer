/**
 * Block times without reading blocks. The transaction search gives a block's height, not its time,
 * but on IceRoot a block's time follows from its height: genesis is slot 0, every block takes the
 * next slot after its parent's unless slots stayed empty, and a block's timestamp is its slot's
 * start. So
 *
 *   slot(h) = h − 1 + (empty slots before block h),  time(h) = epoch + slot(h) × blockTime.
 *
 * The empty slots are the indexer's missed slots, each listed with the height of the block that
 * followed the gap, newest first. One search up to a height gives both how many there were in all and
 * the latest 100 of them, so it dates every block from that height down to the oldest gap it lists:
 * a "stretch". Usually one search dates a whole page, however deep; heights it does not reach are
 * read from their blocks (/block, cached) when they are few. Stretches are kept (localStorage), joined
 * where they meet, and the newest one grows with the live blocks. Every block in the live window checks
 * the formula; if one disagrees, the stretches are read again once, then given up for /block.
 */
import { indexer } from "./api";
import { chain } from "./chain";
import { live, onNewBlocks } from "./live.svelte";
import { timestamp } from "./ice";
import { load, remove, save } from "./storage";
import { GENESIS_HASH, STORE } from "./site";
import type { Transaction } from "./types";

/** Blocks lo..hi whose empty slots are known. */
interface Stretch {
  lo: number;
  hi: number;
  /** empty slots before block hi, since genesis */
  total: number;
  /** for each empty slot after block lo (some at lo may be listed too), the height that followed it, ascending */
  next: number[];
}

const key = `${STORE}:missindex`;
/** Kept between visits; the least recently added goes first. */
const MAX_STRETCHES = 20;
/** Searches for one page of rows; the heights still open are read from their blocks. */
const MAX_SEARCHES = 3;
/** So few heights are quicker read from their blocks (light reads, side by side). */
const FEW = 3;
/** Rows this close to the tip: search from the tip, so the stretch grows with the live blocks. */
const NEAR_TIP = 2000;

let stretches: Stretch[] = (() => {
  const s = load<{ genesis: string; stretches?: Stretch[]; hi?: number; next?: number[] }>(key);
  if (!s || s.genesis !== GENESIS_HASH) return [];
  // before 2026-12-23: one list from genesis on
  if (Array.isArray(s.next) && s.hi) return [{ lo: 1, hi: s.hi, total: s.next.length, next: s.next }];
  return Array.isArray(s.stretches) ? s.stretches : [];
})();
let failures = 0;
const persist = () => save(key, { genesis: GENESIS_HASH, stretches });

/** How many of the ascending heights are at or below h. */
function countUpTo(a: number[], h: number): number {
  let lo = 0,
    hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] <= h) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const stretchOf = (h: number) => stretches.find((s) => h >= s.lo && h <= s.hi);
/** Empty slots before block h, which lies in s. */
const missesIn = (s: Stretch, h: number) => s.total - (s.next.length - countUpTo(s.next, h));
const timeIn = (s: Stretch, h: number) => chain.epochMs + (h - 1 + missesIn(s, h)) * chain.blocktime * 1000;

/** `b` continues `a` upwards (they overlap): one stretch, or null when they disagree. */
function join(a: Stretch, b: Stretch): Stretch | null {
  const above = b.next.slice(countUpTo(b.next, a.hi));
  return a.total + above.length === b.total ? { lo: a.lo, hi: b.hi, total: b.total, next: [...a.next, ...above] } : null;
}

function add(s: Stretch) {
  if (stretches.some((o) => o.lo <= s.lo && o.hi > s.hi)) return; // known already (it grew meanwhile)
  const rest: Stretch[] = [];
  for (const o of stretches) {
    if (o.lo >= s.lo && o.hi <= s.hi) continue; // inside the new one
    const meet = o.lo <= s.hi && s.lo <= o.hi;
    if (!meet) {
      rest.push(o);
      continue;
    }
    // where they disagree the newer reading stays
    s = (o.lo <= s.lo ? join(o, s) : join(s, o)) ?? s;
  }
  stretches = [...rest, s].slice(-MAX_STRETCHES);
  persist();
}

/** Read the stretch that ends at height `to` (or at the tip). */
async function readStretch(to: number | undefined, signal?: AbortSignal) {
  const r = await indexer("/search/missed-slots", { ...(to ? { max_block: to } : {}), limit: 100 }, "interactive", signal);
  const next = ((r.missed_slots ?? []) as any[]).map((m) => Number(m.next_block_identifier?.index)).sort((a, b) => a - b);
  const total = Number(r.total_count ?? 0);
  const hi = to ?? Number(r.block_identifier?.index ?? 0);
  if (hi && next.every((h) => h > 0)) add({ lo: next.length < total ? (next[0] ?? hi) : 1, hi, total, next });
}

/** Live blocks move the newest stretch on: a gap between two consecutive blocks is empty slots. */
onNewBlocks((blocks) => {
  let changed = false;
  for (const b of blocks) {
    const s = stretches.find((x) => x.hi === b.height - 1);
    if (!s) continue;
    for (let k = b.slot - (s.hi - 1 + s.total) - 1; k > 0; k--) {
      s.next.push(b.height);
      s.total++;
    }
    s.hi = b.height;
    changed = true;
  }
  if (changed) persist();
});

/** The formula must agree with every live block it covers: otherwise drop what is known. */
function verify(): boolean {
  for (const b of live.blocks) {
    const s = stretchOf(b.height);
    if (!s || timeIn(s, b.height) === b.timestamp.unix * 1000) continue;
    console.warn(`Block ${b.height}: time from slots ${timeIn(s, b.height)} ≠ ${b.timestamp.unix * 1000}`);
    failures++;
    stretches = [];
    remove(key);
    return false;
  }
  return true;
}

// ---------- fallback: read the blocks (cached; times never change) ----------
const times = new Map<number, number>();
async function readTimes(heights: number[], signal?: AbortSignal) {
  await Promise.all(
    heights.map(async (h) => {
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
  for (const b of live.blocks) times.set(b.height, b.timestamp.unix * 1000);
  const heights = [...new Set(txs.filter((t) => t.height && !t.timestamp).map((t) => t.height!))];
  const open = () => heights.filter((h) => !times.has(h) && !stretchOf(h));
  verify();
  for (let n = 0; n < MAX_SEARCHES && failures < 2; n++) {
    const left = open();
    if (left.length <= FEW) break;
    const top = Math.max(...left);
    try {
      await readStretch(top > (live.tip?.height ?? Infinity) - NEAR_TIP ? undefined : top, signal);
    } catch (e: any) {
      if (e?.name === "AbortError") throw e;
      break;
    }
    // rows far apart: one search dates only a few of them
    if (verify() && left.length - open().length <= FEW) break;
  }
  await readTimes(open(), signal);
  for (const t of txs) {
    if (!t.height || t.timestamp) continue;
    const s = stretchOf(t.height);
    const ms = times.get(t.height) ?? (s && timeIn(s, t.height));
    if (ms) t.timestamp = timestamp(ms);
  }
  return txs;
}

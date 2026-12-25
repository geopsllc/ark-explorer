/**
 * Reading blocks under api.ark.io's polling limiter (see src/lib/api.ts): most `/blocks` list
 * queries get about one request per ~25 s per IP, but bounded height ranges, `/blocks/last`,
 * `/blocks/{height}` and `/delegates/{pk}/blocks` are not limited. Every height-range read goes
 * through `blocksRange`, which uses whatever is cheapest right now:
 *
 * - blocks the live window already holds cost nothing;
 * - a few missing heights are read one by one (`/blocks/{height}`, in parallel);
 * - more than that use one bounded range query; only if ranges are limited again (see `rangeWait`)
 *   and the lane is busy, up to SINGLE_MAX_BUSY are read one by one rather than waiting.
 */
import { get, rangeWait, type Priority } from "./api";
import { hasHeight, read, ready } from "./gateway";
import type { Block, Transaction } from "./types";
import { inBlock } from "./txinfo";

/** Up to this many missing heights are always read one by one. */
const SINGLE_MAX = 12;
/** When the list lane is busy, up to this many are read one by one rather than waiting. */
const SINGLE_MAX_BUSY = 25;

/** The newest block (`/blocks/last`, not limited). */
export async function lastBlock(priority: Priority, signal?: AbortSignal): Promise<Block> {
  return (await get("/blocks/last", priority, signal)).data as Block;
}

/** A block (by ID or height) with its transactions: the indexer's when it has it (30 days), else the public API's. */
export async function blockWithTxs(id: string, signal?: AbortSignal): Promise<{ block: Block; txs: Transaction[] }> {
  await ready();
  if (!/^\d+$/.test(id) || hasHeight(Number(id))) {
    const r = await read<{ block: Block; transactions: Transaction[] }>(`/v1/blocks/${id}`, signal);
    if (r?.block) return { block: r.block, txs: inBlock(r.transactions ?? [], r.block) };
  }
  const block = (await get(`/blocks/${id}`, "interactive", signal)).data as Block;
  const txs: Transaction[] = [];
  if (block.transactions) {
    for (let page = 1; page <= 3 && txs.length < block.transactions; page++) {
      const body = await get(`/blocks/${block.id}/transactions?page=${page}&limit=100`, "interactive", signal);
      txs.push(...(body.data as Transaction[]));
      if (body.data.length < 100) break;
    }
  }
  return { block, txs: inBlock(txs, block) };
}

/** One block by height; null if it does not exist (yet). */
export async function blockAt(height: number, priority: Priority, signal?: AbortSignal): Promise<Block | null> {
  try {
    return (await get(`/blocks/${height}`, priority, signal)).data as Block;
  } catch (e: any) {
    if (e?.status === 404) return null;
    throw e;
  }
}

/** Blocks at `heights`, read one by one in parallel (missing ones left out). */
async function singles(heights: number[], priority: Priority, signal?: AbortSignal): Promise<Block[]> {
  const rows = await Promise.all(heights.map((h) => blockAt(h, priority, signal)));
  return rows.filter((b): b is Block => !!b);
}

/** One bounded range query for [from, to] (at most 100 heights), oldest first. */
async function listRange(from: number, to: number, priority: Priority, signal?: AbortSignal): Promise<Block[]> {
  const body = await get(`/blocks?height.from=${from}&height.to=${to}&orderBy=height:asc&limit=100`, priority, signal);
  return body.data as Block[];
}

/**
 * Blocks with heights in [from, to] (at most 100), oldest first. `have` supplies blocks already
 * at hand (the live window); only the rest is requested.
 */
export async function blocksRange(
  from: number,
  to: number,
  priority: Priority,
  signal?: AbortSignal,
  have: Iterable<Block> = [],
): Promise<Block[]> {
  from = Math.max(1, from);
  if (to < from) return [];
  if (to - from >= 100) throw new Error("blocksRange: at most 100 heights");
  const got = new Map<number, Block>();
  for (const b of have) if (b.height >= from && b.height <= to) got.set(b.height, b);
  const missing: number[] = [];
  for (let h = from; h <= to; h++) if (!got.has(h)) missing.push(h);
  if (missing.length && priority !== "live" && hasHeight(missing[0]) && hasHeight(missing[missing.length - 1])) {
    const hi = missing[missing.length - 1];
    const r = await read<{ data: Block[] }>(`/v1/blocks?before=${hi + 1}&limit=${hi - missing[0] + 1}`, signal);
    for (const b of r?.data ?? []) if (b.height >= from && b.height <= to && !got.has(b.height)) got.set(b.height, b);
    missing.splice(0, missing.length, ...missing.filter((h) => !got.has(h)));
  }
  if (missing.length) {
    const lo = missing[0];
    const hi = missing[missing.length - 1];
    let rows: Block[];
    if (missing.length <= SINGLE_MAX || (missing.length <= SINGLE_MAX_BUSY && rangeWait() > 0)) {
      rows = await singles(missing, priority, signal);
    } else {
      rows = await listRange(lo, hi, priority, signal);
    }
    for (const b of rows) got.set(b.height, b);
  }
  return [...got.values()].sort((a, b) => a.height - b.height);
}

/**
 * Every block in [from, to] (any length), from per-delegate lists, which are not limited:
 * `/delegates/{pk}/blocks` for each public key in `forgers`, 100 per page. Returns the blocks
 * found (oldest first) and the heights no listed delegate covered.
 */
export async function blocksByForgers(
  from: number,
  to: number,
  forgers: string[],
  priority: Priority,
): Promise<{ blocks: Block[]; missing: number[] }> {
  const got = new Map<number, Block>();
  // a few delegates at a time: each needs ~1 page per 100 rounds (100 rounds = 5100 blocks)
  const queue = [...forgers];
  const worker = async () => {
    for (let pk = queue.shift(); pk; pk = queue.shift()) {
      for (let page = 1; page <= 50; page++) {
        const body = await get(
          `/delegates/${pk}/blocks?height.from=${from}&height.to=${to}&orderBy=height:asc&page=${page}&limit=100`,
          priority,
        );
        const rows = body.data as Block[];
        for (const b of rows) if (b.height >= from && b.height <= to) got.set(b.height, b);
        if (rows.length < 100 || !body.meta?.next) break;
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  const missing: number[] = [];
  for (let h = from; h <= to; h++) if (!got.has(h)) missing.push(h);
  return { blocks: [...got.values()].sort((a, b) => a.height - b.height), missing };
}

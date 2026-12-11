import type { Transaction } from "./types";

/** Transactions carry their block's height on IceRoot: nothing to look up (kept for the pages). */
export async function attachHeights(txs: Transaction[], _signal?: AbortSignal) {
  return txs;
}

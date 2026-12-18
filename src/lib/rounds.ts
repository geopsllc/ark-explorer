/**
 * Round boundaries. A milestone can change how many validators (= blocks) a round has (51 → 53 at
 * round 601 of the rc.10 testnet), so the chain is a list of segments, each with its own size.
 * The segments are worked out from the chain's own round records (`/rounds/{n}`: first block and
 * validators of round n), not from the configured milestones: /node/configuration names only the
 * current size, and /node/configuration/crypto does not list every change.
 * Pure functions (no state, no I/O), tested by tools/replay-rounds.mts.
 */
export interface Segment {
  /** first round of this size */
  round: number;
  /** first block of that round */
  height: number;
  /** validators (and blocks) per round */
  size: number;
}
/** A round as the API records it. */
export interface RoundRecord {
  round: number;
  height: number;
  size: number;
}

/** The last segment that has begun (the first one for anything before it). */
function segmentAt(segs: Segment[], begun: (s: Segment) => boolean): Segment {
  for (let i = segs.length - 1; i > 0; i--) if (begun(segs[i])) return segs[i];
  return segs[0];
}

export function roundOfHeight(segs: Segment[], height: number): number {
  const s = segmentAt(segs, (x) => x.height <= height);
  return s.round + Math.floor((height - s.height) / s.size);
}
export function roundStartHeight(segs: Segment[], round: number): number {
  const s = segmentAt(segs, (x) => x.round <= round);
  return s.height + (round - s.round) * s.size;
}
export const roundSizeOf = (segs: Segment[], round: number) => segmentAt(segs, (x) => x.round <= round).size;

/** The segments put this round where the chain has it. */
export const matches = (segs: Segment[], r: RoundRecord) => roundStartHeight(segs, r.round) === r.height && roundSizeOf(segs, r.round) === r.size;

/** Lowest height whose round differs between two segment lists (null: they are the same). */
export function changedFrom(a: Segment[], b: Segment[]): number | null {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i], y = b[i];
    if (x && y && x.round === y.round && x.height === y.height && x.size === y.size) continue;
    return Math.min(x?.height ?? Infinity, y?.height ?? Infinity);
  }
  return null;
}

/**
 * All segments, from the newest round back to round 1 at `firstHeight`. `hints` are heights where a
 * size may have changed: a right one saves the binary search (2 reads per change instead of ~10).
 * Throws if the records do not join up.
 */
export async function findSegments(
  latest: RoundRecord,
  read: (round: number) => Promise<RoundRecord>,
  firstHeight: number,
  hints: number[] = [],
): Promise<Segment[]> {
  const out: Segment[] = [];
  let top = latest;
  for (let guard = 0; guard < 50; guard++) {
    const { round, height, size } = top;
    if (!(size > 0)) throw new Error(`Round ${round} has no validators`);
    const startOf = (n: number) => height - (round - n) * size;
    const same = async (n: number) => {
      if (n === round) return true;
      if (startOf(n) < firstHeight) return false;
      const r = await read(n);
      return r.size === size && r.height === startOf(n);
    };
    let first = 0;
    if (await same(1)) first = 1;
    for (const h of hints) {
      if (first) break;
      const n = round - (height - h) / size;
      if (Number.isInteger(n) && n > 1 && n <= round && (await same(n)) && !(await same(n - 1))) first = n;
    }
    if (!first) {
      let no = 1, yes = round;
      while (yes - no > 1) {
        const mid = (no + yes) >> 1;
        if (await same(mid)) yes = mid;
        else no = mid;
      }
      first = yes;
    }
    out.unshift({ round: first, height: startOf(first), size });
    if (first === 1) {
      if (startOf(1) !== firstHeight) throw new Error("Round 1 does not start after genesis");
      return out;
    }
    top = await read(first - 1);
    if (top.height + top.size !== startOf(first)) throw new Error(`Rounds ${first - 1} and ${first} do not join up`);
  }
  throw new Error("Too many round size changes");
}

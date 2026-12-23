/**
 * What validators declare and pay to their voters, for the same few requests however many share:
 *
 * - terms are on the chain: a SHARE_DECLARE names the share, the interval (1 or 7 days) and the payout
 *   address, and takes effect at the first interval start at least 24 hours later. All declarations
 *   come newest first, 100 per request; a returning visitor reads only the new ones;
 * - what was paid comes with the validator list every page reads (/validator/snapshot `payouts`): what
 *   voters were owed and paid over the closed intervals of the last 30 days, all validators at once.
 *
 * Only the row a visitor opens is read on its own: its exact terms and its intervals one by one
 * (heartwood-core docs/spec/indexer.md section 6). An interval may be paid until one more interval has
 * passed (`settling`); after that it is `closed` and its figures are final.
 */
import { indexer } from "./api";
import { chain, roundFirstSlot } from "./chain";
import { live, onGap, onNewBlocks } from "./live.svelte";
import { STORE } from "./site";
import { load, save } from "./storage";
import type { Block, Delegate, Transaction } from "./types";

/** Listed: at least this share, paid daily (the other choice is weekly), as on the other explorers. */
export const MIN_SHARE_BP = 5000;
export const listed = (t: { bp: number; days: number }) => t.bp >= MIN_SHARE_BP && t.days === 1;
const REFRESH_MS = 10 * 60_000;
const DETAIL_TTL = 2 * 60_000;
const DAY_MS = 86_400_000;

export interface Terms {
  bp: number;
  days: number;
  payout: string;
  /** the declaring transaction */
  height: number;
  txId: string;
  /** exact times, known once the row was opened (worked out from the height until then) */
  declaredMs?: number;
  fromMs?: number;
}
export interface Interval {
  startMs: number;
  endMs: number;
  closed: boolean;
  pool: string;
  expected: string;
  credited: string;
}
export interface Sharer {
  address: string;
  /** every declaration, oldest first */
  terms: Terms[];
}
export interface Detail {
  intervals?: Interval[];
  readAt: number;
  error?: string;
}

export const shares = $state({ list: [] as Sharer[], loaded: false, details: {} as Record<string, Detail> });

const key = () => `${STORE}:declared-shares`;

/** The last complete read: a new one stops at the first declaration in it. */
let whole: Sharer[] = [];

/** Read the declarations newer than the known ones; the rows show after the first page. */
export async function loadShares(signal?: AbortSignal) {
  if (!shares.list.length) {
    const cached = load<Sharer[]>(key());
    if (cached?.length) {
      shares.list = whole = cached;
      shares.loaded = true;
    }
  }
  const before = whole;
  const known = new Set(before.flatMap((s) => s.terms.map((t) => t.txId)));
  const found: { address: string; terms: Terms }[] = [];
  const show = () => {
    const by = new Map(before.map((s) => [s.address, [...s.terms]]));
    for (const f of found) by.set(f.address, [...(by.get(f.address) ?? []), f.terms]);
    shares.list = [...by].map(([address, terms]) => ({ address, terms: terms.sort((a, b) => a.height - b.height) }));
    shares.loaded = true;
  };
  for (let offset = 0; ; ) {
    const r = await indexer("/search/transactions", { type: "SHARE_DECLARE", offset, limit: 100 }, "interactive", signal);
    let reached = false;
    for (const e of (r.transactions ?? []) as any[]) {
      const m = e.transaction?.metadata ?? {};
      const txId = String(e.transaction?.transaction_identifier?.hash ?? "");
      if (known.has(txId)) {
        reached = true;
        continue;
      }
      if (!m.sender || !m.body) continue;
      known.add(txId);
      const terms = { bp: Number(m.body.share_basis_points ?? 0), days: Number(m.body.interval_days ?? 1), payout: String(m.body.payout ?? ""), height: Number(e.block_identifier?.index ?? 0), txId };
      found.push({ address: String(m.sender), terms });
    }
    if (found.length || !shares.loaded) show();
    if (reached || r.next_offset === undefined || r.next_offset === null) break;
    offset = Number(r.next_offset);
  }
  whole = $state.snapshot(shares.list);
  save(key(), whole);
}

/** The opened row: its exact terms and its intervals (2 requests, kept for a few minutes). */
export async function loadDetail(address: string) {
  const had = shares.details[address];
  if (had && Date.now() - had.readAt < DETAIL_TTL) return;
  shares.details[address] = { ...had, readAt: Date.now(), error: undefined };
  const who = { validator_identifier: { address } };
  try {
    const [terms, sharing] = await Promise.all([
      indexer("/validator/terms", { ...who, limit: 100 }, "interactive"),
      indexer("/validator/sharing", { ...who, window_days: 30, limit: 14 }, "interactive"),
    ]);
    const s = shares.list.find((x) => x.address === address);
    for (const t of (terms.terms ?? []) as any[]) {
      const mine = s?.terms.find((x) => x.txId === t.transaction_identifier?.hash);
      if (!mine) continue;
      mine.declaredMs = Number(t.timestamp);
      mine.fromMs = Number(t.effective_from_ms);
    }
    shares.details[address] = {
      readAt: Date.now(),
      intervals: ((sharing.intervals ?? []) as any[]).map((i) => ({
        startMs: Number(i.start_ms),
        endMs: Number(i.end_ms),
        closed: i.state === "closed",
        pool: String(i.pool ?? "0"),
        expected: String(i.expected ?? "0"),
        credited: String(i.credited ?? "0"),
      })),
    };
  } catch (e: any) {
    shares.details[address] = { ...had, readAt: 0, error: e?.message ?? String(e) };
  }
}

/** Keep the open page current: `reload` on a new declaration, and now and then. */
export function followShares(reload: () => void): () => void {
  const off = onNewBlocks((_: Block[], txs: Transaction[]) => {
    if (txs.some((t) => t.typeName === "SHARE_DECLARE")) setTimeout(reload, 3000);
  });
  const offGap = onGap(reload);
  const timer = setInterval(() => {
    if (!document.hidden) reload();
  }, REFRESH_MS);
  return () => {
    off();
    offGap();
    clearInterval(timer);
  };
}

// ---------- what the figures say ----------

const ratio = (a: bigint, b: bigint) => (b > 0n ? Number((a * 1_000_000n) / b) / 1_000_000 : 1);
/** paid in full, but for dust the operator's rounding leaves */
const FULL = 0.995;

/**
 * When a declaration takes effect. Its block's time is worked out from its height: counted from the
 * block that opened the current round, at the network's own pace so far (missed slots are few, so this
 * is minutes off at most, and it only matters within minutes of an interval's start).
 */
export function effectiveMs(t: Terms): number {
  if (t.fromMs) return t.fromMs;
  const slotMs = chain.blocktime * 1000;
  const r = live.roster;
  let slot = t.height;
  if (r?.firstHeight) {
    const at = roundFirstSlot(r.round);
    slot = at - (r.firstHeight - t.height) * (at / r.firstHeight);
  }
  const step = t.days * DAY_MS;
  return chain.epochMs + Math.ceil((slot * slotMs + DAY_MS) / step) * step;
}

/** paying; new: no interval closed yet; none: owed for closed intervals and paid nothing */
export type State = "paying" | "new" | "none";

export interface Reading {
  /** in force now, or the first that will be */
  terms: Terms;
  /** a declared change that has not taken effect */
  next?: Terms;
  /** the terms have not started yet */
  starts: boolean;
  state: State;
  /** of what voters were owed in the last 30 days, the part they were paid (0..1); null: not known */
  paid: number | null;
  /** closed intervals `paid` is over */
  measured: number;
}

/** Everything the table shows about a validator's sharing. */
export function reading(s: Sharer, payouts: Delegate["payouts"], now: number): Reading | null {
  if (!s.terms.length) return null;
  const inForce = s.terms.filter((t) => effectiveMs(t) <= now).at(-1);
  const coming = s.terms.at(-1)!;
  const owed = BigInt(payouts?.expected ?? 0);
  const paid = payouts && owed > 0n ? ratio(BigInt(payouts.credited), owed) : null;
  return {
    terms: inForce ?? coming,
    next: inForce && coming !== inForce ? coming : undefined,
    starts: !inForce,
    // `payouts` is undefined until the validator list is read, null when nothing closed yet
    state: paid === 0 ? "none" : payouts === null && inForce ? "new" : "paying",
    paid,
    measured: payouts?.intervals ?? 0,
  };
}

/** Share of an interval's owed amount that was paid, 0..1. */
export const paidShare = (i: Interval) => ratio(BigInt(i.credited), BigInt(i.expected));
export const inFull = (share: number) => share >= FULL;
/** End of the interval running at `now` (intervals sit on the network's own grid from its epoch). */
export const intervalEnd = (days: number, now: number, epochMs: number) => epochMs + Math.ceil((now - epochMs) / (days * DAY_MS)) * days * DAY_MS;

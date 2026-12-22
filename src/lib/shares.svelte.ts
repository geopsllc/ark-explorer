/**
 * What validators declare and pay to their voters, from the indexer's own measurement
 * (heartwood-core docs/spec/indexer.md section 6). Nothing is crawled or estimated here:
 *
 * - terms are on the chain: a SHARE_DECLARE names the share, the interval (1 or 7 days) and the payout
 *   address, and takes effect at the first interval start at least 24 hours later;
 * - for every interval that ended, /validator/sharing says what the voters were owed (`expected`) and
 *   what they were paid for it (`credited`). An interval may be paid until one more interval has
 *   passed (`settling`); after that it is `closed` and its figures are final.
 *
 * Requests: every declaration (1 request per 100 of them), then for each validator shown its terms
 * (once per declaration, cached) and its measurement (cached for REFRESH_MS). While the page is open a
 * validator's measurement is read again when its payout address pays, so a payout shows within a minute.
 */
import { indexer } from "./api";
import { onNewBlocks } from "./live.svelte";
import { STORE } from "./site";
import { load, save } from "./storage";
import type { Block, Transaction } from "./types";

/** Listed: at least this share, paid daily (the other choice is weekly), as on the other explorers. */
export const MIN_SHARE_BP = 5000;
export const listed = (t: { bp: number; days: number }) => t.bp >= MIN_SHARE_BP && t.days === 1;
const REFRESH_MS = 10 * 60_000;
/** A payout can take several transactions over a few blocks: read once they are likely all in. */
const PAYOUT_SETTLE_MS = 30_000;
const DAY_MS = 86_400_000;

export interface Terms {
  bp: number;
  days: number;
  payout: string;
  /** the declaring transaction */
  height: number;
  txId: string;
  declaredMs: number;
  fromMs: number;
}
export interface Interval {
  startMs: number;
  endMs: number;
  closed: boolean;
  bp: number;
  pool: string;
  expected: string;
  credited: string;
}
export interface Sharer {
  address: string;
  /** every declaration, oldest first; empty until read */
  terms: Terms[];
  /** newest first; undefined until read */
  intervals?: Interval[];
  readAt: number;
}

export const shares = $state({ list: [] as Sharer[], loaded: false });

const key = () => `${STORE}:shares`;
const persist = () => save(key(), $state.snapshot(shares.list));

/** Every declaration, newest first, by validator. */
async function declarations(signal?: AbortSignal): Promise<Map<string, { height: number; bp: number; days: number }[]>> {
  const out = new Map<string, { height: number; bp: number; days: number }[]>();
  for (let offset = 0; offset < 5000; ) {
    const r = await indexer("/search/transactions", { type: "SHARE_DECLARE", offset, limit: 100 }, "interactive", signal);
    for (const e of (r.transactions ?? []) as any[]) {
      const m = e.transaction?.metadata ?? {};
      if (!m.sender) continue;
      const list = out.get(m.sender) ?? [];
      list.push({ height: Number(e.block_identifier?.index ?? 0), bp: Number(m.body?.share_basis_points ?? 0), days: Number(m.body?.interval_days ?? 0) });
      out.set(m.sender, list);
    }
    if (r.next_offset === undefined || r.next_offset === null) break;
    offset = Number(r.next_offset);
  }
  return out;
}

async function readTerms(address: string, signal?: AbortSignal): Promise<Terms[]> {
  const out: Terms[] = [];
  for (let offset = 0; offset < 1000; ) {
    const r = await indexer("/validator/terms", { validator_identifier: { address }, offset, limit: 100 }, "interactive", signal);
    for (const t of (r.terms ?? []) as any[])
      out.push({
        bp: Number(t.share_basis_points),
        days: Number(t.interval_days),
        payout: String(t.payout_address),
        height: Number(t.block_identifier?.index ?? 0),
        txId: String(t.transaction_identifier?.hash ?? ""),
        declaredMs: Number(t.timestamp),
        fromMs: Number(t.effective_from_ms),
      });
    if (r.next_offset === undefined || r.next_offset === null) break;
    offset = Number(r.next_offset);
  }
  return out;
}

async function readIntervals(address: string, signal?: AbortSignal): Promise<Interval[]> {
  const r = await indexer("/validator/sharing", { validator_identifier: { address }, window_days: 30, limit: 14 }, "interactive", signal);
  return ((r.intervals ?? []) as any[]).map((i) => ({
    startMs: Number(i.start_ms),
    endMs: Number(i.end_ms),
    closed: i.state === "closed",
    bp: Number(i.terms?.share_basis_points ?? 0),
    pool: String(i.pool ?? "0"),
    expected: String(i.expected ?? "0"),
    credited: String(i.credited ?? "0"),
  }));
}

/**
 * Read the declarations, then what is missing or old for each validator `wanted` keeps (the page only
 * shows seated ones). Rows fill in as their figures arrive; the cached ones show at once.
 */
export async function loadShares(wanted: (address: string) => boolean, signal?: AbortSignal) {
  if (!shares.list.length) {
    const cached = load<Sharer[]>(key());
    if (cached?.length) {
      shares.list = cached;
      shares.loaded = true;
    }
  }
  const declared = await declarations(signal);
  const old = new Map(shares.list.map((s) => [s.address, s]));
  shares.list = [...declared]
    // the newest declaration may not be in force yet: the one before it counts too
    .filter(([, d]) => d.slice(0, 2).some(listed))
    .map(([address, d]) => {
      const s = old.get(address) ?? { address, terms: [], readAt: 0 };
      // a new declaration: the terms are read again (the old ones show meanwhile)
      return s.terms.at(-1)?.height === d[0].height ? s : { ...s, readAt: 0 };
    });
  let failed: unknown;
  const fail = (e: unknown) => void (failed = e);
  const due = shares.list.filter((s) => wanted(s.address) && Date.now() - s.readAt > REFRESH_MS);
  // the terms are quick to read and enough for a row; the measurements are read one at a time
  await Promise.all(
    due.map(async (s) => {
      if (s.terms.at(-1)?.height !== declared.get(s.address)![0].height) s.terms = await readTerms(s.address, signal);
    }).map((p) => p.catch(fail)),
  );
  if (signal?.aborted) return;
  shares.loaded = true;
  await Promise.all(
    due.map(async (s) => {
      if (!s.terms.length) return;
      s.intervals = await readIntervals(s.address, signal);
      s.readAt = Date.now();
    }).map((p) => p.catch(fail)),
  );
  if (signal?.aborted) return;
  persist();
  if (failed) throw failed;
}

/** Keep the open page current: `reload` on a new declaration, one validator's figures after it pays. */
export function followShares(reload: () => void): () => void {
  const due = new Map<string, ReturnType<typeof setTimeout>>();
  const off = onNewBlocks((_: Block[], txs: Transaction[]) => {
    if (txs.some((t) => t.typeName === "SHARE_DECLARE")) setTimeout(reload, 3000);
    for (const t of txs) {
      if (t.typeName !== "TRANSFER") continue;
      for (const s of shares.list) {
        if (!s.terms.some((x) => x.payout === t.sender) || due.has(s.address)) continue;
        due.set(
          s.address,
          setTimeout(() => {
            due.delete(s.address);
            readIntervals(s.address)
              .then((i) => {
                const row = shares.list.find((x) => x.address === s.address);
                if (!row) return;
                row.intervals = i;
                row.readAt = Date.now();
                persist();
              })
              .catch(() => {});
          }, PAYOUT_SETTLE_MS),
        );
      }
    }
  });
  const timer = setInterval(() => {
    if (!document.hidden) reload();
  }, REFRESH_MS);
  return () => {
    off();
    clearInterval(timer);
    for (const t of due.values()) clearTimeout(t);
  };
}

// ---------- what the figures say ----------

const sum = (list: Interval[], f: "pool" | "expected" | "credited") => list.reduce((n, i) => n + BigInt(i[f]), 0n);
const ratio = (a: bigint, b: bigint) => (b > 0n ? Number((a * 1_000_000n) / b) / 1_000_000 : 1);
/** paid in full, but for dust the operator's rounding leaves */
const FULL = 0.995;

/** loading: payouts not read yet; paying: pays; new: nothing measured yet; late: missed its last payout; dark: pays nothing any more */
export type State = "loading" | "paying" | "new" | "late" | "dark";

export interface Reading {
  /** in force now, or the first that will be */
  terms: Terms;
  /** a declared change that has not taken effect */
  next?: Terms;
  /** the terms have not started yet */
  starts: boolean;
  state: State;
  /** share of what they are owed that voters were paid, 0..1, over the last week or so; null: not measured yet */
  paid: number | null;
  /** intervals measured for `paid` */
  measured: number;
  /** end of the newest interval paid in full (ms), 0 if none */
  paidUpTo: number;
  /** of everything forged in the measured intervals, the part voters were paid (0..1) */
  ofForged: number | null;
}

/** Everything the page shows about a validator's sharing, or null while its terms are not known. */
export function reading(s: Sharer, now: number): Reading | null {
  if (!s.terms.length) return null;
  const inForce = s.terms.filter((t) => t.fromMs <= now).at(-1);
  const coming = s.terms.at(-1)!;
  const terms = inForce ?? coming;
  const owing = (s.intervals ?? []).filter((i) => BigInt(i.expected) > 0n);
  const closed = owing.filter((i) => i.closed);
  const open = owing.filter((i) => !i.closed);
  const paidIn = (i: Interval) => ratio(BigInt(i.credited), BigInt(i.expected));
  // an interval that can still be paid counts once it is, or while there is nothing else to go by
  const base = owing.filter((i) => i.closed || paidIn(i) >= FULL).slice(0, terms.days === 1 ? 7 : 4);
  const measured = base.length ? base : open.filter((i) => BigInt(i.credited) > 0n);
  const paidNow = open.some((i) => BigInt(i.credited) > 0n);
  const missed = (i: Interval | undefined) => !!i && BigInt(i.credited) === 0n;
  let state: State = "paying";
  if (!s.intervals) state = "loading";
  else if (!closed.length) state = paidNow ? "paying" : "new";
  else if (missed(closed[0]) && !paidNow) state = closed.length === 1 || missed(closed[1]) ? "dark" : "late";
  return {
    terms,
    next: inForce && coming !== inForce ? coming : undefined,
    starts: !inForce,
    state,
    paid: measured.length ? ratio(sum(measured, "credited"), sum(measured, "expected")) : null,
    measured: measured.length,
    paidUpTo: owing.find((i) => paidIn(i) >= FULL)?.endMs ?? 0,
    ofForged: measured.length ? ratio(sum(measured, "credited"), sum(measured, "pool")) : null,
  };
}

/** Share of an interval's owed amount that was paid, 0..1. */
export const paidShare = (i: Interval) => ratio(BigInt(i.credited), BigInt(i.expected));
export const inFull = (share: number) => share >= FULL;
/** End of the interval running at `now` (intervals sit on the network's own grid from its epoch). */
export const intervalEnd = (days: number, now: number, epochMs: number) => epochMs + Math.ceil((now - epochMs) / (days * DAY_MS)) * days * DAY_MS;

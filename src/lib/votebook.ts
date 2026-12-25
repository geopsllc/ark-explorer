/**
 * What moves vote totals inside a round, worked out from the blocks the page reads anyway.
 *
 * The chain takes vote totals at each round's start: a validator's total is the sum over its voters
 * of liquid ROOT × basis points / 10,000. So the next round's totals are this round's plus, for
 * every voter that votes or whose balance moves in between, its new share less its old one. Every
 * balance change is an operation of a transaction (fees, transfers, locks, swaps), and blocks with
 * transactions are read whole for the page anyway. (Checked against 16 rounds of the testnet,
 * 2026-12-20: equal to the official totals of the next round for every validator.)
 *
 * What is not in the blocks is how an account votes. It is asked only for accounts whose balance
 * moved, and remembered while the page follows the chain. The cost must not grow with the network:
 * - moves too small to see (see `minMove`) are never looked up;
 * - at most MAX_LOOKUPS requests per round, votes first, then the largest moves, spread over it (a
 *   few at once, then about one per block). What is left out shows with the official totals at the
 *   next round start (7 minutes at most);
 * - a balance move costs 1 light request the first time an account is met, a vote 2 (the voter's
 *   balance, and its vote before unless known); after that none and 1;
 * - transactions of the running round from before the page was opened: 1 request (MAX_PAGES at most),
 *   none if the block window shows there were none.
 * Left out: block credits to a voter (validators cannot vote; the donation addresses do not).
 */
import { indexer, relay } from "./api";
import { mapTx, ROOT_ASSET } from "./ice";
import { txVotes } from "./txinfo";
import type { Block, Transaction } from "./types";

const MAX_LOOKUPS = 60;
const MAX_PAGES = 5;

type Shares = [name: string, basisPoints: number][];

/** account → how it votes (no shares: it does not), as read or seen at `height` */
const known = new Map<string, { height: number; shares: Shares }>();
/** the round's transactions by id (without block credits) */
const rows = new Map<string, Transaction>();
/** `rows` has every transaction from this height on (0: not known) */
let rowsFrom = 0;
/** newest block seen */
let seen = 0;
/** voter → its balance at the round's start (only for accounts that voted in it) */
const startBalance = new Map<string, bigint>();
let roundFirst = 0;
let lookups = 0;
/** counts interruptions: a read that one overtook does not count as complete */
let breaks = 0;

const isRoot = (assetId: string | undefined) => !assetId || assetId === ROOT_ASSET;
const isVote = (t: Transaction) => t.typeName === "VOTE" && !!t.sender;
const sharesOf = (t: Transaction): Shares => txVotes(t).map((v) => [v.validator.toLowerCase(), v.basisPoints]);
const sharesFrom = (votes: any): Shares => ((votes ?? []) as any[]).map((v) => [String(v.validator).toLowerCase(), Number(v.basis_points ?? 0)]);
const inOrder = (a: Transaction, b: Transaction) => (a.height ?? 0) - (b.height ?? 0) || (a.position ?? 0) - (b.position ?? 0);
const abs = (v: bigint) => (v < 0n ? -v : v);

/** Blocks up to `tip` went by unseen (the tab was away, a block could not be read): start over. */
export function lostTrack(tip?: number) {
  if (tip) seen = tip;
  breaks++;
  rowsFrom = 0;
  known.clear();
  startBalance.clear();
}

/** New live blocks. Returns whether they can have moved a total. */
export function noteBlocks(blocks: Block[], txs: Transaction[]): boolean {
  if (!blocks.length) return false;
  const first = blocks[0].height;
  if (seen && first !== seen + 1) {
    // skipped some, or a reorganisation replaced the last ones
    for (const [id, t] of rows) if ((t.height ?? 0) >= first) rows.delete(id);
    lostTrack();
  }
  seen = blocks[blocks.length - 1].height;
  for (const t of txs) rows.set(t.id, t);
  const moving = blocks.filter((b) => b.transactions > 0);
  if (moving.some((b) => !txs.some((t) => t.height === b.height))) lostTrack();
  return moving.length > 0;
}

/** The round's transactions from before the page followed it (they all pay a fee; block credits do not). */
async function readRound(first: number) {
  for (let page = 0, offset = 0; page < MAX_PAGES; page++) {
    const r = await indexer("/search/transactions", { type: "FEE", min_block: first, offset, limit: 100 }, "background");
    for (const e of (r.transactions ?? []) as any[]) {
      const t = mapTx(e.transaction, e.block_identifier?.hash ?? "", Number(e.block_identifier?.index ?? 0));
      if (t.typeName !== "BLOCK") rows.set(t.id, t);
    }
    if (r.next_offset === undefined || r.next_offset === null) break;
    offset = Number(r.next_offset);
  }
}

/** The round's transactions known so far. */
export const roundTxs = () => [...rows.values()];

/** A vote is not counted yet: its lookup failed or has to wait. Ask again shortly. */
export let votesMissing = false;

export interface Change {
  weight: bigint;
  voters: number;
}

/**
 * Change of each validator's total (by lowercase name) since the start of the round that began at
 * height `first`. `window` is the live block window; balance moves below `minMove`, and those of accounts
 * that `cannotVote` (validators), are not looked up.
 */
let turn: Promise<unknown> = Promise.resolve();
export function changesSince(...a: Parameters<typeof read>): ReturnType<typeof read> {
  const r = turn.then(() => read(...a)); // one at a time: they share the state above
  turn = r.catch(() => {});
  return r;
}
async function read(first: number, window: Block[], minMove: bigint, cannotVote: (address: string) => boolean = () => false): Promise<Map<string, Change>> {
  if (first !== roundFirst) {
    // the round before is in the official totals now: its votes are how those accounts vote
    for (const t of [...rows.values()].sort(inOrder)) {
      if ((t.height ?? 0) >= first) continue;
      if (isVote(t) && rowsFrom) known.set(t.sender, { height: t.height ?? 0, shares: sharesOf(t) });
      rows.delete(t.id);
    }
    startBalance.clear();
    lookups = 0;
    roundFirst = first;
  }
  if (!rowsFrom || rowsFrom > first) {
    const at = breaks;
    const reaches = (window[window.length - 1]?.height ?? Infinity) <= first;
    if (!reaches || window.some((b) => b.height >= first && b.transactions > 0)) await readRound(first);
    if (at === breaks) rowsFrom = first;
  }

  const list = [...rows.values()].filter((t) => (t.height ?? 0) >= first).sort(inOrder);
  const moved = new Map<string, bigint>();
  const vote = new Map<string, Transaction>();
  for (const t of list) {
    if (isVote(t)) vote.set(t.sender, t);
    for (const o of t.ops) if (o.amount && isRoot(o.assetId)) moved.set(o.address, (moved.get(o.address) ?? 0n) + BigInt(o.amount));
  }
  const firstVote = new Map<string, number>();
  for (const t of list) if (isVote(t) && !firstVote.has(t.sender)) firstVote.set(t.sender, t.height ?? 0);

  // spread over the round: a few at once, then about one per block
  const allowed = Math.min(MAX_LOOKUPS, 8 + Math.max(0, seen - first));
  const tasks: Promise<unknown>[] = [];
  const ask = (n: number, fn: () => Promise<unknown>) => {
    if (lookups + n > allowed) return;
    lookups += n;
    tasks.push(fn());
  };
  for (const [address, t] of vote) {
    // an answer from after its vote already had the new one
    if ((known.get(address)?.height ?? Infinity) >= firstVote.get(address)!) {
      known.delete(address);
      ask(1, async () => {
        const r = await indexer("/search/transactions", { sender: address, type: "VOTE", max_block: first - 1, limit: 1 }, "background");
        known.set(address, { height: first - 1, shares: sharesFrom(r.transactions?.[0]?.transaction?.metadata?.body?.votes) });
      });
    }
    if (!startBalance.has(address))
      ask(1, async () => {
        const at = t.height ?? 0;
        const r = await indexer("/account/balance", { account_identifier: { address }, block_identifier: { index: at } }, "background");
        let start = BigInt(((r.balances ?? []) as any[]).find((b) => isRoot(b.currency?.metadata?.asset_id))?.value ?? "0");
        for (const x of list) if ((x.height ?? 0) <= at) for (const o of x.ops) if (o.amount && o.address === address && isRoot(o.assetId)) start -= BigInt(o.amount);
        startBalance.set(address, start);
      });
  }
  const unknown = [...moved].filter(([a, v]) => !vote.has(a) && !known.has(a) && abs(v) >= minMove && !cannotVote(a));
  for (const [address] of unknown.sort((a, b) => (abs(b[1]) > abs(a[1]) ? 1 : -1)))
    ask(1, async () => {
      const r = await relay("/account/details", { account_identifier: { address } }, "bulk");
      known.set(address, { height: Number(r.block_identifier?.index ?? 0), shares: sharesFrom(r.vote) });
    });
  votesMissing = false;
  const failed = (await Promise.allSettled(tasks)).filter((r) => r.status === "rejected").length;
  lookups -= failed; // asked again with the next change

  const out = new Map<string, Change>();
  const add = (name: string, weight: bigint, voters = 0) => {
    const c = out.get(name) ?? { weight: 0n, voters: 0 };
    out.set(name, { weight: c.weight + weight, voters: c.voters + voters });
  };
  for (const address of new Set([...vote.keys(), ...moved.keys()])) {
    const before = known.get(address)?.shares;
    const t = vote.get(address);
    if (t && (!before || !startBalance.has(address))) votesMissing = true;
    if (!before) continue;
    const diff = moved.get(address) ?? 0n;
    if (!t) {
      for (const [name, bp] of before) add(name, (diff * BigInt(bp)) / 10_000n);
      continue;
    }
    const start = startBalance.get(address);
    if (start === undefined) continue;
    for (const [name, bp] of before) add(name, -(start * BigInt(bp)) / 10_000n, -1);
    for (const [name, bp] of sharesOf(t)) add(name, ((start + diff) * BigInt(bp)) / 10_000n, 1);
  }
  return out;
}

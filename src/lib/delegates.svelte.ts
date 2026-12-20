/**
 * Validator directory and missed-slot tracking, for the fewest requests.
 *
 * - Directory: the indexer's /validator/snapshot lists every registered validator in one request
 *   (rank, seat, vote weight, voters, status, and its 30-day production: forged / assigned
 *   slots). Read on start (a cached copy shows at once) and every 30 minutes. Between those, the
 *   seated validators' ranks and votes come with each round's /round/validators, which the round
 *   view reads anyway (no extra request), and produced blocks and the last block are counted from
 *   live blocks.
 * - Last block: from the latest 100 blocks (every forging validator has one in them: each has one
 *   slot per 53). A seated validator without one is looked up once (/search/blocks by validator).
 * - Missed slots: the indexer's /search/missed-slots for the last 24 hours (100 per request, a
 *   handful at most), cached, then kept current locally: the slots between two consecutive blocks
 *   are missed, and the round's order says whose they were. A returning visitor reads only what
 *   is new (min_block).
 *
 * - Seats vs votes: a seat changes only when an election check (every 24 rounds, ~2 h 50 min)
 *   swaps one seated validator for one that out-ranks it by votes. So `rank` is the seat in the
 *   current round (from /round/validators, confirmed every round), `voteRank` the place by vote
 *   weight, and a swap the check recorded but has not applied is read from /finality/validator for
 *   every validator whose seat and vote rank disagree (again whenever the seats or that set change,
 *   or a check runs). Vote ranks are taken at each round's start: when the round before had any
 *   transaction (votes, transfers and registrations all move them) the snapshot is read again.
 *
 * Validators are keyed by address: blocks and missed slots name the producer's address, votes name
 * the validator's name. `Delegate.publicKey` holds the address too (see ice.ts).
 */
import { indexer, relay } from "./api";
import { MISSED_WINDOW_HOURS, STORE } from "./site";
import { cachedRound, chain, nextCheckRound, refreshElection, roundFirstSlot, roundOfSlot, slotOf, type RoundOrder } from "./chain";
import { healthFromStreak, slotStatus } from "./roundview";
import { firstLoad, live, nowMs, onNewBlocks } from "./live.svelte";
import { startUsernames, usernameOf } from "./usernames.svelte";
import { load, save } from "./storage";
import { knownWallet } from "./known.svelte";
import { mapSnapshotValidator, mapSummary, mapTx } from "./ice";
import type { Delegate, Transaction } from "./types";
import { txVotes } from "./txinfo";

const DIRECTORY_TTL = 30 * 60_000;

export const dir = $state({
  list: [] as Delegate[],
  loaded: false,
  complete: false,
  voters: {} as Record<string, number>,
  version: 0,
});

const byPk = new Map<string, Delegate>();
const byName = new Map<string, Delegate>();

/** By address (the key validators have here). */
export const delegateByPk = (pk: string | undefined | null) => (pk ? byPk.get(pk.toLowerCase()) : undefined);
export const delegateByAddress = delegateByPk;
export const delegateByName = (n: string) => byName.get(n.toLowerCase());
/**
 * Display name for an address: the validator's name, else the name the account registered
 * (usernames.svelte.ts), else a known wallet's label. Reads `dir.version` so templates re-render.
 */
export function nameOf(address: string | undefined | null): string | undefined {
  void dir.version;
  return delegateByPk(address)?.username ?? usernameOf(address) ?? knownWallet(address)?.name;
}

const dirKey = () => `${STORE}:validators`;

function index() {
  byPk.clear();
  byName.clear();
  const voters: Record<string, number> = {};
  for (const d of dir.list) {
    byPk.set(d.address.toLowerCase(), d);
    byName.set(d.username.toLowerCase(), d);
    if (typeof d.voters === "number") voters[d.publicKey] = d.voters;
  }
  dir.voters = voters;
  dir.version++;
}

/** Seated by seat, then the rest by vote rank, the resigned last. */
const sortList = (list: Delegate[]) =>
  list.sort(
    (a, b) =>
      Number(a.isResigned) - Number(b.isResigned) ||
      (a.rank || 1e9) - (b.rank || 1e9) ||
      (a.voteRank || 1e9) - (b.voteRank || 1e9) ||
      a.username.localeCompare(b.username),
  );

/**
 * Merge rows into the list. With `replace` (a fresh snapshot) the list becomes just `rows`, and
 * only each validator's last block is carried over: the snapshot has none, and for a validator
 * that went dark it came from a one-time lookup that would not run again.
 */
function merge(rows: Delegate[], replace = false) {
  const before = new Map(dir.list.map((d) => [d.publicKey, d]));
  const map = replace ? new Map<string, Delegate>() : new Map(before);
  for (const r of rows) {
    const prev = before.get(r.publicKey);
    if (prev?.blocks.last && (!r.blocks.last || prev.blocks.last.height > r.blocks.last.height)) r.blocks.last = prev.blocks.last;
    const old = replace ? undefined : prev;
    if (old?.blocks.last && (!r.blocks.last || old.blocks.last.height > r.blocks.last.height)) r.blocks.last = old.blocks.last;
    // live blocks counted since the snapshot was read
    if (old && old.blocks.produced > r.blocks.produced && !r.production.assigned) r.blocks.produced = old.blocks.produced;
    // the seat and a recorded swap are not in the snapshot: keep what the round and the finality route said
    if (old && seatsOfRound) {
      r.rank = old.rank;
      r.seated = old.seated;
    }
    if (old?.pending) r.pending = old.pending;
    map.set(r.publicKey, r);
  }
  dir.list = sortList([...map.values()]);
  index();
}

/** Height the snapshot was read at; a block with transactions after it makes the vote ranks stale. */
let snapshotHeight = 0;
let stale = false;

function persist() {
  save(dirKey(), { at: Date.now(), height: snapshotHeight, complete: dir.complete, list: $state.snapshot(dir.list) });
}

async function loadAll(priority: "interactive" | "background") {
  const rows: Delegate[] = [];
  let block: number | undefined;
  for (let offset = 0; offset < 5000; ) {
    const r = await indexer("/validator/snapshot", { offset, limit: 100, ...(block ? { block_identifier: { index: block } } : {}) }, priority);
    block ??= Number(r.block_identifier?.index);
    snapshotHeight = block;
    rows.push(...((r.validators ?? []) as any[]).map(mapSnapshotValidator));
    if (r.next_offset === undefined || r.next_offset === null) break;
    offset = Number(r.next_offset);
  }
  // the snapshot's ranks are the latest round's; drop rows no longer in it (last blocks are kept)
  merge(rows, true);
  fillLastBlocks();
  dir.loaded = true;
  dir.complete = true;
  stale = live.blocks.some((b) => b.height > snapshotHeight && b.transactions > 0);
  const behind = snapshotBehind(rows);
  applySeats(true);
  reapplyVotes();
  persist();
  if (behind) retryBehind();
  else behindTries = 0;
}

/**
 * Vote totals are the round's (taken at its start), and right after a round starts the indexer
 * can still serve the round before. The round's seats (/round/validators, read every round anyway)
 * carry the new totals: if the snapshot disagrees with them it is behind, and is read again
 * shortly (a few times at most), so a vote shows from the round it counts in.
 */
function snapshotBehind(rows: Delegate[]): boolean {
  const r = live.round ? cachedRound(live.round.number) : undefined;
  if (!r?.confirmed) return false;
  const votes = new Map(rows.map((d) => [d.address.toLowerCase(), d.votes]));
  return r.seats.some((s) => {
    const v = votes.get(s.address.toLowerCase());
    return v !== undefined && v !== s.votes;
  });
}
let behindTries = 0;
function retryBehind() {
  if (behindTries >= 6) {
    behindTries = 0;
    stale = true; // the next round start tries again
    return;
  }
  behindTries++;
  setTimeout(() => {
    if (reloading) return;
    reloading = true;
    loadAll("background")
      .catch(() => (stale = true))
      .finally(() => (reloading = false));
  }, 10_000);
}

/** Each validator's newest block among the live window. */
function fillLastBlocks() {
  let changed = false;
  for (const b of [...live.blocks].reverse()) {
    const d = byPk.get(b.generator.address.toLowerCase());
    if (d && (!d.blocks.last || d.blocks.last.height < b.height)) {
      d.blocks.last = { id: b.id, height: b.height, timestamp: b.timestamp };
      changed = true;
    }
  }
  if (changed) dir.version++;
}

/** Seated validators without a block in the window (down for a while): one lookup each, once. */
const looked = new Set<string>();
async function lookUpLastBlocks() {
  const oldest = live.blocks.at(-1)?.height ?? 0;
  for (const d of dir.list) {
    if (!d.seated || d.isResigned || (d.blocks.last && d.blocks.last.height >= oldest) || looked.has(d.address)) continue;
    looked.add(d.address);
    try {
      const r = await indexer("/search/blocks", { validator_identifier: { address: d.address }, limit: 1 }, "bulk");
      const b = r.blocks?.[0];
      if (b) {
        const m = mapSummary(b);
        if (!d.blocks.last || d.blocks.last.height < m.height) d.blocks.last = { id: m.id, height: m.height, timestamp: m.timestamp };
        dir.version++;
      }
    } catch {
      looked.delete(d.address);
    }
  }
  persist();
}

/** Start the directory: cached copy first (instant), then the API. */
export function startDirectory() {
  startUsernames();
  const cached = load<{ at: number; height?: number; complete: boolean; list: Delegate[] }>(dirKey());
  if (cached?.list?.length) {
    snapshotHeight = cached.height ?? 0;
    dir.list = cached.list;
    dir.loaded = true;
    dir.complete = cached.complete;
    index();
  }
  const fresh = cached && Date.now() - cached.at < 5 * 60_000;
  const reload = (p: "interactive" | "background") => loadAll(p).catch(() => setTimeout(() => reload("background"), 15_000));
  // the blocks first: they and the snapshot share the indexer's one heavy-read lane
  void firstLoad.then(async () => {
    if (!fresh) await reload(cached ? "background" : "interactive");
    await applyRoundVotes(!!fresh).catch(() => {});
  });
  // away long enough to reload the window instead of following it: votes may have been skipped
  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (hiddenAt && Date.now() - hiddenAt > 60_000) setTimeout(() => applyRoundVotes(false).catch(() => {}), 3000);
  });
  setInterval(() => {
    if (!document.hidden) reload("background");
  }, DIRECTORY_TTL);

  let lookedUp = false;
  onNewBlocks((blocks, txs) => {
    if (blocks.some((b) => b.height > snapshotHeight && b.transactions > 0)) stale = true;
    for (const t of txs) if (t.typeName === "VOTE" && t.sender) void applyVote(t).catch(() => {});
    for (const b of blocks) {
      const d = byPk.get(b.generator.address.toLowerCase());
      if (d && (!d.blocks.last || d.blocks.last.height < b.height)) {
        d.blocks.produced++;
        if (d.production.forged !== undefined) {
          d.production.forged++;
          d.production.assigned = (d.production.assigned ?? 0) + 1;
          d.production.approval = (d.production.forged / d.production.assigned) * 100;
        }
        d.blocks.last = { id: b.id, height: b.height, timestamp: b.timestamp };
      }
    }
    applySeats();
    dir.version++;
    if (!lookedUp && dir.loaded && live.blocks.length >= 60) {
      lookedUp = true;
      fillLastBlocks();
      setTimeout(lookUpLastBlocks, 3000);
    }
  });
}

/**
 * Votes cast during a round count from the next one (totals are taken at each round's start), so
 * the snapshot shows them only then. Each vote seen live is applied at once as an estimate of the
 * next round's totals, vote ranks and seat arrangement: a vote's weight is the voter's liquid balance split by its
 * basis points, so the change per validator is balance × (new − old basis points) / 10,000, from
 * the voter's balance now and its vote before this one (2 requests per vote). Balance changes of
 * other voters are not followed. The next snapshot replaces the estimate; votes of the current
 * round are applied on top of it again.
 */
interface VoteDelta {
  height: number;
  id: string;
  /** validator name → change in base units */
  weight: Map<string, bigint>;
  /** validator name → +1 new voter, −1 voter gone */
  voters: Map<string, number>;
}
const voteDeltas: VoteDelta[] = [];

async function applyVote(t: Transaction) {
  if (voteDeltas.some((v) => v.id === t.id)) return;
  const [hist, bal] = await Promise.all([
    indexer("/search/transactions", { sender: t.sender, type: "VOTE", limit: 5 }, "background"),
    relay("/account/balance", { account_identifier: { address: t.sender } }, "background"),
  ]);
  const balance = BigInt(((bal.balances ?? []) as any[]).find((b) => !b.currency?.metadata?.asset_id || /^0+$/.test(b.currency.metadata.asset_id))?.value ?? "0");
  const height = t.height ?? live.tip?.height ?? 0;
  // the vote before this one (the indexer may not list this one yet)
  const prevRow = ((hist.transactions ?? []) as any[]).find(
    (e) => e.transaction?.transaction_identifier?.hash !== t.id && Number(e.block_identifier?.index ?? 0) <= height,
  );
  const before = new Map<string, number>();
  for (const v of (prevRow?.transaction?.metadata?.body?.votes ?? []) as any[]) before.set(String(v.validator), Number(v.basis_points ?? 0));
  const after = new Map(txVotes(t).map((v) => [v.validator, v.basisPoints]));
  const delta: VoteDelta = { height, id: t.id, weight: new Map(), voters: new Map() };
  // the old weights were taken before this vote's fee left the balance
  const oldBalance = balance + BigInt(t.fee || "0");
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(name) ?? 0;
    const a = after.get(name) ?? 0;
    const w = (balance * BigInt(a)) / 10000n - (oldBalance * BigInt(b)) / 10000n;
    if (w !== 0n) delta.weight.set(name, w);
    if (!b !== !a) delta.voters.set(name, a ? 1 : -1);
  }
  if (voteDeltas.some((v) => v.id === t.id)) return;
  voteDeltas.push(delta);
  applyDeltas([delta]);
}

/**
 * Votes cast in the current round before this page followed it (just opened, reloaded, or back
 * after a while): one request, then each is applied like a live one (votes already applied are
 * skipped). A cached list may already hold estimates, so it is read fresh first (`reread`).
 */
async function applyRoundVotes(reread: boolean) {
  const first = live.round ? cachedRound(live.round.number)?.firstHeight : 0;
  if (!first) return;
  const r = await indexer("/search/transactions", { type: "VOTE", limit: 100 }, "background");
  const votes = ((r.transactions ?? []) as any[])
    .map((e) => mapTx(e.transaction, "", Number(e.block_identifier?.index ?? 0)))
    .filter((t) => (t.height ?? 0) >= first && t.sender);
  if (!votes.length) return;
  if (reread) await loadAll("background");
  for (const t of votes.reverse()) await applyVote(t).catch(() => {});
}

/** After a snapshot: the votes of the current round again (older ones are in it). */
function reapplyVotes() {
  const first = (live.round ? cachedRound(live.round.number)?.firstHeight : 0) || snapshotHeight + 1;
  for (let i = voteDeltas.length - 1; i >= 0; i--) if (voteDeltas[i].height < first) voteDeltas.splice(i, 1);
  if (voteDeltas.length) applyDeltas(voteDeltas);
}

function applyDeltas(list: VoteDelta[]) {
  let changed = false;
  for (const delta of list) {
    for (const [name, w] of delta.weight) {
      const d = byName.get(name.toLowerCase());
      if (!d) continue;
      const v = BigInt(d.votes) + w;
      d.votes = (v < 0n ? 0n : v).toString();
      changed = true;
    }
    for (const [name, n] of delta.voters) {
      const d = byName.get(name.toLowerCase());
      if (d && typeof d.voters === "number") {
        d.voters = Math.max(0, d.voters + n);
        changed = true;
      }
    }
  }
  if (!changed) return;
  rankByVotes();
  // the seats are arranged by votes too (who holds a seat changes only at an election check)
  dir.list
    .filter((d) => d.seated && d.rank > 0)
    .sort((a, b) => {
      const x = BigInt(b.votes) - BigInt(a.votes);
      return x > 0n ? 1 : x < 0n ? -1 : a.rank - b.rank;
    })
    .forEach((d, i) => (d.rank = i + 1));
  dir.list = sortList([...dir.list]);
  index();
  dir.version++;
}

/**
 * Vote ranks by the current totals, among validators that can hold a seat: the resigned (also those
 * the chain resigned for not forging) have none. Ties keep their order. Returns whether any changed.
 */
function rankByVotes(): boolean {
  let changed = false;
  dir.list
    .filter((d) => !d.isResigned)
    .sort((a, b) => {
      const x = BigInt(b.votes) - BigInt(a.votes);
      return x > 0n ? 1 : x < 0n ? -1 : (a.voteRank || 1e9) - (b.voteRank || 1e9);
    })
    .forEach((d, i) => {
      if (d.voteRank !== i + 1) (d.voteRank = i + 1), (changed = true);
    });
  for (const d of dir.list) if (d.isResigned && d.voteRank !== undefined) (d.voteRank = undefined), (changed = true);
  return changed;
}

/**
 * Seats from the round's /round/validators (read every round anyway): the seat (`rank`) and the
 * weight at the round's start of each seated validator. Everyone else is unseated. Its
 * `ranking_rank` is not used: it still counts validators the chain resigned for not forging, so
 * the vote ranks are worked out here from the weights.
 * Runs once per confirmed round, and again (`force`) after each snapshot.
 */
let seatsOfRound = 0;
let reloading = false;
function applySeats(force = false) {
  const r = live.round ? cachedRound(live.round.number) : undefined;
  if (!r?.confirmed || !dir.loaded || (!force && r.round === seatsOfRound)) return;
  const newRound = r.round !== seatsOfRound;
  seatsOfRound = r.round;
  if (newRound) void refreshElection().then(() => dir.version++).catch(() => {});
  const seat = new Map(r.seats.map((s) => [s.address.toLowerCase(), s]));
  let changed = false;
  for (const d of dir.list) {
    const s = seat.get(d.address.toLowerCase());
    const rank = s ? s.rank : 0;
    if (d.rank !== rank || !!d.seated !== !!s || (s && d.votes !== s.votes)) {
      d.rank = rank;
      d.seated = !!s;
      if (s) d.votes = s.votes;
      changed = true;
    }
  }
  if (rankByVotes()) changed = true;
  if (changed) {
    dir.list = sortList([...dir.list]);
    index();
  }
  // every round start: read the snapshot again (the vote ranks and the seating queue are the round's)
  if (newRound && !reloading && (stale || (r.firstHeight > 0 && snapshotHeight < r.firstHeight))) {
    stale = false;
    reloading = true;
    loadAll("background")
      .catch(() => (stale = true))
      .finally(() => (reloading = false));
    return; // loadAll applies the seats again, then checks the swaps
  }
  checkPending(r).catch(() => (pendingKey = ""));
}

/**
 * Swaps an election check recorded and has not applied yet. A validator can only be named by one
 * if its seat and vote rank disagree (out-ranks a seated one while waiting, or is out-ranked while
 * seated), so only those are asked, one /finality/validator each; again when the seats, that set
 * or the latest check change.
 */
let pendingKey = "";
async function checkPending(r: RoundOrder) {
  const n = chain.activeDelegates;
  const ask = dir.list.filter(
    (d) => d.pending || (!d.isResigned && d.voteRank && (d.seated ? d.voteRank > n : d.voteRank <= n)),
  );
  const key = [r.seats.map((s) => s.address).join(), nextCheckRound(r.round), ask.map((d) => d.address).join()].join("|");
  if (key === pendingKey) return;
  pendingKey = key;
  let changed = false;
  await Promise.all(
    ask.map(async (d) => {
      const f = await relay("/finality/validator", { validator_identifier: { name: d.username } }, "background");
      const pc = f.pending_change;
      const next = pc && (pc.role === "entering" || pc.role === "leaving") ? { role: pc.role as "entering" | "leaving", height: Number(pc.election_height) } : undefined;
      if (d.pending?.role !== next?.role || d.pending?.height !== next?.height) {
        d.pending = next;
        changed = true;
      }
    }),
  );
  if (changed) {
    dir.list = [...dir.list];
    dir.version++;
    persist();
  }
}

// ---------- missed slots ----------
interface MissedEvent {
  /** the slot's start (ms) */
  ms: number;
  slot: number;
  /** validator address */
  pk: string;
  /** height of the block after the gap */
  h?: number;
}
interface ScanState {
  /** heights up to this one are covered (missed slots are listed by the block after the gap) */
  hi: number;
  /** slot of block `hi` */
  hiSlot: number;
  /** start of the covered window (ms) */
  fromMs: number;
  events: MissedEvent[];
}

export const missed = $state({
  /** 0..1 share of the window scanned */
  progress: 0,
  ready: false,
  windowHours: 24,
  /** by validator address */
  counts: {} as Record<string, number>,
  /** latest missed slot per validator (ms) */
  lastMissed: {} as Record<string, number>,
  total: 0,
  /** the scan reaches the tip: health dots are only shown while this holds */
  current: false,
});

// v2: the first version could record false misses (see advanceTo); their caches are dropped
const scanKey = () => `${STORE}:missed2`;
let scan: ScanState | null = null;
const windowMs = () => MISSED_WINDOW_HOURS * 3600_000;

function recount() {
  if (!scan) return;
  const from = nowMs() - windowMs();
  scan.events = scan.events.filter((e) => e.ms >= from);
  const counts: Record<string, number> = {};
  const last: Record<string, number> = {};
  for (const e of scan.events) {
    counts[e.pk] = (counts[e.pk] ?? 0) + 1;
    last[e.pk] = Math.max(last[e.pk] ?? 0, e.ms);
  }
  missed.counts = counts;
  missed.lastMissed = last;
  missed.total = scan.events.length;
  missed.progress = 1;
  missed.ready = true;
  missed.current = !!live.tip && live.tip.height - scan.hi <= 1;
  save(scanKey(), scan);
}

/** Missed slots reported after height `after` (or in the window), all pages, oldest first. */
async function fetchMissed(after: number | null, fromMs: number): Promise<{ events: MissedEvent[]; tip: number }> {
  const events: MissedEvent[] = [];
  let tip = 0;
  for (let offset = 0; offset < 20_000; ) {
    const body: Record<string, unknown> = { offset, limit: 100 };
    if (after !== null) body.min_block = after + 1;
    else body.min_time_ms = Math.floor(fromMs);
    if (tip) body.max_block = tip; // every page at the first page's tip
    const r = await indexer("/search/missed-slots", body, "bulk");
    tip ||= Number(r.block_identifier?.index ?? 0);
    for (const m of (r.missed_slots ?? []) as any[]) {
      events.push({ ms: Number(m.time_ms), slot: Number(m.slot), pk: String(m.validator?.address ?? ""), h: Number(m.next_block_identifier?.index ?? 0) || undefined });
    }
    if (r.next_offset === undefined || r.next_offset === null) break;
    offset = Number(r.next_offset);
  }
  return { events: events.reverse(), tip };
}

let scanning = false;
let queue: Promise<unknown> = Promise.resolve();
const enqueue = (fn: () => Promise<void>) => (queue = queue.then(fn).catch(() => {}));

/**
 * Move the scan's mark (height and its slot) up to `tip`, as far as a block whose slot is known: the
 * newest live block at or below it. Never the height without its slot: the next live block would
 * then look like it followed a gap, and that gap would be counted as missed slots. Blocks between
 * the mark and `tip` are worked out locally later (their gaps are already listed: no duplicates).
 */
function advanceTo(tip: number) {
  if (!scan) return;
  const b = live.blocks.find((x) => x.height <= tip); // newest first
  if (b && b.height > scan.hi) {
    scan.hi = b.height;
    scan.hiSlot = b.slot;
  }
}

/** The scan from the cache, or the whole window. Then catch up with what is new. */
async function catchUp() {
  if (!live.tip) return;
  if (scan && scan.hi >= live.tip.height) return recount();
  const fromMs = nowMs() - windowMs();
  const fresh = !scan || scan.hi < live.tip.height - 3 * 3600 / chain.blocktime; // more than 3 h behind: start over
  const { events, tip } = await fetchMissed(fresh ? null : scan!.hi, fromMs);
  if (fresh) {
    const b = live.blocks.find((x) => x.height <= tip);
    if (!b) return; // no live block to mark from yet: the next try will have one
    scan = { hi: b.height, hiSlot: b.slot, fromMs, events };
  } else {
    const have = new Set(scan!.events.map((e) => e.slot));
    scan!.events.push(...events.filter((e) => !have.has(e.slot)));
    advanceTo(tip);
  }
  recount();
  // blocks that arrived meanwhile (their gaps are worked out locally)
  extend(live.blocks.filter((b) => b.height > scan!.hi).reverse());
}

/**
 * The indexer's list is the truth: every 10 minutes the window is read again (one request, more
 * only with over 100 misses) and replaces every locally worked-out miss it covers.
 */
async function reconcile() {
  if (!scan || !live.tip) return;
  const { events, tip } = await fetchMissed(null, nowMs() - windowMs());
  if (!scan) return;
  const local = scan.events.filter((e) => (e.h !== undefined ? e.h > tip : e.slot > scan!.hiSlot));
  const have = new Set(events.map((e) => e.slot));
  scan.events = [...events, ...local.filter((e) => !have.has(e.slot))];
  advanceTo(tip);
  recount();
}

/** Gaps between consecutive live blocks are missed slots. */
function extend(blocks: { height: number; slot: number }[]): boolean {
  if (!scan) return false;
  const have = new Set(scan.events.map((e) => e.slot));
  for (const b of blocks) {
    if (b.height <= scan.hi) continue;
    if (b.height !== scan.hi + 1) return false;
    for (let s = scan.hiSlot + 1; s < b.slot; s++) {
      if (have.has(s)) continue;
      const o = cachedRound(roundOfSlot(s));
      const pk = o?.order[s - roundFirstSlot(o.round)];
      if (pk) scan.events.push({ ms: chain.epochMs + s * chain.blocktime * 1000, slot: s, pk, h: b.height });
    }
    scan.hi = b.height;
    scan.hiSlot = b.slot;
  }
  recount();
  return true;
}

export async function startMissedScan() {
  missed.windowHours = MISSED_WINDOW_HOURS;
  if (!live.tip || scanning) return;
  scanning = true;
  try {
    localStorage.removeItem(`${STORE}:missed`); // the v1 cache (could hold false misses)
  } catch {
    /* storage disabled */
  }
  scan = load<ScanState>(scanKey());
  if (!scan || typeof scan.hiSlot !== "number" || scan.hi > live.tip.height) scan = null;
  await enqueue(catchUp);
  if (!scan) {
    scanning = false;
    setTimeout(() => startMissedScan(), 10_000);
    return;
  }
  onNewBlocks((blocks) => {
    void enqueue(async () => {
      if (!extend(blocks)) {
        missed.current = false;
        await catchUp();
      }
    });
  });
  setInterval(() => {
    recount(); // old events fall out of the window
    if (scan && live.tip && live.tip.height - scan.hi > 1 && !document.hidden) void enqueue(catchUp);
  }, 60_000);
  setInterval(() => {
    if (!document.hidden) void enqueue(reconcile);
  }, 10 * 60_000);
}

/**
 * Missed slots since the validator's last block (its current streak), oldest first: the scan's,
 * plus a slot of the live round that has passed without a block (before the next block proves it).
 */
function missStreak(d: Delegate): number[] {
  if (!scan) return [];
  const pk = d.address;
  const lastMs = d.blocks.last ? d.blocks.last.timestamp.unix * 1000 : 0;
  const out = missed.lastMissed[pk] ? scan.events.filter((e) => e.pk === pk && e.ms > lastMs).map((e) => e.slot) : [];
  const r = live.round;
  if (r) {
    const i = r.order.indexOf(pk);
    const s = r.firstSlot + i;
    if (i >= 0 && !out.includes(s) && s > scan.hiSlot) {
      const st = slotStatus(r, s, slotOf(live.now, true), live.tip?.slot ?? 0, chain.blocktime * 1000);
      if (st.kind === "missed") out.push(s);
    }
  }
  return out.sort((a, b) => a - b);
}

export function missedSinceLastBlock(d: Delegate): number {
  return missStreak(d).length;
}

/** Forging health; the rule (and why) is in roundview.ts. */
export type Health = "forging" | "missed" | "not-forging" | "unknown";
const lastHealth = new Map<string, Health>();
export function forgingHealth(d: Delegate): Health {
  if (!missed.current) return lastHealth.get(d.publicKey) ?? "unknown";
  // a seated validator that has never had a slot yet (just seated) counts as forging
  const h = healthFromStreak(missStreak(d), chain.activeDelegates);
  lastHealth.set(d.publicKey, h);
  return h;
}

/** Missed slots in the window, by address. */
export const missedCount = (address: string | undefined | null) => (address ? (missed.counts[address] ?? 0) : 0);

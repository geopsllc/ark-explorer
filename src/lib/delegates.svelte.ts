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
 *   weight, and a swap the check recorded but has not applied comes with that check (/finality/election,
 *   or /finality/rounds once when the page was opened after it). Vote ranks are taken at each round's start: when the round before had any
 *   transaction (votes, transfers and registrations all move them) the snapshot is read again.
 *
 * - Registrations and resignations show with their block: they are applied from the transaction
 *   itself (no request), and the next round's snapshot replaces the row.
 *
 * Validators are keyed by address: blocks and missed slots name the producer's address, votes name
 * the validator's name. `Delegate.publicKey` holds the address too (see ice.ts).
 */
import { indexer } from "./api";
import { MISSED_WINDOW_HOURS, STORE } from "./site";
import { cachedRound, chain, lastCheckRoundOf, refreshElection, roundFirstSlot, roundOfSlot, slotOf, swapRounds, type ElectionCheck, type RoundOrder, type SeatChange } from "./chain";
import { healthFromStreak, slotStatus } from "./roundview";
import { firstLoad, live, nowMs, onGap, onNewBlocks, onRoundConfirmed } from "./live.svelte";
import { startUsernames, usernameOf } from "./usernames.svelte";
import { load, save } from "./storage";
import { knownWallet } from "./known.svelte";
import { mapSnapshotValidator, mapSummary, mapTx } from "./ice";
import type { Delegate, Transaction } from "./types";
import { changesSince, lostTrack, noteBlocks, roundTxs, votesMissing } from "./votebook";

const DIRECTORY_TTL = 30 * 60_000;

export const dir = $state({
  list: [] as Delegate[],
  loaded: false,
  complete: false,
  voters: {} as Record<string, number>,
  version: 0,
  /** the latest election check whose outcome is known (its round) */
  checked: 0,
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

/** Seated by seat (also one that resigned and waits for its swap), then the rest by vote rank, the resigned last. */
const sortList = (list: Delegate[]) =>
  list.sort(
    (a, b) =>
      Number(a.isResigned && !a.rank) - Number(b.isResigned && !b.rank) ||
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
    if (prev?.pending) r.pending = prev.pending;
    map.set(r.publicKey, r);
  }
  dir.list = sortList([...map.values()]);
  index();
}

/** Height the snapshot was read at; a block with transactions after it makes the vote ranks stale. */
let snapshotHeight = 0;
let stale = false;

function persist() {
  save(dirKey(), { at: Date.now(), height: snapshotHeight, complete: dir.complete, list: $state.snapshot(dir.list), base: [...base], baseFirst });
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
  stale = live.blocks.some((b) => b.height > snapshotHeight && b.transactions > 0);
  const behind = snapshotBehind(rows);
  const first = live.round ? (cachedRound(live.round.number)?.firstHeight ?? 0) : 0;
  if (!behind && first && snapshotHeight >= first) {
    base = new Map(rows.map((d) => [d.username.toLowerCase(), { votes: d.votes, voters: d.voters ?? 0 }]));
    baseFirst = first;
  }
  // with totals on screen, the round's votes so far are worked out first: they never drop out for a moment
  const at = baseFirst;
  const changes = dir.complete && at ? await Promise.race([changesNow().catch(() => null), new Promise<null>((r) => setTimeout(r, 8000, null))]) : null;
  // the snapshot's ranks are the latest round's; drop rows no longer in it (last blocks are kept)
  merge(rows, true);
  applyValidatorTxs(); // those after the block it was read at
  fillLastBlocks();
  dir.loaded = true;
  dir.complete = true;
  applySeats(true);
  if (changes && at === baseFirst) applyChanges(changes);
  void followVotes();
  void readResignations();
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
  setTimeout(reloadNow, 10_000);
}
let reloading = false;
/** Read the snapshot again; a failed read is tried again shortly. */
function reloadNow() {
  if (reloading) return;
  stale = false;
  reloading = true;
  loadAll("background")
    .catch(() => {
      stale = true;
      retryBehind();
    })
    .finally(() => (reloading = false));
}

/** Registrations and resignations of the round, oldest first, until a snapshot has them. */
let validatorTxs: Transaction[] = [];
/** registrations whose name had to be read */
const nameless = new Set<string>();
function noteValidatorTxs(txs: Transaction[]) {
  const have = new Set(validatorTxs.map((t) => t.id));
  const more = txs.filter((t) => (t.typeName === "VALIDATOR_REGISTER" || t.typeName === "VALIDATOR_RESIGN") && (t.height ?? 0) > snapshotHeight && !have.has(t.id));
  if (!more.length) return;
  validatorTxs = [...validatorTxs, ...more].sort((a, b) => (a.height ?? 0) - (b.height ?? 0) || (a.position ?? 0) - (b.position ?? 0));
  if (dir.loaded) applyValidatorTxs();
}
/**
 * Resignations between the list on screen and the first live block. They pay no fee, so the round's
 * read (votebook.ts) has none. One request, only if there were transactions in between.
 */
async function readResignations() {
  if (!live.blocks.some((b) => b.height > snapshotHeight && b.transactions > 0)) return;
  const r = await indexer("/search/transactions", { type: "VALIDATOR_RESIGN", min_block: snapshotHeight + 1, limit: 100 }, "background").catch(() => null);
  noteValidatorTxs(((r?.transactions ?? []) as any[]).map((e) => mapTx(e.transaction, e.block_identifier?.hash ?? "", Number(e.block_identifier?.index ?? 0))));
}
function applyValidatorTxs() {
  validatorTxs = validatorTxs.filter((t) => (t.height ?? 0) > snapshotHeight);
  if (!validatorTxs.length) return;
  for (const t of validatorTxs) {
    const d = delegateByPk(t.sender);
    if (t.typeName === "VALIDATOR_RESIGN") {
      if (!d) continue;
      // "revoke" takes a temporary resignation back
      d.isResigned = t.body?.kind !== "revoke";
      d.status = d.isResigned ? `resigned_${t.body?.kind ?? "temporary"}` : "active";
    } else if (!d) {
      // an account that already had a name registers with an empty one
      const name = String(t.body?.name || usernameOf(t.sender) || "");
      if (!name) {
        if (!nameless.has(t.id)) nameless.add(t.id), setTimeout(reloadNow, 3000);
        continue;
      }
      dir.list.push(mapSnapshotValidator({ name, address: t.sender, status: "active", registration_height: t.height }));
      // votes for it count from its registration on
      if (baseFirst && !base.has(name.toLowerCase())) base.set(name.toLowerCase(), { votes: "0", voters: 0 });
      index();
    }
  }
  rankByVotes();
  dir.list = sortList([...dir.list]);
  index();
  persist();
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
    if (!d.seated || (d.blocks.last && d.blocks.last.height >= oldest) || looked.has(d.address)) continue;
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
  const cached = load<{ at: number; height?: number; complete: boolean; list: Delegate[]; base?: [string, { votes: string; voters: number }][]; baseFirst?: number }>(dirKey());
  if (cached?.list?.length) {
    snapshotHeight = cached.height ?? 0;
    dir.list = cached.list;
    dir.loaded = true;
    dir.complete = cached.complete;
    if (cached.base && cached.baseFirst) {
      base = new Map(cached.base);
      baseFirst = cached.baseFirst;
    }
    index();
  }
  const fresh = cached?.baseFirst && Date.now() - cached.at < 5 * 60_000;
  const reload = (p: "interactive" | "background") => loadAll(p).catch(() => setTimeout(() => reload("background"), 15_000));
  // the blocks first: they and the snapshot share the indexer's one heavy-read lane
  void firstLoad.then(async () => {
    if (!fresh) await reload(cached ? "background" : "interactive");
    else {
      void followVotes();
      void readResignations();
    }
  });
  // back after a long time away: transactions were skipped, so the seats, totals and votes are read again
  onGap(() => {
    lostTrack(live.tip?.height);
    fillLastBlocks();
    applySeats();
    reloadNow();
  });
  onRoundConfirmed(() => applySeats());
  setInterval(() => {
    if (!document.hidden) reload("background");
  }, DIRECTORY_TTL);

  let lookedUp = false;
  onNewBlocks((blocks, txs) => {
    if (blocks.some((b) => b.height > snapshotHeight && b.transactions > 0)) stale = true;
    noteValidatorTxs(txs);
    if (noteBlocks(blocks, txs)) void followVotes();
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
 * Votes cast and balances moved during a round count from the next one (totals are taken at each
 * round's start), so the snapshot shows them only then. The list shows them at once, as what the next
 * round's totals will be: the official totals of the round that began at `baseFirst`, plus the
 * changes of its transactions so far (votebook.ts). Vote ranks and the seat arrangement follow.
 */
let base = new Map<string, { votes: string; voters: number }>();
let baseFirst = 0;
let following = false;
let followAgain = false;
let followFailed = 0;
let followTimer: ReturnType<typeof setTimeout> | undefined;
function changesNow() {
  // a move below a millionth of all votes would not show
  let all = 0n;
  for (const b of base.values()) all += BigInt(b.votes);
  return changesSince(baseFirst, live.blocks, all / 1_000_000n, (a) => byPk.get(a.toLowerCase())?.isResigned === false);
}
async function followVotes() {
  clearTimeout(followTimer);
  if (following) {
    followAgain = true;
    return;
  }
  following = true;
  try {
    do {
      followAgain = false;
      if (!baseFirst) return;
      const first = baseFirst;
      const changes = await changesNow();
      noteValidatorTxs(roundTxs()); // those from before the page was opened
      if (first === baseFirst) applyChanges(changes);
      else followAgain = true;
    } while (followAgain);
    if (!votesMissing) followFailed = 0;
    else throw new Error("a vote is not counted yet");
  } catch {
    // a read failed: again shortly (the next transaction or round brings it too)
    if (followFailed < 8) followTimer = setTimeout(followVotes, 4000 * ++followFailed);
  } finally {
    following = false;
  }
}

function applyChanges(changes: Awaited<ReturnType<typeof changesSince>>) {
  let changed = false;
  for (const [name, b] of base) {
    const d = byName.get(name);
    if (!d) continue;
    const c = changes.get(name);
    const v = BigInt(b.votes) + (c?.weight ?? 0n);
    const votes = (v < 0n ? 0n : v).toString();
    const voters = Math.max(0, b.voters + (c?.voters ?? 0));
    if (d.votes === votes && d.voters === voters) continue;
    d.votes = votes;
    d.voters = voters;
    changed = true;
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
function applySeats(force = false) {
  const r = live.round ? cachedRound(live.round.number) : undefined;
  if (!r?.confirmed || !dir.loaded || (!force && r.round === seatsOfRound)) return;
  const newRound = r.round !== seatsOfRound;
  seatsOfRound = r.round;
  // every round start: read the snapshot again (the vote ranks and the seating queue are the round's)
  const reload = newRound && (stale || reloading || (r.firstHeight > 0 && (snapshotHeight < r.firstHeight || baseFirst < r.firstHeight)));
  // the totals on screen already have this round's votes, or will in a moment: not the round's start again
  const totals = force || (!reload && baseFirst !== r.firstHeight);
  const seat = new Map(r.seats.map((s) => [s.address.toLowerCase(), s]));
  let changed = false;
  for (const d of dir.list) {
    const s = seat.get(d.address.toLowerCase());
    const rank = s ? s.rank : 0;
    if (d.rank !== rank || !!d.seated !== !!s || (s && totals && d.votes !== s.votes)) {
      d.rank = rank;
      d.seated = !!s;
      if (s && totals) d.votes = s.votes;
      changed = true;
    }
  }
  if (rankByVotes()) changed = true;
  if (changed) {
    dir.list = sortList([...dir.list]);
    index();
  }
  markSwap();
  if (!newRound) return;
  void followElection(r);
  if (reload) reloadNow(); // applies the seats again
  else void followVotes(); // the seats brought the round's own totals
}

/**
 * The latest election check: the swap it recorded (at most one), until the seats show it. In a check
 * round it comes with the election rules, read every round anyway; a page opened later in between
 * reads that round once from the indexer.
 */
let recorded: (SeatChange & { check: number }) | null = null;
let recordedRead = false;
async function followElection(r: RoundOrder, tries = 0) {
  try {
    const e = await refreshElection();
    const check = lastCheckRoundOf(r.round);
    if (check > 0 && dir.checked !== check) {
      // no new swap is recorded while one waits for finality: that one stays, and when finality is that
      // late the checks before this one are read too (a page just opened always reads one back)
      const back = Math.max(recordedRead ? 0 : 1, Math.ceil(swapRounds() / chain.electionCheckRounds - 1));
      const older = Math.max(1, check - back * chain.electionCheckRounds);
      let rows: ElectionCheck[] = e.checked && Number(e.round) === check ? [e] : [];
      if (!rows.length || (!rows[0].change && !swapDue() && older < check))
        rows = (await indexer("/finality/rounds", { min_round: older, max_round: check, limit: Math.min(100, check - older + 1) }, "background")).rounds ?? [];
      const last = rows.filter((x) => x.change).sort((a, b) => Number(b.round) - Number(a.round))[0];
      if (last) recorded = { ...last.change!, check: Number(last.round) };
      else if (!swapDue()) recorded = null;
      dir.checked = check;
      recordedRead = true;
    }
    markSwap();
    dir.version++;
    persist();
  } catch {
    if (tries < 8) setTimeout(() => seatsOfRound === r.round && void followElection(r, tries + 1), 5000);
  }
}
const swapDue = () => !!recorded && !delegateByPk(recorded.entering)?.seated && !!delegateByPk(recorded.leaving)?.seated;
function markSwap() {
  if (!dir.checked) return; // not read yet: the cached copy's marks stay
  const due = swapDue() ? recorded : null;
  for (const d of dir.list) {
    const role = due?.entering === d.address ? "entering" : due?.leaving === d.address ? "leaving" : undefined;
    if (d.pending?.role !== role || (role && (d.pending?.height !== Number(due!.election_height) || d.pending.check !== due!.check)))
      d.pending = role && { role, height: Number(due!.election_height), check: due!.check };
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

/**
 * Delegate directory, voter counts and missed-block tracking.
 *
 * With the Core v3 indexer (gateway.ts) the top 100, their voters and the missed turns come from the
 * snapshot and the stream, and the full list is one request. The plan below is for when the public
 * API has to be used; voter counts beyond the top 100 always come from it.
 *
 * Request plan (the public API allows 200 requests/min per IP):
 * - Directory: ~14 pages of 100. Page 1 (ranks 1-100) is loaded first and refreshed when a vote
 *   lands, within 30 s of any other transaction, and at each round change; the rest load in the
 *   background and refresh every 30 min. Produced blocks and last block are updated locally from
 *   live blocks, so they are exact between refreshes.
 * - Voter counts (voters with >= 1 ARK): the API has no bulk form, so it is one
 *   `/delegates/{pk}/voters?limit=1&balance.from=1e8` per delegate on screen, 6 at a time, in screen
 *   order, cached for 30 min (51 counts take a few seconds).
 * - Missed blocks: the API has no missed-block data, so it is derived from block timestamps: a
 *   gap between two consecutive blocks means the slots in between were missed, and the forging
 *   order says by whom. The last MISSED_WINDOW_HOURS (24) are scanned once, then kept current from
 *   live blocks and cached, so a returning visitor only scans what is new. The window is read in
 *   height ranges of 100 blocks (108 requests for 24 h, bulk priority), and every range is kept as
 *   it comes, so a refused request (other apps share the IP's 200/min) only pauses the scan. Should
 *   ranges be limited again (see `rangeWait` in src/lib/api.ts), it is read per delegate instead
 *   (`/delegates/{pk}/blocks`, ~3 pages each).
 */
import { get, rangeWait, RateLimitError } from "./api";
import { blockAt, blocksByForgers, blocksRange } from "./blocks";
import { MISSED_WINDOW_HOURS, STORE } from "./site";
import { chain, guessOrder, knownOrder, roundOf, roundOrder, slotAt, slotOf } from "./chain";
import { healthFromStreak } from "./roundview";
import { readValidators, usable, type GwSnapshot, type GwValidator } from "./gateway";
import { gatewayListeners, gatewayStart, live, nowMs, onNewBlocks } from "./live.svelte";
import { load, save } from "./storage";
import { knownWallet } from "./known.svelte";
import { txVotes } from "./txinfo";
import type { Block, Delegate, Transaction } from "./types";

const DIRECTORY_TTL = 30 * 60_000;
const VOTERS_TTL = 30 * 60_000;

export const dir = $state({
  list: [] as Delegate[],
  loaded: false,
  complete: false,
  voters: {} as Record<string, number>,
  version: 0,
});

const byPk = new Map<string, Delegate>();
const byAddress = new Map<string, Delegate>();
const byName = new Map<string, Delegate>();

export const delegateByPk = (pk: string | undefined | null) => (pk ? byPk.get(pk) : undefined);
export const delegateByAddress = (a: string | undefined | null) => (a ? byAddress.get(a) : undefined);
export const delegateByName = (n: string) => byName.get(n.toLowerCase());
/**
 * Display name for an address: the validator's name, else a known wallet's (exchange or team).
 * Reads `dir.version` so templates re-render.
 */
export function nameOf(address: string | undefined | null): string | undefined {
  void dir.version;
  return delegateByAddress(address)?.username ?? knownWallet(address)?.name;
}

const dirKey = () => `${STORE}:delegates`;
const votersKey = () => `${STORE}:voters1`;

function index() {
  byPk.clear();
  byAddress.clear();
  byName.clear();
  for (const d of dir.list) {
    byPk.set(d.publicKey, d);
    byAddress.set(d.address, d);
    byName.set(d.username.toLowerCase(), d);
  }
  dir.version++;
}

/** `exact`: the rows are right even where they look older (after a fork) */
function merge(rows: Delegate[], exact = false) {
  const map = new Map(dir.list.map((d) => [d.publicKey, d]));
  for (const r of rows) {
    const old = map.get(r.publicKey);
    // keep a locally newer last block (from live blocks) over a slightly stale API row
    if (!exact && old?.blocks.last && r.blocks.last && old.blocks.last.height > r.blocks.last.height) {
      r.blocks = old.blocks;
    }
    map.set(r.publicKey, r);
  }
  dir.list = [...map.values()].sort(
    (a, b) => Number(a.isResigned) - Number(b.isResigned) || (a.rank || 1e9) - (b.rank || 1e9) || a.username.localeCompare(b.username),
  );
  index();
}

function persist() {
  save(dirKey(), { at: Date.now(), listAt, complete: dir.complete, list: $state.snapshot(dir.list) });
}

/** top page reads in the order they were sent: an answer older than the one shown is dropped */
let topSent = 0;
let topShown = 0;
async function loadPage(page: number, priority: "interactive" | "background"): Promise<number> {
  const sent = page === 1 ? ++topSent : 0;
  const body = await get(`/delegates?page=${page}&limit=100&orderBy=rank:asc`, priority);
  const rows = body.data as Delegate[];
  if (page === 1) {
    if (sent < topShown) return body.meta?.pageCount ?? 1;
    topShown = sent;
  }
  merge(rows);
  if (page === 1 && rows.length) dropOutdatedRanks(rows, priority);
  return body.meta?.pageCount ?? 1;
}

/**
 * The top page names every delegate ranked 1..100 right now. Anyone else still holding a rank in
 * that range here has dropped out of it since: their row is out of date, so it is fetched again
 * (and shown without a rank meanwhile, instead of sharing a rank with the delegate now holding it).
 */
function dropOutdatedRanks(rows: Delegate[], priority: "interactive" | "background") {
  const fresh = new Set(rows.map((r) => r.publicKey));
  const maxRank = Math.max(...rows.map((r) => r.rank || 0));
  const outdated = dir.list.filter((d) => d.rank && d.rank <= maxRank && !fresh.has(d.publicKey));
  if (!outdated.length) return;
  for (const d of outdated) d.rank = 0;
  merge([]);
  for (const d of outdated)
    get(`/delegates/${d.publicKey}`, priority)
      .then((b) => {
        merge([b.data as Delegate]);
        persist();
      })
      .catch(() => {});
}

let fullLoad: Promise<void> | null = null;
async function loadAll() {
  const pages = await loadPage(1, "interactive");
  dir.loaded = true;
  for (let p = 2; p <= pages; p++) await loadPage(p, "background");
  dir.complete = true;
  persist();
}

// ---------- live votes ----------
// The API has a delegate's new vote weight with the block that changed it, so the top page (one
// request) is read again as soon as a vote lands. Other transactions move weights too (a voter's
// balance is its weight) but come far more often: those refresh at most every MOVES_GAP_MS, to stay
// well inside the 200 requests a minute. Delegates a vote names are checked for the change: should a
// node behind the load balancer still lag, they are read again a moment later.
const MOVES_GAP_MS = 30_000;
let movesTimer: ReturnType<typeof setTimeout> | undefined;
const VOTE_RECHECK_MS = [0, 3000, 8000];
/** when the top page was last read */
let topAt = 0;
let refreshing: Promise<void> | null = null;
let again = false;

/**
 * Read the top page again. Votes and round changes go at "interactive" priority, ahead of the
 * missed-block scan, which on a first visit uses up the background share of the request budget for
 * a minute; the rest is background, one at a time (asked again meanwhile: one more read after it).
 */
async function refreshTop(priority: "interactive" | "background" = "background"): Promise<void> {
  const read = () => {
    topAt = Date.now();
    return loadPage(1, priority).then(persist).catch(() => {});
  };
  if (priority === "interactive") return read();
  if (refreshing) {
    again = true;
    return refreshing;
  }
  refreshing = (async () => {
    do {
      again = false;
      await read();
    } while (again);
  })().finally(() => (refreshing = null));
  return refreshing;
}

async function refreshVotes(named: string[]) {
  if (document.hidden) return; // read again when the tab is shown
  const votesOf = (pk: string) => byPk.get(pk)?.votes;
  const before = new Map(named.map((pk) => [pk, votesOf(pk)]));
  for (const wait of VOTE_RECHECK_MS) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    await refreshTop(named.length ? "interactive" : "background");
    // below the top 100: not on that page
    const below = [...before.keys()].filter((pk) => !((byPk.get(pk)?.rank || 1e9) <= 100));
    await Promise.all(below.map((pk) => get(`/delegates/${pk}`, "background").then((b) => merge([b.data as Delegate])).catch(() => {})));
    if ([...before].every(([pk, v]) => votesOf(pk) !== v)) break;
  }
  if (named.length) void recountVoters(named);
}

function onVoteMoves(blocks: Block[], txs: Transaction[]) {
  if (!blocks.some((b) => b.transactions > 0)) return;
  const named = txs.flatMap(txVotes).map((v) => v.publicKey);
  if (named.length) void refreshVotes(named);
  else movesTimer ??= setTimeout(() => {
    movesTimer = undefined;
    void refreshVotes([]);
  }, Math.max(0, topAt + MOVES_GAP_MS - Date.now()));
}

/** Voter counts of delegates a vote named, for those already counted (the others come when shown). */
async function recountVoters(pks: string[]) {
  for (const pk of new Set(pks)) {
    if (dir.voters[pk] === undefined) continue;
    try {
      const body = await get(`/delegates/${pk}/voters?limit=1&balance.from=100000000`, "background");
      if (typeof body.meta?.totalCount !== "number" || body.meta.totalCount === dir.voters[pk]) continue;
      dir.voters = { ...dir.voters, [pk]: body.meta.totalCount };
      save(votersKey(), { at: votersAt || Date.now(), counts: $state.snapshot(dir.voters) });
    } catch {
      /* the next 30 min refresh has it */
    }
  }
}

// ---------- validators from the indexer ----------
const timestampOf = (ms: number) => ({ epoch: Math.round((ms - chain.epochMs) / 1000), unix: Math.round(ms / 1000), human: new Date(ms).toISOString() });
/** Votes as a percentage of the supply (the public API's approval, which the indexer leaves out). */
const approvalOf = (votes: string) => (live.supply ? (Number(votes) / Number(live.supply)) * 100 : 0);

function mapRow(v: GwValidator): Delegate {
  return {
    username: v.username,
    address: v.address,
    publicKey: v.publicKey,
    votes: v.votes,
    rank: v.rank,
    isResigned: v.resigned,
    blocks: { produced: v.produced, last: v.last ? { id: v.last.id, height: v.last.height, timestamp: timestampOf(v.last.timestamp) } : undefined },
    production: { approval: approvalOf(v.votes) },
    forged: { fees: v.fees, rewards: v.rewards, total: String(BigInt(v.fees) + BigInt(v.rewards)) },
  };
}

/** Counts that come with the rows; null ones are counted later or read when shown. */
function takeVoters(rows: GwValidator[]) {
  const got = rows.filter((v) => typeof v.voters === "number");
  for (const v of got) fetched.add(v.publicKey);
  if (got.some((v) => dir.voters[v.publicKey] !== v.voters)) dir.voters = { ...dir.voters, ...Object.fromEntries(got.map((v) => [v.publicKey, v.voters as number])) };
}

/** Validators the snapshot or an event described: the stream keeps those current, the full list may be older. */
let followed = new Set<string>();
/** when the full list was last read */
let listAt = 0;

gatewayListeners.snapshot = (s, newer) => {
  topShown = topSent; // answers of the public API still on their way are older
  const rows = s.validators.map(mapRow);
  followed = new Set(rows.map((r) => r.publicKey));
  const top = Math.max(...rows.map((r) => r.rank));
  const dropped = dir.list.filter((d) => d.rank && d.rank <= top && !followed.has(d.publicKey));
  for (const d of dropped) d.rank = 0; // out of the top 100 since: the full list says where
  merge(rows, true);
  takeVoters(s.validators);
  countBlocks(newer);
  dir.loaded = true;
  persist();
  save(votersKey(), { at: votersAt || Date.now(), counts: $state.snapshot(dir.voters) });
  adoptMissed(s);
  if (dropped.length || !dir.complete || Date.now() - listAt > DIRECTORY_TTL) void readList();
};

/** Every validator, in one request (for the standby and resigned lists, and names). */
let listing: Promise<boolean> | null = null;
function readList(): Promise<boolean> {
  return (listing ??= readValidators()
    .then((all) => {
      if (!all?.length) return false;
      merge(all.filter((v) => !followed.has(v.publicKey)).map(mapRow), true);
      takeVoters(all.filter((v) => !followed.has(v.publicKey)));
      dir.complete = true;
      listAt = Date.now();
      persist();
      return true;
    })
    .finally(() => (listing = null)));
}

gatewayListeners.votes = (changed) => {
  const rows: Delegate[] = [];
  for (const v of changed) {
    followed.add(v.publicKey);
    const old = byPk.get(v.publicKey);
    if (!old) continue; // new: its whole row comes with `validators`
    rows.push({ ...($state.snapshot(old) as Delegate), votes: v.votes, rank: v.rank, isResigned: v.resigned, production: { approval: approvalOf(v.votes) } });
  }
  merge(rows);
  takeVoters(changed);
};

gatewayListeners.validators = (list) => {
  for (const v of list) followed.add(v.publicKey);
  merge(list.map(mapRow));
  takeVoters(list);
  persist();
};

gatewayListeners.lost = () => {
  if (Date.now() - topAt > 10_000) void refreshTop("interactive");
};

/** Start the directory: cached copy first (instant), then the indexer or the API. */
export function startDirectory() {
  const cached = load<{ at: number; listAt?: number; complete: boolean; list: Delegate[] }>(dirKey());
  if (cached?.list?.length) {
    dir.list = cached.list;
    dir.loaded = true;
    dir.complete = cached.complete;
    index();
  }
  // cached voter counts show at once, even expired ones; expired ones are refetched in the background
  const v = load<{ at: number; counts: Record<string, number> }>(votersKey());
  if (v?.counts) {
    dir.voters = v.counts;
    if (Date.now() - v.at < VOTERS_TTL) {
      votersAt = v.at;
      fetched = new Set(Object.keys(v.counts));
    }
  }

  // the full list of an earlier visit is good for DIRECTORY_TTL (the snapshot brings the top 100)
  listAt = cached?.complete ? (cached.listAt ?? 0) : 0;
  void gatewayStart.then(async (ok) => {
    if (ok && (await (listing ?? dir.complete))) return;
    if (!dir.complete || Date.now() - (cached?.at ?? 0) > DIRECTORY_TTL) fullLoad = loadAll().catch(() => {}).finally(() => (fullLoad = null));
    else refreshTop("background");
  });
  followDirectory();
}

/** Adds blocks to their validators' totals; blocks counted before change nothing. */
function countBlocks(blocks: Block[]) {
  for (const b of blocks) {
    const d = byPk.get(b.generator.publicKey);
    if (d && (!d.blocks.last || d.blocks.last.height < b.height)) {
      d.blocks.produced++;
      d.blocks.last = { id: b.id, height: b.height, timestamp: b.timestamp };
      const add = (a: string, c: string) => String(BigInt(a) + BigInt(c));
      d.forged = { fees: add(d.forged.fees, b.forged.fee), rewards: add(d.forged.rewards, b.forged.reward), total: add(add(d.forged.total, b.forged.fee), b.forged.reward) };
    }
  }
}
gatewayListeners.blocks = countBlocks;

function followDirectory() {
  // blocks are not followed while the tab is hidden: read the votes again when it is back
  document.addEventListener("visibilitychange", () => {
    // (a moment later: the indexer usually has it all by then)
    setTimeout(() => {
      if (!document.hidden && !usable() && Date.now() - topAt > 10_000) refreshTop("interactive");
    }, 1000);
  });
  setInterval(() => {
    if (document.hidden) return;
    if (usable()) void readList();
    else if (!fullLoad) fullLoad = loadAll().catch(() => {}).finally(() => (fullLoad = null));
  }, DIRECTORY_TTL);

  // votes move with transactions: refresh the top page when a block brings some, and at each
  // round change (block rewards move them too)
  let lastRound = 0;
  onNewBlocks((blocks, txs) => {
    const polled = !usable();
    if (polled) onVoteMoves(blocks, txs);
    countBlocks(blocks);
    // Core ranks delegates anew when a round's last block is applied: read the ranking right then, so
    // it is up before the new round's first block, and once more at that block (a node behind the
    // load balancer may lag). Every visible tab does (not just the polling one).
    const tip = blocks[blocks.length - 1].height;
    const r = roundOf(tip);
    if (polled && !document.hidden && (roundOf(tip + 1) !== r || (lastRound && r !== lastRound))) refreshTop("interactive");
    lastRound = r;
  });
}

// ---------- voter counts ----------
let votersQueue: string[] = [];
let votersRunning = false;
let votersAt = 0;
/** counts fetched in the current TTL period; the others on screen are older and get refetched */
let fetched = new Set<string>();
/** Fetch voter counts for these delegates in the background (only ones not cached). */
const VOTER_WORKERS = 6;
const VOTER_TRIES = 3;

/**
 * Counts are collected off screen and shown together when the batch is done, so the column fills
 * (or refreshes) in one go instead of row by row. Old counts stay on screen until then.
 */
export function wantVoters(pks: string[]) {
  wanted = pks;
  void gatewayStart.then(() => wanted === pks && countVoters(pks)); // the snapshot brings most of them
}
let wanted: string[] = [];
function countVoters(pks: string[]) {
  if (votersAt && Date.now() - votersAt > VOTERS_TTL) {
    // the indexer keeps its counts current
    fetched = new Set(usable() ? [...followed].filter((pk) => (byPk.get(pk)?.rank || 1e9) <= 100) : []);
    votersAt = 0;
  }
  votersQueue = pks.filter((pk) => !fetched.has(pk));
  if (votersRunning || !votersQueue.length) return;
  votersRunning = true;
  const batch: Record<string, number> = {};
  const tries: Record<string, number> = {};
  const worker = async () => {
    while (votersQueue.length) {
      const pk = votersQueue.shift()!;
      if (fetched.has(pk)) continue;
      try {
        // like ArkScan: only voters holding at least 1 ARK (dust wallets would more than double the count)
        const body = await get(`/delegates/${pk}/voters?limit=1&balance.from=100000000`, "background");
        batch[pk] = body.meta?.totalCount ?? 0;
        fetched.add(pk);
      } catch {
        // retry a few times so one failed request doesn't leave a gap in the column
        if ((tries[pk] = (tries[pk] ?? 0) + 1) < VOTER_TRIES) votersQueue.push(pk);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  };
  // a few at a time: 51 counts in a few seconds instead of ~20 s one by one
  Promise.all(Array.from({ length: VOTER_WORKERS }, worker)).finally(() => {
    votersRunning = false;
    if (!Object.keys(batch).length) return;
    if (!votersAt) votersAt = Date.now();
    dir.voters = { ...dir.voters, ...batch };
    save(votersKey(), { at: votersAt, counts: $state.snapshot(dir.voters) });
  });
}

// ---------- missed blocks ----------
interface MissedEvent {
  slot: number;
  height: number; // the height that was being forged
  pk: string;
}
interface ScanState {
  lo: number; // lowest scanned height
  loSlot: number;
  hi: number; // highest scanned height
  hiSlot: number;
  events: MissedEvent[];
}

export const missed = $state({
  /** 0..1 share of the window scanned */
  progress: 0,
  ready: false,
  windowHours: 24,
  counts: {} as Record<string, number>,
  /** latest missed slot per delegate */
  lastMissed: {} as Record<string, number>,
  total: 0,
  /** the scan reaches the tip: health dots are only shown while this holds */
  current: false,
});

const scanKey = () => `${STORE}:missed`;
let scan: ScanState | null = null;
// Like Core's detectMissedBlocks: a gap records at most activeDelegates misses, the first ones after
// the previous block (a longer gap is a network stall, not 51+ individual failures).
const MAX_GAP = 51;

const windowSlots = () => Math.round((MISSED_WINDOW_HOURS * 3600) / chain.blocktime);

/** `missed`: who missed a turn right before it, when the indexer said so */
type Point = { height: number; slot: number; pk?: string; missed?: string[] };

/** Where each recent round's scanned blocks sit (slot % 51 -> generator), for `guessOrder`. */
const roundSeen = new Map<number, Map<number, string>>();
const orderStats = { known: 0, guessed: 0, fetched: 0 };

function noteSeen(points: Point[]) {
  for (const p of points) {
    if (!p.pk) continue;
    const r = roundOf(p.height);
    let m = roundSeen.get(r);
    if (!m) {
      roundSeen.set(r, (m = new Map()));
      if (roundSeen.size > 12) roundSeen.delete(roundSeen.keys().next().value!);
    }
    m.set(p.slot % chain.activeDelegates, p.pk);
  }
}

/** A round's order: in hand, else worked out from its own blocks, else from the API. */
async function orderFor(round: number): Promise<string[]> {
  const k = knownOrder(round);
  if (k) return orderStats.known++, k;
  const g = guessOrder(round, roundSeen.get(round) ?? new Map());
  if (g) return orderStats.guessed++, g;
  orderStats.fetched++;
  return roundOrder(round, "bulk");
}

async function gapEvents(a: Point, b: Point): Promise<MissedEvent[]> {
  if (b.slot - a.slot <= 1) return [];
  if (b.missed?.length === b.slot - a.slot - 1) return b.missed.slice(0, MAX_GAP).map((pk, i) => ({ slot: a.slot + 1 + i, height: b.height, pk }));
  const order = await orderFor(roundOf(b.height));
  const out: MissedEvent[] = [];
  // the missing block would have had b's height, so b's round order decides who missed (Core uses the
  // round state at that height too, which is the next round right after a round's last block)
  for (let s = a.slot + 1; s < Math.min(b.slot, a.slot + 1 + MAX_GAP); s++) {
    out.push({ slot: s, height: b.height, pk: order[s % chain.activeDelegates] });
  }
  return out;
}

async function eventsIn(blocks: Point[]): Promise<MissedEvent[]> {
  noteSeen(blocks);
  const out: MissedEvent[] = [];
  for (let i = 1; i < blocks.length; i++) {
    if (blocks[i].height === blocks[i - 1].height + 1) out.push(...(await gapEvents(blocks[i - 1], blocks[i])));
  }
  return out;
}

function recount() {
  if (!scan) return;
  const from = slotAt(nowMs()) - windowSlots();
  scan.events = scan.events.filter((e) => e.slot >= from);
  const counts: Record<string, number> = {};
  const last: Record<string, number> = {};
  for (const e of scan.events) {
    counts[e.pk] = (counts[e.pk] ?? 0) + 1;
    last[e.pk] = Math.max(last[e.pk] ?? 0, e.slot);
  }
  missed.counts = counts;
  missed.lastMissed = last;
  missed.total = scan.events.length;
  const span = Math.max(0, scan.hiSlot - Math.max(scan.loSlot, from));
  missed.progress = Math.min(1, span / windowSlots());
  if (scan.loSlot <= from) missed.progress = 1;
  missed.ready = missed.progress >= 1;
  missed.current = !!live.tip && live.tip.height - scan.hi <= 2;
  save(scanKey(), scan);
}

const toPoint = (b: Block): Point => ({ height: b.height, slot: slotOf(b.timestamp.epoch), pk: b.generator.publicKey, missed: b.missed });

/** Blocks in [from, to] (at most 100) as points: the live window first, then by height or one list query. */
async function rangeAsc(from: number, to: number, priority: "bulk" | "background" = "bulk") {
  return (await blocksRange(from, to, priority, undefined, live.blocks)).map(toPoint);
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Every block in [from, to] as points, oldest first, read per delegate. Heights no delegate in the
 * directory covered (one that just appeared) are read by height when few; the result is the
 * contiguous run that ends at `to` (empty if `to` itself could not be read).
 */
async function windowPoints(from: number, to: number): Promise<Point[]> {
  const forgers = dir.list.filter((d) => (d.blocks.last?.height ?? 0) >= from).map((d) => d.publicKey);
  const { blocks, missing } = await blocksByForgers(from, to, forgers, "bulk");
  const byHeight = new Map(blocks.map((b) => [b.height, b]));
  if (missing.length && missing.length <= 25) {
    for (const b of await Promise.all(missing.map((h) => blockAt(h, "bulk")))) if (b) byHeight.set(b.height, b);
  }
  const out: Block[] = [];
  for (let h = to; h >= from; h--) {
    const b = byHeight.get(h);
    if (!b) break;
    out.push(b);
  }
  return out.reverse().map(toPoint);
}

/** Height ranges of 100 read at once while filling back. */
const FILL_PARALLEL = 3;
/**
 * The next blocks below `lo` (down to `from`), oldest first: FILL_PARALLEL ranges at once. A range
 * that fails costs only itself and the ones below it: the contiguous run that ends at lo - 1 is
 * returned, and the scan goes on from there. Throws if there is none.
 */
async function rangesBelow(lo: number, from: number): Promise<Point[]> {
  const jobs: Promise<Point[]>[] = [];
  for (let top = lo - 1; top >= from && jobs.length < FILL_PARALLEL; top -= 100) jobs.push(rangeAsc(Math.max(from, top - 99), top));
  const out: Point[] = []; // newest first
  for (const [i, r] of (await Promise.allSettled(jobs)).entries()) {
    if (r.status === "rejected") {
      if (i === 0) throw r.reason;
      break;
    }
    for (const p of r.value.reverse()) {
      if (p.height !== lo - 1 - out.length) return out.reverse();
      out.push(p);
    }
  }
  return out.reverse();
}

let scanning = false;
// Every change to the scan runs through this queue, one at a time: live blocks, catch-up after a
// gap and the backward fill all move scan.hi / scan.lo, so they must never interleave.
let queue: Promise<unknown> = Promise.resolve();
const enqueue = (fn: () => Promise<void>) => (queue = queue.then(fn).catch(() => {}));

/** Fresh scan of the latest 100 blocks (first visit, or after a gap too long to fill). */
async function freshScan(): Promise<boolean> {
  const tip = live.tip;
  if (!tip) return false;
  const pts = await rangeAsc(Math.max(1, tip.height - 99), tip.height, "background");
  if (!pts.length) return false;
  scan = { lo: pts[0].height, loSlot: pts[0].slot, hi: pts.at(-1)!.height, hiSlot: pts.at(-1)!.slot, events: await eventsIn(pts) };
  recount();
  return true;
}

/** Append blocks above scan.hi, if they continue it without a gap. */
async function extend(points: Point[]): Promise<boolean> {
  if (!scan) return false;
  const pts = points.filter((p) => p.height > scan!.hi);
  if (!pts.length) return true;
  if (pts[0].height !== scan.hi + 1) return false;
  scan.events.push(...(await eventsIn([{ height: scan.hi, slot: scan.hiSlot }, ...pts])));
  scan.hi = pts.at(-1)!.height;
  scan.hiSlot = pts.at(-1)!.slot;
  recount();
  return true;
}

/**
 * Bring the scan up to the tip. Runs on start and after ANY gap: a hidden tab or a sleeping laptop
 * reloads the recent blocks without announcing them, and a follower tab may miss messages.
 */
async function catchUp(): Promise<void> {
  for (let tries = 0; scan && live.tip && scan.hi < live.tip.height && tries < 50; ) {
    // too far behind to fill (more than the window): start over from the tip
    if (live.tip.height - scan.hi > windowSlots()) {
      if (!(await freshScan())) return;
      fillBack();
      continue;
    }
    try {
      const pts = await rangeAsc(scan.hi + 1, Math.min(scan.hi + 100, live.tip.height), "background");
      if (!pts.length || !(await extend(pts))) tries++;
    } catch {
      tries++;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

/** Fill backward down to the start of the window (bulk priority, paused while hidden). */
let filling = false;
async function fillBack() {
  if (filling) return;
  filling = true;
  try {
    while (scan && scan.lo > 1 && scan.loSlot > slotAt(nowMs()) - windowSlots()) {
      if (document.hidden) {
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      if (!dir.loaded) {
        await pause(2000); // the directory names the delegates whose blocks are read
        continue;
      }
      try {
        const lo = scan.lo;
        // the rest of the window holds at most one block per slot
        const need = scan.loSlot - (slotAt(nowMs()) - windowSlots());
        let pts: Point[];
        if (rangeWait() === 0) {
          pts = await rangesBelow(lo, Math.max(1, lo - need));
        } else {
          // ranges are limited (again): per delegate, then one list query if that left a hole
          // right below the scan (waits for the lane)
          pts = await windowPoints(Math.max(1, lo - need), lo - 1);
          if (!pts.length) pts = await rangeAsc(Math.max(1, lo - 100), lo - 1);
        }
        if (!pts.length) break;
        // applied 100 blocks at a time, newest first: `guessOrder` works from the last few rounds
        // seen (roundSeen keeps 12), so a whole day at once would leave every older gap to a fetch
        for (let end = pts.length; end > 0; end -= 100) {
          const part = pts.slice(Math.max(0, end - 100), end);
          let gone = false;
          await enqueue(async () => {
            if (!scan || scan.lo !== part.at(-1)!.height + 1) return void (gone = true); // restarted meanwhile
            scan.events.push(...(await eventsIn([...part, { height: scan.lo, slot: scan.loSlot }])));
            scan.lo = part[0].height;
            scan.loSlot = part[0].slot;
            recount();
          });
          if (gone) break;
        }
      } catch (e) {
        // what was read so far is kept, so this only pauses the scan
        await pause(e instanceof RateLimitError ? Math.max(5000, e.seconds * 1000) : 5000);
      }
    }
  } finally {
    filling = false;
    recount();
  }
}

/** The indexer's snapshot has the whole window's missed turns: nothing to scan. */
let adopted = false;
function adoptMissed(s: GwSnapshot) {
  if (!s.missed.complete) return; // its history is too short: scan as without it
  adopted = true;
  const tip = s.blocks[0];
  const state: ScanState = {
    lo: s.from,
    loSlot: Math.min(slotAt(s.missed.since), slotAt(nowMs()) - windowSlots()),
    hi: tip.height,
    hiSlot: slotOf(tip.timestamp.epoch),
    events: s.missed.turns.map(([height, slot, , pk]) => ({ height, slot, pk })),
  };
  void enqueue(async () => {
    scan = state;
    recount();
    await catchUp(); // blocks shown before the snapshot came
  });
}

export async function startMissedScan() {
  missed.windowHours = MISSED_WINDOW_HOURS;
  const tip = live.tip;
  if (!tip || scanning) return;
  scanning = true;
  if (!adopted) scan = load<ScanState>(scanKey());
  await queue; // a snapshot being taken over
  // stale or broken cache: start over
  if (!adopted && (!scan || scan.hi > tip.height || tip.height - scan.hi > windowSlots())) scan = null;
  await enqueue(async () => {
    if (!scan && !(await freshScan())) return;
    recount();
    await catchUp();
  });
  if (!scan) {
    scanning = false; // the API failed: try again shortly
    setTimeout(() => startMissedScan(), 10_000);
    return;
  }

  // live blocks extend the top; a gap (or a resync that skipped announcing blocks) is filled first
  onNewBlocks((blocks) => {
    const pts = blocks.map(toPoint);
    void enqueue(async () => {
      if (!(await extend(pts))) {
        missed.current = false;
        await catchUp();
      }
    });
  });
  // safety net: resyncs replace the recent window silently, so check for a gap regularly too
  setInterval(() => {
    recount(); // also lets old events fall out of the window
    if (scan && live.tip && live.tip.height - scan.hi > 2 && !document.hidden) void enqueue(catchUp);
  }, 30_000);

  fillBack();

  // dev only (stripped from builds): leave the scan N blocks behind, like a resync that announced
  // nothing, to test that it recovers on its own
  if (import.meta.env.DEV) {
    (window as any).__orderStats = orderStats;
    (window as any).__rewindMissedScan = (n: number) =>
      enqueue(async () => {
        if (!scan) return;
        scan.hi -= n;
        scan.hiSlot -= n;
        scan.events = scan.events.filter((e) => e.height <= scan!.hi);
      });
  }
}

/**
 * Slot of the delegate's newest block: its block in the live round counts as soon as it is on
 * screen, so the health dot turns green with the block, whatever path delivered it.
 */
function lastForgedSlot(d: Delegate): number {
  let s = d.blocks.last ? slotOf(d.blocks.last.timestamp.epoch) : 0;
  for (const [slot, f] of Object.entries(live.round?.forged ?? {})) if (f.publicKey === d.publicKey && Number(slot) > s) s = Number(slot);
  return s;
}

/** Missed turns since the delegate's last forged block (its current streak), oldest first. */
function missStreak(d: Delegate): number[] {
  const lastMissed = missed.lastMissed[d.publicKey];
  if (!scan) return [];
  const lastForged = lastForgedSlot(d);
  const out = lastMissed && lastMissed > lastForged
    ? scan.events.filter((e) => e.pk === d.publicKey && e.slot > lastForged).map((e) => e.slot)
    : [];
  out.push(...liveMisses(d.publicKey, lastForged, scan.hiSlot));
  return out.sort((a, b) => a - b);
}

/**
 * The delegate's missed slots in the live round that the scan does not have yet (it may still be
 * fetching a new round's forging order): the round shows a slot as missed as soon as a later block
 * is on screen, and the dot follows at once.
 */
function liveMisses(pk: string, lastForged: number, scanHiSlot: number): number[] {
  const r = live.round;
  if (!r || r.count === 0) return [];
  const n = chain.activeDelegates;
  const tip = Math.max(...Object.keys(r.forged).map(Number));
  const out: number[] = [];
  for (let s = Math.max(r.firstSlot, scanHiSlot + 1, lastForged + 1); s < tip; s++) {
    if (!r.forged[s] && r.order[s % n] === pk) out.push(s);
  }
  return out;
}

/** Missed turns in a row, since the last forged block. */
export function missedSinceLastBlock(d: Delegate): number {
  return missStreak(d).length;
}

/** Forging health; the rule (and why) is in roundview.ts. */
export type Health = "forging" | "missed" | "not-forging" | "unknown";
/** Last health worked out while the scan was current, shown while it catches up (tab back in view). */
const lastHealth = new Map<string, Health>();
export function forgingHealth(d: Delegate): Health {
  // until the scan covers the latest blocks, "no misses seen" would just mean "not looked yet":
  // show the last known status meanwhile, and "unknown" only if there is none
  if (!missed.current) return lastHealth.get(d.publicKey) ?? "unknown";
  const h = healthFromStreak(missStreak(d), chain.activeDelegates);
  lastHealth.set(d.publicKey, h);
  return h;
}

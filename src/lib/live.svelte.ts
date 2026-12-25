/**
 * Live chain state: the tip, recent blocks and transactions, and the current round.
 *
 * Built for the fewest requests:
 * - new blocks are PUSHED: the indexer's event stream (GET /indexer/api/events, server-sent
 *   events) sends `block.applied` with height, hash, time and transaction count 1-3.5 s after the
 *   block's slot starts. No polling at all.
 * - a block's producer, slot and round need no request: the producer of slot s is
 *   order[s mod 53] of its round, and the order is drawn locally (chain.ts). Its reward comes from
 *   the producer's seated rank. Only a block WITH transactions is read whole (/block: one request)
 *   for its fees and transactions.
 * - the round view runs on the clock: a round is a fixed window of 53 slots, so slots turn
 *   forging/late/missed and the next round begins on time, without any request. The next round's
 *   order is drawn ahead from the current seats; when its first block arrives the relay's
 *   /round/validators confirms it (one request per round, ~7 minutes).
 *
 * On start: the stream, /search/blocks (the latest 100 blocks), /round/validators and the supply (/asset/list):
 * three requests, plus /network/configuration once a day (reward tiers). After a gap the stream
 * resumes from its last event id by itself; a stream reset or a hole in the heights reads the
 * missing blocks with one /search/blocks request (a few: /block for each).
 *
 * Every visible tab holds its own stream (the indexer allows 8 per client); a hidden tab closes it
 * after a minute and catches up when it is shown again.
 */
import { ApiError, indexer, indexerOnce, RateLimitError, relay } from "./api";
import { INDEXER_API, STORE } from "./site";
import {
  cachedRound,
  chain,
  currentRound,
  loadConfiguration,
  orderFromSeats,
  rememberRound,
  rewardOfRank,
  roundFirstSlot,
  roundOfSlot,
  slotOf,
  type RoundOrder,
  type Seat,
} from "./chain";
import { mapBlock, mapSummary, mapTx, ROOT_ASSET } from "./ice";
import { addBlock, emptyRound, type RoundInfo } from "./roundview";
import { load, save } from "./storage";
import type { Block, Transaction } from "./types";

export type LiveStatus = "connecting" | "live" | "delayed" | "offline" | "rate-limited";
export type { RoundInfo };

const KEEP_BLOCKS = 100;
const KEEP_TXS = 100;

/** The newest block. */
export interface Head {
  height: number;
  /** timestamp, ms (the start of its slot) */
  ms: number;
  /** producer address */
  proposer: string;
  hash: string;
}

export const live = $state({
  /** newest block (full data) */
  tip: null as Block | null,
  head: null as Head | null,
  blocks: [] as Block[],
  txs: [] as Transaction[],
  /** the round of the current slot (by the clock, not by the tip) */
  round: null as RoundInfo | null,
  /** the seats as first read, in before the blocks and the validator list; set once the chain's settings are too */
  roster: null as { round: number; firstHeight: number; seats: Seat[] } | null,
  status: "connecting" as LiveStatus,
  error: "",
  leader: true,
  /** corrected wall clock in ms, ticks every 250 ms */
  now: Date.now(),
  clockOffset: 0,
  lastSuccess: 0,
  /** ROOT supply in base units, as of supplyHeight; kept current from each block's reward and burned fees */
  supply: null as bigint | null,
  supplyHeight: 0,
  /** reading blocks missed while the tab was away: an old tip then means "behind", not "stalled" */
  catchingUp: false,
});

/** Resolves once the first block window is in (the directory waits for it: blocks go first). */
let firstLoadDone: () => void = () => {};
export const firstLoad = new Promise<void>((r) => (firstLoadDone = r));

type Listener = (blocks: Block[], txs: Transaction[]) => void;
const listeners = new Set<Listener>();
/** Called with every batch of new blocks (oldest first) and their transactions. */
export function onNewBlocks(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Called when blocks went by unread (away for long, the window was read afresh): what follows them reads again. */
const gapListeners = new Set<() => void>();
export function onGap(fn: () => void): () => void {
  gapListeners.add(fn);
  return () => gapListeners.delete(fn);
}
/** Called when the relay confirmed the seats and order of the running round. */
const roundListeners = new Set<() => void>();
export function onRoundConfirmed(fn: () => void): () => void {
  roundListeners.add(fn);
  return () => roundListeners.delete(fn);
}
function tell(fns: Set<() => void>) {
  for (const fn of fns) {
    try {
      fn();
    } catch (e) {
      console.error(e);
    }
  }
}

export const nowMs = () => Date.now() + live.clockOffset;

// ---------- clock correction ----------
// The stream shows a block 1-3.5 s after its slot starts (testnet, Dec 2026). A median far outside
// that means the local clock is off: correct it so countdowns and "forging now" stay right.
const delays: number[] = [];
const EXPECTED_DELAY_MS = 2200;
function noteArrival(ms: number, at: number) {
  const d = at - ms;
  if (d < -120_000 || d > 120_000) return;
  delays.push(d);
  if (delays.length > 15) delays.shift();
  if (delays.length < 3) return;
  const sorted = [...delays].sort((a, b) => a - b);
  const skew = sorted[sorted.length >> 1] - EXPECTED_DELAY_MS;
  live.clockOffset = Math.abs(skew) > 3000 ? -skew : 0;
}

// ---------- round orders ----------

/**
 * The order of `round`: the relay's (confirmed), else drawn from the latest seats known. A round
 * whose seats changed shows the drawn order until its first block confirms it.
 */
function orderFor(round: number): RoundOrder | undefined {
  const hit = cachedRound(round);
  if (hit) return hit;
  for (let r = round - 1; r >= round - 3; r--) {
    const prev = cachedRound(r);
    if (prev) {
      const drawn = orderFromSeats(round, prev.seats, false);
      rememberRound(drawn);
      return drawn;
    }
  }
  return undefined;
}

function producerOf(slot: number): { address: string; rank: number } | undefined {
  const o = orderFor(roundOfSlot(slot));
  if (!o) return undefined;
  const address = o.order[slot - roundFirstSlot(o.round)];
  const seat = o.seats.find((s) => s.address === address);
  return address ? { address, rank: seat?.rank ?? 0 } : undefined;
}

/** Make `live.round` the round of `slot` (built from the blocks we have). */
function showRound(slot: number) {
  const number = roundOfSlot(slot);
  const o = orderFor(number);
  if (!o) return;
  const cur = live.round;
  if (cur && cur.number === number && cur.confirmed === o.confirmed && cur.order[0] === o.order[0]) return;
  const r = emptyRound(number, roundFirstSlot(number), o.order, o.confirmed);
  for (const b of live.blocks) if (b.round === number) addBlock(r, { height: b.height, id: b.id, slot: b.slot, producer: b.generator.address });
  live.round = r;
}

/** Confirm a round's order with the relay once it has a block (one request per round). */
let confirming = 0;
async function confirmRound(round: number) {
  if (cachedRound(round)?.confirmed || confirming === round) return;
  confirming = round;
  try {
    for (let i = 0; i < 4; i++) {
      const o = await currentRound("live").catch((e) => {
        if (e instanceof RateLimitError) throw e;
        return null;
      });
      if (o && o.round >= round) break;
      await new Promise((r) => setTimeout(r, 1500)); // the relay is a moment behind the indexer
    }
  } catch {
    /* rate limited: the drawn order stays */
  } finally {
    confirming = 0;
  }
  const o = cachedRound(round);
  if (!o?.confirmed) return;
  // blocks attributed by the drawn order: re-attribute (a seat change moved the order)
  let changed = false;
  for (const b of live.blocks) {
    if (b.round !== round) continue;
    const p = o.order[b.slot - roundFirstSlot(round)];
    if (p && p !== b.generator.address) {
      b.generator = { address: p, publicKey: p };
      changed = true;
    }
  }
  if (changed) live.blocks = [...live.blocks];
  if (roundOfSlot(slotOf(nowMs())) === round) {
    live.round = null;
    showRound(slotOf(nowMs()));
  }
  tell(roundListeners);
}

// ---------- applying blocks ----------

function applyBlocks(blocks: Block[], txs: Transaction[], notify = true) {
  if (!blocks.length) return;
  blocks.sort((a, b) => a.height - b.height);
  const tipHeight = live.tip?.height ?? 0;
  const newer = blocks.filter((b) => b.height > tipHeight);
  if (!newer.length) return;
  live.tip = newer[newer.length - 1];
  if (live.supply !== null) {
    for (const b of newer) {
      if (b.height > live.supplyHeight) {
        live.supply += BigInt(b.forged.reward) - BigInt(b.forged.burned ?? "0");
        live.supplyHeight = b.height;
      }
    }
  }
  live.blocks = [...newer.slice().reverse(), ...live.blocks].slice(0, KEEP_BLOCKS);
  const ids = new Set(newer.map((b) => b.id));
  const newTxs = txs.filter((t) => ids.has(t.blockId) && t.typeName !== "BLOCK").sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.position ?? 0) - (a.position ?? 0));
  if (newTxs.length) live.txs = [...newTxs, ...live.txs].slice(0, KEEP_TXS);
  const tip = live.tip;
  live.head = { height: tip.height, ms: tip.timestamp.unix * 1000, proposer: tip.generator.address, hash: tip.id };
  live.lastSuccess = Date.now();
  // the round view
  showRound(slotOf(nowMs()));
  const r = live.round;
  if (r) {
    let added = false;
    for (const b of newer) {
      if (b.round === r.number && !r.forged[b.slot]) {
        addBlock(r, { height: b.height, id: b.id, slot: b.slot, producer: b.generator.address });
        added = true;
      }
    }
    if (added) live.round = { ...r };
  }
  // the newest one only: the relay holds no earlier round
  if (notify && !cachedRound(tip.round)?.confirmed) void confirmRound(tip.round);
  if (!notify) return;
  for (const fn of listeners) {
    try {
      fn(newer, newTxs);
    } catch (e) {
      console.error(e);
    }
  }
}

/** A block from its stream event: producer and reward worked out locally. */
function eventBlock(d: any): Block {
  const ms = Number(d.timestamp);
  const slot = slotOf(ms);
  const p = producerOf(slot);
  const reward = p?.rank ? rewardOfRank(p.rank) : 0n;
  return mapSummary(
    {
      block_identifier: d.block_identifier,
      timestamp: ms,
      producer: p?.address ?? "",
      round: roundOfSlot(slot),
      number_of_transactions: d.number_of_transactions,
      payload_length: 0,
      total_fee: "0",
      reward: reward.toString(),
    },
    d.block_identifier.index,
  );
}

/** Blocks between `from` and `to` (inclusive, at most 100) from the indexer, oldest first. */
/**
 * Blocks from `from` up to `to`, or up to the newest when `to` is left out. A `max_block` past the
 * indexer's own tip is refused (503 "indexer_behind", retried for seconds), so the open-ended
 * read sends `min_block` only (the newest 100 at most, newest first).
 */
async function blocksBetween(from: number, to: number | undefined, priority: "interactive" | "live" | "background"): Promise<Block[]> {
  const body: Record<string, number> = { min_block: from, limit: 100 };
  if (to !== undefined) body.max_block = to;
  const r = await indexer("/search/blocks", body, priority);
  const tip = Number(r.block_identifier?.index ?? to ?? from);
  return ((r.blocks ?? []) as any[]).map((b) => mapSummary(b, tip)).sort((a, b) => a.height - b.height);
}

/** More busy blocks than this are read with one search instead of one request each. */
const FEW_BLOCKS = 3;
const MAX_TX_PAGES = 5;
/**
 * The transactions of several blocks at once. Transactions pay a fee and block
 * credits do not, so the search asks for fee operations: without it most of the answer is block rewards.
 */
async function transactionsOf(blocks: Block[], priority: "interactive" | "live" | "background") {
  const byHeight = new Map(blocks.map((b) => [b.height, { block: b, txs: [] as Transaction[] }]));
  let complete = false;
  for (let page = 0, offset = 0; page < MAX_TX_PAGES; page++) {
    const r = await indexer("/search/transactions", { type: "FEE", min_block: blocks[0].height, max_block: blocks[blocks.length - 1].height, offset, limit: 100 }, priority);
    for (const e of (r.transactions ?? []) as any[]) {
      const at = byHeight.get(Number(e.block_identifier?.index));
      if (at) at.txs.push(mapTx(e.transaction, at.block.id, at.block.height, at.block.timestamp));
    }
    complete = r.next_offset === undefined || r.next_offset === null;
    if (complete) break;
    offset = Number(r.next_offset);
  }
  const read = new Map<number, { block: Block; txs: Transaction[] }>();
  for (const [h, { block, txs }] of byHeight) {
    if (txs.length !== block.transactions) continue; // one without a fee (a resignation), or past the last page
    const amount = txs.reduce((s, t) => s + BigInt(t.amount), 0n).toString();
    const burned = ((BigInt(block.forged.fee) * 9n) / 10n).toString();
    read.set(h, { block: { ...block, forged: { ...block.forged, amount, burned } }, txs });
  }
  return { read, complete };
}

/** Full block (fees, burned fees, transactions) for the blocks that have transactions. */
async function withTransactions(blocks: Block[], priority: "interactive" | "live" | "background"): Promise<{ blocks: Block[]; txs: Transaction[] }> {
  const busy = blocks.filter((b) => b.transactions);
  const found = busy.length > FEW_BLOCKS ? await transactionsOf(busy, priority).catch(() => (busy.length > 20 ? { read: new Map(), complete: false } : null)) : null;
  // read in parallel (the api queue keeps 3 in flight), kept in block order
  const read = await Promise.all(
    blocks.map(async (b) => {
      if (!b.transactions) return { block: b, txs: [] as Transaction[] };
      const hit = found?.read.get(b.height);
      if (hit) return hit;
      if (found && !found.complete) return { block: b, txs: [] as Transaction[] }; // too many to read: what follows them starts over
      try {
        const r = await indexer("/block", { block_identifier: { index: b.height } }, priority);
        return mapBlock(r.block);
      } catch {
        return { block: b, txs: [] as Transaction[] };
      }
    }),
  );
  return { blocks: read.map((r) => r.block), txs: read.flatMap((r) => r.txs) };
}

// Events are applied in order, one at a time (a block with transactions waits for its /block read).
// A task that takes too long is let go after TASK_LIMIT_MS, so one slow read can never hold every
// later block back (its result still lands if it comes: applying a block twice is a no-op).
// The first load goes first: events of a stream opened alongside it wait here.
let queue: Promise<unknown> = firstLoad;
const TASK_LIMIT_MS = 30_000;
const enqueue = (fn: () => Promise<void>) =>
  (queue = queue
    .then(() => Promise.race([fn(), new Promise((_, no) => setTimeout(() => no(new Error("block task timed out")), TASK_LIMIT_MS))]))
    .catch((e) => console.warn(e)));

/** reverts waiting in the queue: until they are done the tip may be a block that is gone */
let reverting = 0;
/**
 * The block right after the tip, when nothing has to be read for it: shown at once, past the queue
 * (a slow read there must not hold it back; what waits there skips blocks already shown).
 */
function applyNow(d: any): boolean {
  if (!live.tip || reverting || Number(d.block_identifier?.index) !== live.tip.height + 1) return false;
  if (chain.nextMilestone && live.tip.height + 1 >= chain.nextMilestone) return false;
  const b = eventBlock(d);
  if (b.transactions || !b.generator.address) return false;
  live.status = "live";
  live.error = "";
  applyBlocks([b], []);
  return true;
}

async function onApplied(d: any) {
  const h = Number(d.block_identifier?.index);
  const tip = live.tip?.height ?? 0;
  if (!tip || h <= tip) return;
  if (h > tip + 1) {
    // a hole (missed events): read it, then this block
    await catchUp(h - 1);
  }
  if (chain.nextMilestone && h >= chain.nextMilestone && h >= configCheckedAt + 50) {
    // new milestone (rewards start or change): read the configuration again
    configCheckedAt = h;
    save(configKey, null);
    await config().catch(() => {});
  }
  let b = eventBlock(d);
  let txs: Transaction[] = [];
  if (b.transactions) ({ blocks: [b], txs } = await withTransactions([b], "live"));
  if (!b.generator.address) {
    // no order known for its round yet (a fresh start across a round change): ask the relay
    await currentRound("live").catch(() => null);
    b = { ...b, generator: { address: producerOf(b.slot)?.address ?? "", publicKey: producerOf(b.slot)?.address ?? "" } };
  }
  live.status = "live";
  live.error = "";
  applyBlocks([b], txs);
}

function onReverted(d: any) {
  const h = Number(d.block_identifier?.index);
  // only a block we hold: a replayed revert (see onApplied) names one that was replaced long ago
  if (!live.blocks.some((b) => b.height === h && b.id === d.block_identifier?.hash)) return;
  // a reorganisation (rare): drop the block and everything above it; the replacing blocks follow
  live.blocks = live.blocks.filter((b) => b.height < h);
  live.txs = live.txs.filter((t) => (t.height ?? 0) < h);
  live.tip = live.blocks[0] ?? null;
  if (live.tip) live.head = { height: live.tip.height, ms: live.tip.timestamp.unix * 1000, proposer: live.tip.generator.address, hash: live.tip.id };
  live.supply = null; // re-read with the next resync
  live.round = null;
  showRound(slotOf(nowMs()));
}

/**
 * Read the blocks after the tip up to `to` (or the latest): a few one by one (light reads), more in
 * pages of 100 (a heavy search, which can wait seconds for the first load's other heavy reads).
 */
async function catchUp(to?: number, priority: "interactive" | "background" = "background") {
  if (!live.tip) return;
  const few = to !== undefined ? to - live.tip.height : slotOf(nowMs()) - live.tip.slot;
  if (few <= FEW_BLOCKS) {
    for (let i = 0; i < few && live.tip && (to === undefined || live.tip.height < to); i++) {
      const next: number = live.tip.height + 1;
      let r: any;
      try {
        r = await indexerOnce("/block", { block_identifier: { index: next } }, "interactive");
      } catch (e: any) {
        if (to === undefined && (e?.code === "indexer_behind" || e?.status === 404)) return; // that was the newest
        break; // the search below retries
      }
      if (!r?.block) break;
      const full = mapBlock(r.block);
      if (live.tip?.height === next - 1) applyBlocks([full.block], full.txs);
    }
    if (to === undefined ? slotOf(nowMs() - 3000) <= (live.tip?.slot ?? 0) : (live.tip?.height ?? 0) >= to) return;
  }
  for (let i = 0; i < 20 && live.tip; i++) {
    const from = live.tip.height + 1;
    if (to !== undefined && from > to) return;
    const blocks = await blocksBetween(from, to !== undefined ? Math.min(to, from + 99) : undefined, priority);
    if (!blocks.length) return;
    const full = await withTransactions(blocks, priority);
    applyBlocks(full.blocks, full.txs);
    if (blocks.length < 100) return;
  }
}

// ---------- initial load ----------

const configKey = `${STORE}:config`;
let configCheckedAt = 0;
async function config() {
  const c = load<{ at: number; tiers: string[]; next: number; bt: number; n: number; epoch: number; ecr?: number; spc?: number }>(configKey);
  if (c?.ecr && Date.now() - c.at < 24 * 3600_000 && (!c.next || (live.tip?.height ?? 0) < c.next)) {
    Object.assign(chain, { rewardTiers: c.tiers, nextMilestone: c.next, blocktime: c.bt, activeDelegates: c.n, epochMs: c.epoch, electionCheckRounds: c.ecr, seatsPerChange: c.spc ?? 1 });
    return;
  }
  await loadConfiguration("background");
  save(configKey, { at: Date.now(), tiers: chain.rewardTiers, next: chain.nextMilestone, bt: chain.blocktime, n: chain.activeDelegates, epoch: chain.epochMs, ecr: chain.electionCheckRounds, spc: chain.seatsPerChange });
}

async function supply() {
  const r = await relay("/asset/list", { limit: 1 }, "background");
  const a = ((r.assets ?? []) as any[]).find((x) => x.currency?.metadata?.asset_id === ROOT_ASSET);
  if (!a) return;
  live.supply = BigInt(a.supply);
  live.supplyHeight = Number(r.block_identifier?.index ?? 0);
}

async function resync(first = false) {
  const seats = Promise.all([currentRound("interactive"), config().catch(() => {})]).then(([o]) => {
    live.roster = { round: o.round, firstHeight: o.firstHeight, seats: o.seats };
  });
  const [r] = await Promise.all([indexer("/search/blocks", { limit: 100 }, "interactive"), seats]);
  const tip = Number(r.block_identifier?.index ?? 0);
  const blocks = ((r.blocks ?? []) as any[]).map((b) => mapSummary(b, tip));
  live.tip = null;
  live.blocks = [];
  live.round = null;
  applyBlocks(blocks, [], false);
  if (!first) tell(gapListeners);
  // the supply as of a block in the window, then each newer block's reward and burned fees
  supply()
    .then(() => {
      const above = live.blocks.filter((b) => b.height > live.supplyHeight);
      for (const b of above) live.supply! += BigInt(b.forged.reward); // their fees are read whole below
      live.supplyHeight = Math.max(live.supplyHeight, live.tip?.height ?? 0);
    })
    .catch(() => {});
}

/**
 * Back on the tab (or the stream came back): read what was missed at once, at the front of the
 * queue, without waiting for the stream to reconnect; until then the page says it is catching up.
 */
function resume() {
  if (!live.tip || live.catchingUp) return;
  if (slotOf(nowMs() - 3000) <= live.tip.slot) return; // nothing newer can exist yet
  live.catchingUp = true;
  const behind = (nowMs() - live.tip.timestamp.unix * 1000) / (chain.blocktime * 1000);
  // a round started meanwhile: its seats are read alongside the blocks (a long gap reads both anyway)
  const round = roundOfSlot(slotOf(nowMs() - 3000));
  if (behind <= KEEP_BLOCKS && !cachedRound(round)?.confirmed) void confirmRound(round);
  void enqueue(async () => {
    try {
      if (behind > KEEP_BLOCKS) await resync();
      else await catchUp(undefined, "interactive");
    } finally {
      live.catchingUp = false;
    }
  });
}

/**
 * Stream watchdog and fallback: reads the block after the tip (one light read) when it is late.
 * - Stream proven (this connection sent PROVEN events): late when the slot after its own has ended
 *   and its grace has passed (the moment it turns "missed"). It can still fall silent while the
 *   browser holds it open, without an error.
 * - Stream new: late 3 s after its slot started (events come 1.3-3.3 s after it), so a stream that
 *   is silent from the start costs no time, and one that works costs no reads.
 * - Stream down (refused, e.g. 503 "unavailable", or reconnecting): read from 1.5 s after the slot
 *   started, every 1.5 s until the block is in, so the round view stays live until it is back.
 * A block read this way that the stream does not send within SILENT_MS either: it is reopened.
 * A real miss or stall is read less often the longer it lasts.
 */
const PROVEN = 2;
const SILENT_MS = 2000;
/** block events this connection sent, and the newest height among them */
let sent = 0;
let sentHeight = 0;
/** when this connection was asked for */
let streamAt = 0;
let probing = false;
let lastProbe = 0;
let emptyProbes = 0;
/** the stream delivered its "open" and has had no error since */
let streamOpen = false;
/** its last word was an error (the browser may be reconnecting) */
let streamFailed = false;
let streamFailures = 0;
const streamUp = () => !!es && es.readyState === EventSource.OPEN && streamOpen;

/**
 * Ask the indexer for the block after the tip: one light read (/block by height, not a heavy
 * search), answered at once with "indexer_behind" while it does not exist yet; never retried.
 */
async function probe() {
  if (!live.tip) return;
  probing = true;
  lastProbe = Date.now();
  const tip = live.tip.height;
  try {
    let r: any;
    try {
      r = await indexerOnce("/block", { block_identifier: { index: tip + 1 } }, "interactive");
    } catch (e: any) {
      if (e?.code === "indexer_behind" || e?.status === 404 || e?.status === 503) emptyProbes++;
      return;
    }
    if (!r?.block) return;
    emptyProbes = 0;
    lastProbe = 0; // one block per read: ask for the next one straight away
    const full = mapBlock(r.block);
    const stream = es;
    setTimeout(() => {
      // (before its first event a silent connection looks like one still connecting)
      if (!stream || es !== stream || streamFailed || sentHeight >= full.block.height) return;
      if (streamAt > full.block.timestamp.unix * 1000 - live.clockOffset) return; // opened after the block's slot began
      console.warn(`The block stream did not send block ${full.block.height}; reconnecting`);
      closeStream();
      openStream();
    }, SILENT_MS);
    // shown at once: reads waiting in the queue must not hold it back
    if (!reverting && live.tip?.height === tip) {
      applyBlocks([full.block], full.txs);
      live.status = "live";
      live.error = "";
    }
    // far behind (a catch-up failed): the rest in one read, not block by block
    if (slotOf(nowMs()) - full.block.slot > 3) resume();
  } finally {
    probing = false;
  }
}
function watchdog() {
  if (!live.tip || probing || live.catchingUp || document.hidden) return;
  const connected = !!es && es.readyState !== EventSource.CLOSED && !streamFailed;
  // (a block it sent that is not shown yet is being read: no need to ask for it soon)
  const up = streamUp() && (sent >= PROVEN || sentHeight > live.tip.height);
  const due = up ? slotOf(live.now - 3000) >= live.tip.slot + 2 : slotOf(live.now - (connected ? 3000 : 1500)) > live.tip.slot;
  if (!due) {
    emptyProbes = 0;
    return;
  }
  const gap = up ? (emptyProbes >= 3 ? 30_000 : 8_000) : emptyProbes < 10 ? (connected && emptyProbes < 3 ? 1_000 : 1_500) : emptyProbes < 20 ? 8_000 : 30_000;
  if (Date.now() - lastProbe >= gap) void probe();
}

// ---------- the event stream ----------
let es: EventSource | null = null;
/** dev only: streams told to ignore their events, to test the watchdog (window.__muteStream()) */
const devMuted = new WeakSet<EventSource>();
if (import.meta.env.DEV) (window as any).__muteStream = () => es && devMuted.add(es);
/** dev only: hold the stream down for `ms` (as if the indexer refused it), to test the fallback */
let devDownUntil = 0;
if (import.meta.env.DEV)
  (window as any).__streamDown = (ms: number) => {
    devDownUntil = Date.now() + ms;
    closeStream();
  };
let lastEventAt = 0;
let openedAt = 0;
let hiddenSince = 0;

function openStream() {
  if (es) return;
  if (Date.now() < devDownUntil) return void setTimeout(openStream, devDownUntil - Date.now());
  sent = sentHeight = 0;
  streamAt = Date.now();
  streamFailed = false;
  es = new EventSource(`${INDEXER_API}/events`);
  es.addEventListener("open", () => {
    streamOpen = true;
    streamFailed = false;
    openedAt = Date.now();
    streamFailures = 0;
    if (!live.tip) return; // opened before the first load is done
    live.status = "live";
    live.error = "";
    live.lastSuccess = Date.now();
    // events missed while the stream was down: the browser resumes from the last id it saw, but
    // a first connection starts at the newest event, so close any hole behind the tip (only when
    // a newer block can exist: a slot after the tip's has ended)
    resume();
  });
  const stream = es;
  es.addEventListener("block.applied", (ev) => {
    if (devMuted.has(stream)) return; // dev: a stream made silent on purpose (watchdog test)
    const at = Date.now();
    const d = JSON.parse((ev as MessageEvent).data);
    // a reconnect replays missed events in a burst: only one that came by itself times an arrival
    if (at - lastEventAt > 3000 && at - openedAt > 3000 && Number(d.block_identifier?.index) > (live.tip?.height ?? 0)) noteArrival(Number(d.timestamp), at);
    lastEventAt = at;
    sent++;
    sentHeight = Math.max(sentHeight, Number(d.block_identifier?.index));
    if (!applyNow(d)) void enqueue(() => onApplied(d));
  });
  es.addEventListener("block.reverted", (ev) => {
    lastEventAt = Date.now();
    const d = JSON.parse((ev as MessageEvent).data);
    reverting++;
    void enqueue(async () => {
      try {
        onReverted(d);
        if (!live.tip) await resync(); // everything on screen was replaced
      } finally {
        reverting--;
      }
    });
  });
  es.addEventListener("reset", () => {
    // the id we resumed from is gone (or the index was rebuilt): read what was missed
    void enqueue(() => catchUp());
  });
  es.addEventListener("error", () => {
    streamOpen = false;
    streamFailed = true;
    sent = 0;
    // blocks still arrive (read every slot): only say "delayed" when they do not
    if (!live.head || nowMs() - live.head.ms > 12_000) {
      live.status = "delayed";
      live.error = "The block stream is unavailable; reading blocks every slot until it is back";
    }
  });
}

function closeStream() {
  es?.close();
  es = null;
  streamOpen = false;
}

let running = false;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startLive() {
  if (running) return;
  running = true;
  let lastSlot = -1;
  setInterval(() => {
    live.now = nowMs();
    // a new round starts on time, whether a block came or not
    const s = slotOf(live.now);
    if (s !== lastSlot) {
      lastSlot = s;
      if (live.round && roundOfSlot(s) !== live.round.number) showRound(s);
    }
    watchdog();
    if (es && es.readyState === EventSource.CLOSED) {
      // refused (not a dropped connection, which the browser retries by itself): try again later,
      // less often while it keeps failing; blocks are read every slot meanwhile (watchdog)
      streamOpen = false;
      closeStream();
      streamFailures++;
      setTimeout(() => {
        if (!es) openStream();
      }, Math.min(60_000, 5_000 * streamFailures));
    }
  }, 250);

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      hiddenSince = Date.now();
      setTimeout(() => {
        if (document.hidden && hiddenSince && Date.now() - hiddenSince >= 60_000) closeStream();
      }, 60_000);
    } else {
      hiddenSince = 0;
      // read the hole now (a throttled tab may be behind even with its stream open), then reconnect
      resume();
      if (!es) openStream();
    }
  });

  // opened alongside the first reads: the server answers only with its next event
  openStream();
  for (let attempt = 0; ; attempt++) {
    try {
      await resync(true);
      live.status = "live";
      firstLoadDone();
      break;
    } catch (e: any) {
      live.status = e instanceof RateLimitError ? "rate-limited" : "offline";
      live.error = e instanceof ApiError ? e.message : (e?.message ?? String(e));
      await sleep(Math.min(15_000, 2000 * (attempt + 1)));
    }
  }
}

// ---------- slots (Forging View) ----------

/** The current slot with its fraction. */
export const currentSlot = (now: number) => slotOf(now, true);

/** When slot `slot` starts (ms, corrected clock). */
export const slotStartMs = (slot: number, _now?: number) => chain.epochMs + slot * chain.blocktime * 1000;

export { chain };

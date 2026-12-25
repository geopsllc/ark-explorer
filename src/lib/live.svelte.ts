/**
 * Near-live chain state: the tip, recent blocks/transactions and the current round.
 *
 * Main source: the ARK Gateway's snapshot and stream (gateway.ts). While it is `usable()` nothing
 * below polls. Without it (unreachable, refused, or its newest block is over 24 s old) the public
 * API is polled as follows, until the gateway is back.
 *
 * Two sources (measured on the rc.10 testnet, 2026-12-20, 13 blocks):
 * - the node's JSON-RPC (eth_getBlockByNumber "latest") has a block 0.5-1 s after its timestamp.
 *   It is load-balanced over nodes that can be a block apart, so "latest" sometimes goes back
 *   one: older answers are ignored. The tip watcher polls shortly after the next block is due
 *   (HEAD_OFFSETS), then every 1.5 s (later consensus rounds; ~18 s after a missed proposal, ~32 s
 *   after two, see chain.ts), slower once the chain looks stalled: ~20-30 requests/min, under the
 *   RPC limit. Those blocks only say number, hash, proposer and time; they are shown as provisional
 *   blocks of the round (`live.head`, the Forging View) until REST has them;
 * - REST (/blocks?number.from=<tip+1>) gives the full blocks (consensus round, fees,
 *   transactions) 0.7-1.1 s after their timestamp, 0-0.4 s after RPC (up to rc.9 it ran a whole
 *   block behind). It is polled as soon as the tip watcher shows a block REST has not given yet.
 *   Without RPC the poller falls back to its own schedule.
 *
 * Only one visible tab per browser polls (leader election over localStorage); it shares what it
 * gets with the other tabs over BroadcastChannel, so extra tabs cost no requests. Hidden tabs
 * stop polling and catch up when they become visible again.
 */
import { ApiError, get, RateLimitError, rpc } from "./api";
import { gatewayHeight, lead, startGateway, streaming, takeEvent, usable, type GwBlock, type GwEvent, type GwRound, type GwSnapshot } from "./gateway";
import { STORE } from "./site";
import { adoptRound, chain, checkRounds, hasRoundOrder, initChain, onRoundsChanged, roundArrivalMs, roundGraceMs, roundOf, roundOrder, roundSize, roundStart } from "./chain";
import { checksum, CONSENSUS, mapBlock, mapTx } from "./ms";
import { addBlock, buildRound, cloneRound, inferRound, type RoundBlock, type RoundInfo } from "./roundview";
import { load, remove, save } from "./storage";
import { inBlock } from "./txinfo";
import type { Block, Transaction } from "./types";

export type LiveStatus = "connecting" | "live" | "delayed" | "offline" | "rate-limited";
export type { RoundInfo };

const KEEP_BLOCKS = 100;
const KEEP_TXS = 100;
/** RPC polls after the next block is due (head + 8 s); RPC has a block 1-1.4 s after its timestamp */
// rc.10 (2026-12-15, 25 blocks): RPC had a round-0 block 0.5 s after it was due in 24 of 25 (0.7 s
// in the other), answering ~0.75-1.1 s after the block's timestamp (rc.9: 1.2-3 s)
const HEAD_OFFSETS = [500, 800, 1100, 1500, 2000, 2800, 3600, 5000, 7000];
/** REST fallback polls (no RPC) after the next block is due (tip + 8 s) */
const POLL_OFFSETS = [700, 1200, 1700, 2300, 3000, 4000, 5500, 7000];
/** REST polls after the tip watcher saw a new block (REST has it 0-0.4 s after RPC) */
const CATCH_OFFSETS = [0, 450, 1000, 1700, 2700, 4000];

/** The newest block known: from RPC (ahead of REST), or the REST tip. */
export interface Head {
  height: number;
  /** timestamp, ms */
  ms: number;
  /** proposer address (EIP-55) */
  proposer: string;
  hash: string;
}

export const live = $state({
  /** newest block in the REST API (full data) */
  tip: null as Block | null,
  /** newest block known (RPC sees it a moment before REST): drives heights, timing and the round view */
  head: null as Head | null,
  blocks: [] as Block[],
  txs: [] as Transaction[],
  round: null as RoundInfo | null,
  status: "connecting" as LiveStatus,
  error: "",
  leader: false,
  /** the gateway is the source right now (false: the public API is polled) */
  gateway: false,
  /** corrected wall clock in ms, ticks every 500 ms */
  now: Date.now(),
  clockOffset: 0,
  lastSuccess: 0,
  /** total supply in arktoshi, as of supplyHeight; kept current by adding each new block's reward */
  supply: null as bigint | null,
  supplyHeight: 0,
});

type Listener = (blocks: Block[], txs: Transaction[]) => void;
const listeners = new Set<Listener>();
/** Called with every batch of new blocks (oldest first) and their transactions. */
export function onNewBlocks(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** What the gateway sends besides new blocks; delegates.svelte.ts listens. */
export const gatewayListeners = {
  snapshot: (_s: GwSnapshot, _tip: Block) => {},
  /** validators whose votes, voters or rank changed */
  votes: (_rows: any[]) => {},
  /** new or renamed validators, as in the snapshot */
  validators: (_rows: any[]) => {},
  /** every streamed block, also one the public API had already shown */
  blocks: (_list: Block[]) => {},
  /** a block sent before with an estimated round or time */
  fix: (_b: Block) => {},
  /** the public API takes over */
  lost: () => {},
};

export const nowMs = () => Date.now() + live.clockOffset;

// ---------- clock correction ----------
// RPC has a block ~0.75-1.1 s after its timestamp (rc.10 testnet, Dec 2026; 1-1.4 s on rc.9). If the arrival delay is far
// outside that the local clock is wrong; correct it so countdowns and "proposing now" stay right.
// (REST arrivals say nothing about the clock: they depend on when the NEXT block is committed.)
// Only tight samples count: the block must have been missing from a poll made shortly before the
// one that found it. A block that was simply fetched late (slow network, a busy or throttled tab)
// says nothing about the clock, and counting it would push the poll schedule later and later.
const delays: number[] = [];
const TIGHT_MS = 1500;
const EXPECTED_DELAY_MS = 800;
function noteArrival(ms: number) {
  const d = Date.now() - ms;
  if (d < -120_000 || d > 120_000) return;
  delays.push(d);
  if (delays.length > 15) delays.shift();
  if (delays.length < 3) return;
  const sorted = [...delays].sort((a, b) => a - b);
  const skew = sorted[sorted.length >> 1] - EXPECTED_DELAY_MS;
  live.clockOffset = Math.abs(skew) > 2500 ? -skew : 0;
}
/** The last RPC poll that saw no new block: which height it waited for and when it was sent (local clock). */
let lastEmpty = { height: 0, at: 0 };

// ---------- applying blocks ----------

async function fetchBlockTxs(b: Block, priority: "live" | "interactive"): Promise<Transaction[]> {
  if (!b.transactions) return [];
  const out: Transaction[] = [];
  for (let page = 1; out.length < b.transactions && page <= 3; page++) {
    const body = await get(`/blocks/${b.id}/transactions?fullReceipt=true&page=${page}&limit=100`, priority);
    out.push(...(body.data as any[]).map(mapTx));
    if ((body.data as any[]).length < 100) break;
  }
  return inBlock(out, b);
}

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
        live.supply += BigInt(b.forged.reward);
        live.supplyHeight = b.height;
      }
    }
  }
  live.blocks = [...newer.slice().reverse(), ...live.blocks].slice(0, KEEP_BLOCKS);
  const ids = new Set(newer.map((b) => b.id));
  const newTxs = txs.filter((t) => ids.has(t.blockId)).sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
  if (newTxs.length) live.txs = [...newTxs, ...live.txs].slice(0, KEEP_TXS);
  live.lastSuccess = Date.now();
  live.status = "live";
  live.error = "";
  // provisional blocks REST now has are replaced by the real ones
  const tip = live.tip;
  for (const h of [...heads.keys()]) if (h <= tip.height) heads.delete(h);
  if (!live.head || tip.height >= live.head.height) {
    live.head = { height: tip.height, ms: tip.timestamp.unix * 1000, proposer: tip.generator.address, hash: tip.id };
  }
  // round bookkeeping
  for (const b of newer) {
    const r = restRound;
    if (r && roundOf(b.height) === r.number && b.height === r.startHeight + r.count) addBlock(r, toRoundBlock(b));
  }
  syncRound().catch(() => {});
  // the initial/catch-up window is state, not news: pages would otherwise all reload at start
  if (!notify) return;
  for (const fn of listeners) {
    try {
      fn(newer, newTxs);
    } catch (e) {
      console.error(e);
    }
  }
}

const toRoundBlock = (b: Block): RoundBlock => ({ height: b.height, id: b.id, proposer: b.generator.address, round: b.round });

/** Blocks RPC has shown that REST does not have yet (height > live.tip), by height. */
const heads = new Map<number, Head>();

/** A newer block from RPC (or from the leader tab). */
function noteHead(list: Head[]) {
  const tipHeight = live.tip?.height ?? 0;
  let top = live.head;
  for (const h of list) {
    if (h.height > tipHeight) heads.set(h.height, h);
    if (!top || h.height > top.height) top = h;
  }
  if (top && top !== live.head) {
    live.head = top;
    live.lastSuccess = Date.now();
    if (live.status !== "live" && live.status !== "rate-limited") live.status = "live";
    syncRound().catch(() => {});
    kickRest();
  }
}

/**
 * The current round as REST blocks describe it (consensus rounds and re-proposals exact). What is
 * shown, `live.round`, is this plus the provisional RPC blocks after it.
 */
let restRound: RoundInfo | null = null;

function showRound() {
  if (!restRound) return;
  const r = cloneRound(restRound);
  for (let h = r.startHeight + r.count; r.count < r.order.length && roundOf(h) === r.number; h++) {
    const hd = heads.get(h);
    if (!hd) break;
    addBlock(r, { height: h, id: hd.hash, proposer: hd.proposer, round: firstRound(r, hd.proposer) });
  }
  live.round = r;
}

/**
 * Consensus round of a provisional block. inferRound anchors on the round's earlier blocks; for
 * the round's first block a predicted order (see predictRound) anchors it instead, so a missed
 * first turn shows. A predicted rotation can be off by a re-proposal at the previous round's
 * end, so only a few turns of misses are believed; the REST block has the exact round anyway.
 */
function firstRound(r: RoundInfo, proposer: string): number {
  if (r.count > 0 || predicted !== r.number) return inferRound(r, proposer);
  const k = r.order.findIndex((a) => a.toLowerCase() === proposer.toLowerCase());
  return k >= 0 && k <= 6 ? k : 0;
}

/** Validators per round now; reactive, so pages follow a milestone that changes it. */
export const roundValidators = () => live.round?.order.length ?? chain.activeDelegates;

// the round boundaries turned out different (a milestone changed the round size): a round built on
// the old ones is dropped and built again
onRoundsChanged(() => {
  const r = restRound;
  if (r && (r.startHeight !== roundStart(r.number) || r.order.length !== roundSize(r.number))) restRound = live.round = null;
  for (const k of [...rawOrders.keys()]) if (rawOrders.get(k)!.length !== roundSize(k)) rawOrders.delete(k);
  predicted = 0;
  setTimeout(() => syncRound().catch(() => {}), 0);
});

/** Give the gateway a moment to send round `next`; ask the public API if it does not come. */
let awaited = 0;
function awaitRound(next: number) {
  if (awaited === next) return;
  awaited = next;
  setTimeout(() => {
    if (!hasRoundOrder(next)) roundOrder(next, "live").then(() => syncRound()).catch(() => (awaited = 0));
  }, 3000);
}

/** Make `live.round` describe the round of the next block (after the head). */
let roundLoading: Promise<void> | null = null;
async function syncRound(): Promise<void> {
  const tip = live.tip;
  if (!tip) return;
  const next = roundOf(Math.max(tip.height, live.head?.height ?? 0) + 1);
  const start = roundStart(next);
  if (restRound?.number === next && restRound.count === Math.max(0, tip.height - start + 1)) return showRound();
  // the gateway sends the next round's order right after the round's last block
  if (usable() && !hasRoundOrder(next) && gatewayHeight() >= tip.height) return awaitRound(next);
  if (roundLoading) return roundLoading;
  roundLoading = (async () => {
    try {
      const list = await roundOrder(next, "interactive");
      // the boundaries changed while reading it: start over
      if (roundStart(next) !== start || list.length !== roundSize(next)) {
        void checkRounds();
        return;
      }
      // the round's REST blocks up to the tip
      let blocks = live.blocks.filter((b) => b.height >= start);
      const tipNow = live.tip?.height ?? tip.height;
      if (tipNow >= start && blocks.length < tipNow - start + 1) {
        const body = await get(`/blocks?number.from=${start}&number.to=${tipNow}&orderBy=number:asc&limit=100`, "interactive");
        blocks = (body.data as any[]).map(mapBlock);
      }
      const r = buildRound(next, start, list, blocks.map(toRoundBlock));
      // blocks that arrived meanwhile
      for (const b of [...live.blocks].reverse()) if (b.height === r.startHeight + r.count && roundOf(b.height) === next) addBlock(r, toRoundBlock(b));
      if (!restRound || restRound.number <= next) restRound = r;
      recordRawOrder(next);
    } catch {
      // REST is well into this round but does not know it: the round numbers are off
      if ((live.tip?.height ?? 0) >= start + 2) void checkRounds();
      // the next round's order is not out yet (REST has it with the last block, a moment after RPC): work it out from the
      // consensus contract, else keep showing the last round
      if (await predictRound(next).catch(() => false)) return;
    } finally {
      roundLoading = null;
    }
    showRound();
  })();
  return roundLoading;
}

// ---------- the next round's order before REST has it ----------
// Mainsail draws each round's validators in the consensus contract (shuffled with prevrandao, so
// it cannot be computed) when the previous round's last block is committed; the proposer of turn
// s is list[(totalRound + s) % R]. REST publishes the round only once it has that last block,
// a moment after RPC shows it (a whole block later up to rc.9, or when REST falls behind), and
// until then the new round's first turns would have no countdown, Now or Late. JSON-RPC eth_call answers from the latest state only (block tags
// are ignored), so the running round's list is read while it runs, and the next one right after
// its last block shows up.
const GET_ROUND_VALIDATORS = "0xa250eaf1"; // ConsensusV1.getRoundValidators()
const rawOrders = new Map<number, string[]>();
const rawPending = new Set<number>();
/** round whose order is predicted (until REST's replaces it) */
let predicted = 0;

/** getRoundValidators() -> addresses (each element is a tuple that starts with the address) */
async function contractOrder(): Promise<string[]> {
  const hex: string = await rpc("eth_call", [{ to: CONSENSUS, data: GET_ROUND_VALIDATORS }, "latest"], "background");
  const d = hex.replace(/^0x/, "");
  const word = (i: number) => Number.parseInt(d.slice(i * 64, (i + 1) * 64), 16);
  const base = word(0) / 32;
  const n = word(base);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const at = base + 1 + word(base + 1 + i) / 32;
    out.push("0x" + d.slice(at * 64 + 24, (at + 1) * 64).toLowerCase());
  }
  return out;
}

/** Read the running round's contract list (needed to know where its rotation started). */
function recordRawOrder(round: number) {
  const lastHeight = roundStart(round + 1) - 1;
  // RPC nodes run up to a block apart: stay clear of the round's last block
  if (usable() || rawOrders.has(round) || rawPending.has(round) || (live.head?.height ?? 0) > lastHeight - 3) return;
  rawPending.add(round);
  contractOrder()
    .then((list) => {
      if (list.length === roundSize(round)) rawOrders.set(round, list);
      for (const k of rawOrders.keys()) if (k < round - 2) rawOrders.delete(k);
    })
    .catch(() => {})
    .finally(() => rawPending.delete(round));
}

/**
 * Round `next` from the contract, rotated to the turn its first block will be proposed on: the
 * previous round's rotation (where its turn 0 sits in its contract list) plus the turns it used
 * (blocks, misses and re-proposals: totalRound grows by the same). The first block re-anchors the
 * rotation, and REST's order replaces this once it is out. When the round size changes the turns
 * cannot be carried over (totalRound is only known modulo the old size), so REST's order is awaited.
 */
async function predictRound(next: number): Promise<boolean> {
  const prev = live.round;
  const prevRaw = rawOrders.get(next - 1);
  if (!prev || prev.number !== next - 1 || prev.count < prev.order.length || !prevRaw) return false;
  const n = prevRaw.length;
  const t0 = prevRaw.indexOf(prev.order[0].toLowerCase());
  if (t0 < 0) return false;
  let raw = rawOrders.get(next);
  for (let tries = 0; !raw && tries < 5; tries++) {
    const list = await contractOrder();
    // a node a block behind still has the previous round's list
    if (list.length && list.some((a, i) => a !== prevRaw[i])) raw = list;
    else await new Promise((r) => setTimeout(r, 1000));
  }
  if (raw?.length !== n || (restRound && restRound.number >= next)) return false;
  rawOrders.set(next, raw);
  const t = (t0 + prev.nextSlot) % n;
  const order = raw.map((_, i) => checksum(raw![(t + i) % n]));
  restRound = buildRound(next, roundStart(next), order, []);
  predicted = next;
  showRound();
  return true;
}

// ---------- the gateway ----------
let gatewayTried: (ok: boolean) => void = () => {};
/** Resolves once the gateway's first snapshot is in (true) or the public API has to be used (false). */
export const gatewayStart = new Promise<boolean>((r) => (gatewayTried = r));

const mapGwBlock = (d: GwBlock): Block => ({ ...mapBlock(d.block), missed: d.missed });
const mapGwTxs = (d: GwBlock, b: Block) => inBlock(d.transactions.map(mapTx), b);

function setSupply(supply: string | null, height: number) {
  if (!supply || height < live.supplyHeight) return;
  live.supply = BigInt(supply);
  live.supplyHeight = height;
}

function applySnapshot(s: GwSnapshot) {
  adoptRound(s.genesis, s.round, s.genesisHash);
  const blocks = s.blocks.map(mapBlock);
  const top = blocks[0];
  // the public API may have shown newer blocks already: those stay on top
  const newer = live.tip && live.tip.height - top.height < 20 ? live.blocks.filter((b) => b.height > top.height) : [];
  const txs = s.transactions.map((t) => Object.assign(mapTx(t), { height: Number(t.blockNumber) }));
  const newerTxs = live.txs.filter((t) => newer.some((b) => b.id === t.blockId));
  live.tip = null;
  live.head = null;
  live.blocks = [];
  heads.clear();
  restRound = null;
  live.supplyHeight = 0;
  setSupply(s.supply, top.height);
  live.txs = txs;
  applyBlocks([...blocks, ...newer], newerTxs, false);
  gatewayListeners.snapshot(s, top);
}

function applyEvents(list: GwEvent[]) {
  const of = (kind: GwEvent["kind"]) => list.filter((e) => e.kind === kind).map((e) => e.data);
  for (const r of of("round") as GwRound[]) adoptRound(chain.genesis, r);
  const data = of("block") as GwBlock[];
  if (data.length) {
    const blocks = data.map(mapGwBlock);
    const last = blocks[blocks.length - 1];
    const ms = last.timestamp.unix * 1000;
    // blocks that come in live say when they appeared (see noteArrival)
    if (live.leader && blocks.length === 1 && streaming() && usable()) noteArrival(ms);
    applyBlocks(blocks, data.flatMap((d, i) => mapGwTxs(d, blocks[i])));
    setSupply(data[data.length - 1].supply, last.height);
    gatewayListeners.blocks(blocks);
  }
  syncRound().catch(() => {}); // a round's order may have come without a new block
  for (const e of list) if (e.kind === "votes" || e.kind === "validators") gatewayListeners[e.kind](e.data);
  for (const d of of("fix") as GwBlock[]) applyFix(d);
}

/** The exact version of a block shown with an estimated round or time. */
function applyFix(d: GwBlock) {
  const b = mapGwBlock(d);
  if (live.blocks.some((x) => x.height === b.height)) {
    live.blocks = live.blocks.map((x) => (x.height === b.height ? b : x));
    live.txs = live.txs.map((t) => (t.height === b.height ? (mapGwTxs(d, b).find((x) => x.id === t.id) ?? t) : t));
  }
  if (live.tip?.height === b.height) live.tip = b;
  if (live.head?.height === b.height) live.head = { ...live.head, ms: b.timestamp.unix * 1000, proposer: b.generator.address, hash: b.id };
  if (restRound && b.height >= restRound.startHeight) {
    restRound = null;
    syncRound().catch(() => {});
  }
  gatewayListeners.fix(b);
}

// ---------- initial load / resync ----------
async function resync(priority: "interactive" | "live" = "interactive") {
  if (chain.genesis) void checkRounds(); // back after a while: the round size may have changed
  await initChain(priority);
  const body = await get("/blockchain", priority);
  const h: number = Number(body.data.block.number);
  if (body.data.supply) {
    live.supply = BigInt(body.data.supply);
    live.supplyHeight = h;
  }
  const blocks = ((await get(`/blocks?number.from=${Math.max(1, h - KEEP_BLOCKS + 1)}&number.to=${h}&orderBy=number:asc&limit=100`, priority)).data as any[]).map(mapBlock);
  live.tip = null;
  live.blocks = [];
  live.round = null;
  restRound = null;
  applyBlocks(blocks, [], false);
  // transactions of the last few blocks so the live list is not empty
  const withTxs = live.blocks.filter((b) => b.transactions > 0).slice(0, 4);
  const txs = (await Promise.all(withTxs.map((b) => fetchBlockTxs(b, priority).catch(() => [])))).flat();
  if (txs.length) live.txs = txs.sort((a, b) => (b.height ?? 0) - (a.height ?? 0)).slice(0, KEEP_TXS);
}

// ---------- leader election (one polling tab per browser) ----------
const tabId = Math.random().toString(36).slice(2);
const leaderKey = () => `${STORE}:leader`;
let channel: BroadcastChannel | null = null;

function electLeader() {
  elect();
  lead(live.leader);
}

function elect() {
  if (!channel) {
    live.leader = !document.hidden;
    return;
  }
  const now = Date.now();
  const cur = load<{ id: string; ts: number }>(leaderKey());
  if (document.hidden) {
    if (cur?.id === tabId) remove(leaderKey());
    live.leader = false;
    return;
  }
  if (!cur || cur.id === tabId || now - cur.ts > 5000) {
    save(leaderKey(), { id: tabId, ts: now });
    live.leader = load<{ id: string }>(leaderKey())?.id === tabId;
  } else {
    live.leader = false;
  }
}

// ---------- the REST poller ----------
let lastPoll = 0;
let failures = 0;

/** Poll times after `base` (ms): tightly after `due` (base + offsets), then every 2 s (later
 * consensus rounds), every 5 s after 2 minutes and every 15 s after 10 (stalled). */
function schedule(base: number, firstDue: number, offsets: number[], fast = 2000): (now: number) => number {
  return (now) => {
    const due = base + firstDue;
    for (const o of offsets) if (due + o >= now) return due + o;
    const e = now - base;
    const step = e < 120_000 ? fast : e < 600_000 ? 5000 : 15_000;
    return base + Math.ceil(e / step) * step;
  };
}

function nextAt(at: (now: number) => number, after: number, now: number): number {
  let t = at(now);
  while (t <= after + 400) t = at(t + 1);
  return t;
}

/** RPC has shown a block REST has not given yet. */
const restBehind = () => !!live.tip && !!live.head && live.head.height > live.tip.height;

/** RPC answers: REST polls follow the tip watcher instead of their own schedule. */
let rpcOk = false;
/** since when REST has been behind the head (to pace the catch-up polls) */
let behindSince = 0;

function nextPollAt(now: number): number {
  if (rpcOk) {
    if (!restBehind()) return now + 2000; // nothing to fetch yet: look again when woken or in 2 s
    behindSince ||= now;
    return nextAt(schedule(behindSince, 0, CATCH_OFFSETS), lastPoll, now);
  }
  return nextAt(schedule(live.tip!.timestamp.unix * 1000, chain.blocktime * 1000, POLL_OFFSETS), lastPoll, now);
}

async function poll(leader = true) {
  const tip = live.tip!;
  const from = tip.height + 1;
  if (leader) lastPoll = nowMs();
  const body = await get(`/blocks?number.from=${from}&orderBy=number:asc&limit=100`, "live");
  const blocks = (body.data as any[]).map(mapBlock);
  failures = 0;
  if (!blocks.length) {
    live.lastSuccess = Date.now();
    if (live.status !== "live") live.status = "live";
    return false;
  }
  const txs = (await Promise.all(blocks.map((b) => fetchBlockTxs(b, "live").catch(() => [] as Transaction[])))).flat();
  applyBlocks(blocks, txs);
  behindSince = restBehind() ? nowMs() : 0; // still behind: ask again right away
  channel?.postMessage({ type: "blocks", blocks, txs, clockOffset: live.clockOffset });
  return blocks.length === 100; // more to catch up
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** a sleep that kickRest() can end early (the tip watcher saw REST should have a new block) */
let wakeRest: (() => void) | null = null;
const nap = (ms: number) =>
  new Promise<void>((r) => {
    const t = setTimeout(() => ((wakeRest = null), r()), ms);
    wakeRest = () => (clearTimeout(t), (wakeRest = null), r());
  });
function kickRest() {
  if (restBehind()) wakeRest?.();
}
let running = false;

async function loop() {
  for (;;) {
    if (!live.leader || !live.tip || usable()) {
      await sleep(1000);
      continue;
    }
    // back after a long sleep (hidden tab, laptop lid): reload the recent window
    if (live.lastSuccess && Date.now() - live.lastSuccess > KEEP_BLOCKS * chain.blocktime * 1000) {
      try {
        await resync("live");
      } catch {
        await sleep(3000);
      }
      continue;
    }
    // Sleep until the planned poll, then poll. (Asking for the next poll time again after waking
    // would skip it: a timer always fires a little after its target, so the poll time has passed.)
    const tipHeight = live.tip.height;
    const behind = restBehind();
    const at = nextPollAt(nowMs());
    let wait = at - nowMs();
    while (wait > 0 && live.leader && !usable() && live.tip?.height === tipHeight && restBehind() === behind) {
      await nap(Math.min(wait, 2000)); // wake at least every 2 s to notice a lost leadership or a new tip
      wait = at - nowMs();
    }
    if (!live.leader || usable() || live.tip?.height !== tipHeight) continue;
    if (rpcOk && !restBehind()) continue; // woken for nothing, or RPC came back
    if (wait > 0) continue; // the REST lag state changed: plan again
    try {
      const more = await poll();
      if (more) lastPoll = 0;
    } catch (e: any) {
      failures++;
      if (e instanceof RateLimitError) {
        live.status = "rate-limited";
        live.error = e.message;
        await sleep(Math.min(10_000, e.seconds * 1000));
      } else {
        live.status = failures >= 4 ? "offline" : "delayed";
        live.error = e instanceof ApiError ? e.message : String(e);
      }
    }
  }
}

// ---------- the tip watcher (JSON-RPC) ----------
const hexNum = (x: string) => Number(BigInt(x));
/**
 * rc.10 made RPC block timestamps whole UNIX seconds (REST keeps ms). Blocks proposed in round 0
 * are exactly blockTime apart, so the ms are taken from the REST tip when that lands in the same
 * second (otherwise the start of the second: up to 999 ms early). Older nodes gave ms.
 */
const rpcMs = (height: number, x: string) => {
  const t = hexNum(x);
  if (t >= 1e12) return t;
  const tip = live.tip;
  if (tip && height > tip.height) {
    const guess = Math.round(tip.timestamp.unix * 1000) + (height - tip.height) * chain.blocktime * 1000;
    if (Math.floor(guess / 1000) === t) return guess;
  }
  return t * 1000;
};
const toHead = (b: any): Head => ({
  height: hexNum(b.number),
  ms: rpcMs(hexNum(b.number), b.timestamp),
  proposer: checksum(b.miner),
  hash: String(b.hash).replace(/^0x/, ""),
});
const rpcBlock = async (tag: string): Promise<Head | null> => {
  const b = await rpc("eth_getBlockByNumber", [tag, false]);
  return b ? toHead(b) : null;
};

let lastHeadPoll = 0;
let rpcFailures = 0;

async function headLoop() {
  for (;;) {
    if (!live.leader || !live.tip || usable()) {
      await sleep(1000);
      continue;
    }
    const head = live.head ?? { height: live.tip.height, ms: live.tip.timestamp.unix * 1000 };
    const at = nextAt(schedule(head.ms, chain.blocktime * 1000, HEAD_OFFSETS, 1500), lastHeadPoll, nowMs());
    let wait = at - nowMs();
    while (wait > 0 && live.leader && !usable() && (live.head?.height ?? 0) <= head.height) {
      await sleep(Math.min(wait, 2000));
      wait = at - nowMs();
    }
    if (!live.leader || usable() || (live.head?.height ?? 0) > head.height) continue; // another tab told us
    const sent = Date.now();
    lastHeadPoll = nowMs();
    try {
      const top = await rpcBlock("latest");
      rpcFailures = 0;
      rpcOk = true;
      live.lastSuccess = Date.now();
      if (!top || top.height <= head.height) {
        lastEmpty = { height: head.height + 1, at: sent };
        continue;
      }
      // one new block that a poll just before had not seen: a tight measure of when it appeared
      if (top.height === head.height + 1 && lastEmpty.height === top.height && sent - lastEmpty.at <= TIGHT_MS) noteArrival(top.ms);
      // blocks skipped between two polls (rare): their proposers place the round's turns
      const got = [top];
      const from = Math.max(head.height, live.tip.height) + 1;
      for (let h = Math.max(from, top.height - 4); h < top.height; h++) {
        if (heads.has(h)) continue;
        const b = await rpcBlock("0x" + h.toString(16)).catch(() => null);
        if (b) got.push(b);
      }
      noteHead(got);
      channel?.postMessage({ type: "head", heads: got, clockOffset: live.clockOffset });
    } catch (e: any) {
      rpcFailures++;
      // REST takes over (its own schedule) until RPC answers again
      if (e instanceof RateLimitError || rpcFailures >= 3) rpcOk = false;
      wakeRest?.();
      if (e instanceof RateLimitError) await sleep(e.seconds * 1000);
    }
  }
}

export async function startLive() {
  if (running) return;
  running = true;
  setInterval(() => {
    live.now = nowMs();
    // the next block falls due before the next tick: tick right then, "Now" may last only ~0.5 s
    const due = headMs() + roundArrivalMs(roundInProgress(live.now)) - live.now;
    if (live.head && due > 0 && due < 500) setTimeout(() => (live.now = nowMs()), due + 1);
    if (live.status === "live" && Date.now() - live.lastSuccess > (usable() ? 26_000 : 20_000)) live.status = "delayed";
    // the public API takes over (or stops): the pollers look at usable() themselves
    const was = live.gateway;
    live.gateway = usable();
    if (was && !live.gateway && live.tip && !document.hidden) {
      rpcOk = false;
      if (!chain.whole) initChain("background").catch(() => {});
      syncRound().catch(() => {});
      if (live.round) recordRawOrder(live.round.number);
      gatewayListeners.lost();
    }
  }, 500);

  if (typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel("ark-explorer");
    channel.onmessage = (ev) => {
      const m = ev.data;
      if (live.leader) return;
      if (m?.type === "gateway") return takeEvent(m.event as GwEvent);
      if (m?.type === "head") {
        if (typeof m.clockOffset === "number") live.clockOffset = m.clockOffset;
        noteHead(m.heads as Head[]);
        return;
      }
      if (m?.type !== "blocks") return;
      const blocks = m.blocks as Block[];
      const first = blocks.reduce((a, b) => Math.min(a, b.height), Infinity);
      if (live.tip && first > live.tip.height + 1) {
        resync("live").catch(() => {});
        return;
      }
      if (typeof m.clockOffset === "number") live.clockOffset = m.clockOffset; // the leader measures the clock
      applyBlocks(blocks, m.txs as Transaction[]);
    };
  }
  electLeader();
  setInterval(electLeader, 2000);
  document.addEventListener("visibilitychange", electLeader);
  window.addEventListener("pagehide", () => {
    if (load<{ id: string }>(leaderKey())?.id === tabId) remove(leaderKey());
  });

  // followers stay fresh even if the leader's messages are missed
  setInterval(() => {
    if (!live.leader && !document.hidden && live.tip && !usable() && nowMs() - live.tip.timestamp.unix * 1000 > 6 * chain.blocktime * 1000) {
      poll(false).catch(() => {});
    }
  }, 8000);

  const fromGateway = await startGateway({
    snapshot: applySnapshot,
    events: applyEvents,
    share: (event) => channel?.postMessage({ type: "gateway", event }),
    now: nowMs,
  });
  if (fromGateway) live.gateway = true; // so that a stream refused right away counts as lost
  gatewayTried(fromGateway);

  // (a gateway that answers meanwhile ends this too)
  for (let attempt = 0; !live.tip; attempt++) {
    try {
      await resync();
      break;
    } catch (e: any) {
      live.status = e instanceof RateLimitError ? "rate-limited" : "offline";
      live.error = e?.message ?? String(e);
      await sleep(Math.min(15_000, 2000 * (attempt + 1)));
    }
  }
  loop();
  headLoop();
}

// ---------- proposal turns (Forging View) ----------

/** Timestamp (ms) of the newest block known. */
const headMs = () => live.head?.ms ?? (live.tip?.timestamp.unix ?? 0) * 1000;

/** Consensus round the next block number is most likely in now, from the time since the head. */
function roundInProgress(now: number): number {
  if (!live.head) return 0;
  const e = now - headMs();
  let r = 0;
  // a round counts as over a little after its block would have shown up
  while (r < 1000 && roundArrivalMs(r) + roundGraceMs(r) < e) r++;
  return r;
}

/**
 * The turn whose consensus round is running now (see roundview.ts), and whether its block is due
 * yet: a turn shows as "Now" from its block's timestamp, when its countdown reaches 0, until the
 * block arrives (~0.5 s later from the gateway, ~1 s from RPC). `round` is the consensus round of
 * the next block number (0 = no miss so far).
 */
export function currentTurn(now: number): { slot: number; round: number; due: boolean } {
  const r = roundInProgress(now);
  const slot = (live.round?.nextSlot ?? 0) + r;
  return { slot, round: r, due: !!live.head && now - headMs() >= roundArrivalMs(r) };
}

/**
 * The turn the views treat as current: the running turn once its block is due. Before that, the
 * last forged turn while the first proposer is still within blockTime (round 0), or halfway
 * before the running turn after misses, so the timed-out turn reads "late" and the running one
 * still counts down (roundview's turnStatus accepts the fraction).
 */
export function currentSlot(now: number): number {
  const t = currentTurn(now);
  return t.due ? t.slot : t.round ? t.slot - 0.5 : t.slot - 1;
}

/** Expected time (ms, corrected clock) turn `slot` is due, assuming every turn before it succeeds. */
export function slotStartMs(slot: number, now: number): number {
  const tipMs = headMs();
  const { slot: cur, round: r } = currentTurn(now);
  if (slot < cur) return tipMs + (r ? roundArrivalMs(r - 1) : 0);
  return tipMs + roundArrivalMs(r) + (slot - cur) * chain.blocktime * 1000;
}

export { chain };

/**
 * Near-live chain state: the tip, recent blocks/transactions and the current round.
 *
 * Main source: the Core v3 indexer's snapshot and stream (gateway.ts). While it is `usable()` nothing
 * below polls. Without it (unreachable, refused, or behind the public API) the public API is polled
 * as follows, until the indexer is back.
 *
 * Polling is slot-aware instead of fixed-interval. Measured on api.ark.io, a new block becomes
 * visible 0.8-1.8 s after its slot starts, so the poller sleeps until the next slot + 0.7 s and
 * then checks at +1.2, +1.7, +2.3, +3, +4, +5.5, +7 s until the block shows up. Normally that is
 * 2-3 requests per 8 s block (~20/min) and a block is on screen ~1-2 s after it is forged.
 * Each poll is one `/blocks/last` (not covered by api.ark.io's polling limiter, unlike the
 * `/blocks?height.from=` list query it replaced: see src/lib/api.ts); blocks skipped between two
 * polls are read by height. The initial window takes one bounded range query (exempt from the lane),
 * (or, while ranges are limited too and the lane is busy, the newest RESYNC_QUICK blocks by height
 * now and the rest once the lane opens).
 *
 * Only one visible tab per browser polls (leader election over localStorage); it shares what it
 * gets with the other tabs over BroadcastChannel, so extra tabs cost no requests. Hidden tabs
 * stop polling and catch up when they become visible again.
 */
import { ApiError, get, ListLimitError, rangeWait, RateLimitError } from "./api";
import { blockAt, blocksRange, lastBlock } from "./blocks";
import { checkFresh, gatewayHeight, lead, reread, startGateway, streaming, takeEvent, usable, vouch, type GwBlock, type GwEvent, type GwRound, type GwSnapshot, type GwValidator } from "./gateway";
import { STORE } from "./site";
import { adoptOrder, chain, hasOrder, roundOf, roundOrder, roundStart, slotAt, slotOf, slotStartMs } from "./chain";
import { load, remove, save } from "./storage";
import { inBlock } from "./txinfo";
import type { Block, Transaction } from "./types";

export type LiveStatus = "connecting" | "live" | "delayed" | "offline" | "rate-limited";

export interface RoundInfo {
  number: number;
  startHeight: number;
  /** first slot of the round = slot of the previous round's last block + 1 */
  firstSlot: number;
  /** order[i] forges slots where slot % activeDelegates === i */
  order: string[];
  /** blocks of this round by slot */
  forged: Record<number, { height: number; id: string; publicKey: string }>;
  count: number;
}

const KEEP_BLOCKS = 100;
const KEEP_TXS = 100;
/** Skipped blocks read one by one in a poll; a longer gap reloads the window. */
const CATCH_UP_SINGLES = 20;
/** Blocks read one by one on a resync while the list lane is busy (the rest follow later). */
const RESYNC_QUICK = 10;
const POLL_OFFSETS = [700, 1200, 1700, 2300, 3000, 4000, 5500, 7000];
const STALLED_OFFSETS = [1000, 3000, 6000];

export const live = $state({
  tip: null as Block | null,
  blocks: [] as Block[],
  txs: [] as Transaction[],
  round: null as RoundInfo | null,
  status: "connecting" as LiveStatus,
  error: "",
  leader: false,
  /** the indexer is the source right now (false: the public API is polled) */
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

/** What the indexer sends besides new blocks; delegates.svelte.ts listens. */
export const gatewayListeners = {
  /** `newer`: blocks on top of the snapshot's that the public API had shown already */
  snapshot: (_s: GwSnapshot, _newer: Block[]) => {},
  /** validators whose votes, voters or rank changed */
  votes: (_rows: GwValidator[]) => {},
  /** new validators, as in the snapshot */
  validators: (_rows: GwValidator[]) => {},
  /** every streamed block, also one the public API had already shown */
  blocks: (_list: Block[]) => {},
  /** the public API takes over */
  lost: () => {},
};

export const nowMs = () => Date.now() + live.clockOffset;

// ---------- clock correction ----------
// Blocks normally show up 0.8-1.8 s after their slot starts. If the arrival delay is far outside
// that range the local clock is wrong; correct it so countdowns and "forging now" stay right.
// Only tight samples count: the block must have been missing from a poll made shortly before the
// one that found it. A block that was simply fetched late (slow network, a busy or throttled tab)
// says nothing about the clock, and counting it would push the poll schedule later and later.
const delays: number[] = [];
const TIGHT_MS = 1500;
function noteArrival(b: Block) {
  const d = Date.now() - b.timestamp.unix * 1000;
  if (d < -120_000 || d > 120_000) return;
  delays.push(d);
  if (delays.length > 15) delays.shift();
  if (delays.length < 3) return;
  const sorted = [...delays].sort((a, b) => a - b);
  const skew = sorted[sorted.length >> 1] - 1200;
  live.clockOffset = Math.abs(skew) > 2500 ? -skew : 0;
}
/** The last poll that came back empty: which height it asked for and when it was sent (local clock). */
let lastEmpty = { height: 0, at: 0 };

// ---------- applying blocks ----------

async function fetchBlockTxs(b: Block, priority: "live" | "interactive"): Promise<Transaction[]> {
  if (!b.transactions) return [];
  const out: Transaction[] = [];
  for (let page = 1; out.length < b.transactions && page <= 3; page++) {
    const body = await get(`/blocks/${b.id}/transactions?page=${page}&limit=100`, priority);
    out.push(...(body.data as Transaction[]));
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
  // round bookkeeping
  for (const b of newer) {
    const r = live.round;
    if (r && roundOf(b.height) === r.number) {
      r.forged[slotOf(b.timestamp.epoch)] = { height: b.height, id: b.id, publicKey: b.generator.publicKey };
      r.count++;
    }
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

/** Give the indexer a moment to send round `next`; ask the public API if it does not come. */
let awaited = 0;
function awaitRound(next: number) {
  if (awaited === next) return;
  awaited = next;
  setTimeout(() => {
    if (!hasOrder(next)) roundOrder(next, "live").then(() => syncRound()).catch(() => (awaited = 0));
  }, 3000);
}

/** counts reloads of the recent window: a round worked out from the blocks before one is not shown */
let windows = 0;

/** Make `live.round` describe the round of the next block. */
let roundLoading: Promise<void> | null = null;
async function syncRound(): Promise<void> {
  const tip = live.tip;
  if (!tip) return;
  const next = roundOf(tip.height + 1);
  if (live.round?.number === next) return;
  // the indexer sends the next round's order right after the round's last block
  if (usable() && !hasOrder(next) && gatewayHeight() >= tip.height) return awaitRound(next);
  if (roundLoading) return roundLoading;
  const window = windows;
  roundLoading = (async () => {
    try {
      const start = roundStart(next);
      const order = await roundOrder(next, "interactive");
      // blocks from the previous round's last block up to the tip (at most 52); a resync may
      // still be filling the window in, so wait for that before asking for anything
      if (backfilling) await backfilling;
      let blocks = live.blocks.filter((b) => b.height >= start - 1);
      if (!blocks.some((b) => b.height === start - 1) && start > 1) {
        blocks = await blocksRange(start - 1, tip.height, "interactive", undefined, live.blocks);
      }
      const prev = blocks.find((b) => b.height === start - 1);
      const firstSlot = prev ? slotOf(prev.timestamp.epoch) + 1 : slotOf(tip.timestamp.epoch) + 1;
      const forged: RoundInfo["forged"] = {};
      let count = 0;
      for (const b of blocks) {
        if (b.height >= start) {
          forged[slotOf(b.timestamp.epoch)] = { height: b.height, id: b.id, publicKey: b.generator.publicKey };
          count++;
        }
      }
      if (window === windows && roundOf((live.tip?.height ?? tip.height) + 1) === next) live.round = { number: next, startHeight: start, firstSlot, order, forged, count };
    } finally {
      roundLoading = null;
    }
    if (window !== windows) await syncRound();
  })();
  return roundLoading;
}

// ---------- the indexer ----------
let gatewayTried: (ok: boolean) => void = () => {};
/** Resolves once the indexer's first snapshot is in (true) or the public API has to be used (false). */
export const gatewayStart = new Promise<boolean>((r) => (gatewayTried = r));

function setSupply(supply: string | null, height: number) {
  if (!supply || height < live.supplyHeight) return;
  live.supply = BigInt(supply);
  live.supplyHeight = height;
}

function applySnapshot(s: GwSnapshot, anew: boolean) {
  adoptOrder(s.round.number, s.round.validators);
  // the public API may have shown newer blocks already: those stay on top if they follow
  const newer: Block[] = [];
  if (!anew) for (const b of [...live.blocks].reverse()) if (b.previous === (newer.at(-1) ?? s.blocks[0]).id) newer.push(b);
  const newerTxs = live.txs.filter((t) => newer.some((b) => b.id === t.blockId));
  windows++;
  live.tip = null;
  live.blocks = [];
  live.round = null;
  live.supplyHeight = 0;
  setSupply(s.supply, s.blocks[0].height);
  live.txs = s.transactions;
  applyBlocks([...s.blocks, ...newer], newerTxs, false);
  gatewayListeners.snapshot(s, newer);
}

function applyEvents(list: GwEvent[]) {
  const of = (kind: GwEvent["kind"]) => list.filter((e) => e.kind === kind).map((e) => e.data);
  for (const r of of("round") as GwRound[]) adoptOrder(r.number, r.validators);
  const data = of("block") as GwBlock[];
  if (data.length) {
    const blocks = data.map((d) => ({ ...d.block, missed: d.missed }));
    const last = blocks[blocks.length - 1];
    const shown = new Map(live.blocks.map((b) => [b.height, b.id]));
    if (blocks.some((b) => shown.has(b.height) && shown.get(b.height) !== b.id)) return reread();
    // blocks that come in live say when they appeared (see noteArrival)
    if (live.leader && blocks.length === 1 && streaming() && usable()) noteArrival(last);
    applyBlocks([...blocks], data.flatMap((d) => inBlock(d.transactions, d.block)));
    setSupply(data[data.length - 1].supply, last.height);
    gatewayListeners.blocks(blocks);
  }
  syncRound().catch(() => {}); // a round's order may have come without a new block
  for (const e of list) if (e.kind === "votes" || e.kind === "validators") gatewayListeners[e.kind](e.data);
}

// ---------- initial load / resync ----------
async function resync(priority: "interactive" | "live" = "interactive") {
  const body = await get("/blockchain", priority);
  const h: number = body.data.block.height;
  if (body.data.supply) {
    live.supply = BigInt(body.data.supply);
    live.supplyHeight = h;
  }
  const lo = Math.max(1, h - KEEP_BLOCKS + 1);
  let blocks: Block[] | null = null;
  if (rangeWait() === 0) {
    // one list query, without waiting or retrying: another app on this IP may have used the lane
    blocks = await blocksRange(lo, h, "live").catch((e) => {
      if (e instanceof ListLimitError) return null;
      throw e;
    });
  }
  if (!blocks) {
    // the list lane is busy (another tab, or a reload right after one): the newest blocks now,
    // the rest of the window as soon as the lane opens
    const quick = Math.max(lo, h - RESYNC_QUICK + 1);
    blocks = await blocksRange(quick, h, priority);
    if (quick > lo) startBackfill(lo, quick - 1);
  }
  windows++;
  live.tip = null;
  live.blocks = [];
  live.round = null;
  applyBlocks(blocks, [], false);
  // transactions of the last few blocks so the live list is not empty
  const withTxs = live.blocks.filter((b) => b.transactions > 0).slice(0, 4);
  const txs = (await Promise.all(withTxs.map((b) => fetchBlockTxs(b, priority).catch(() => [])))).flat();
  if (txs.length) live.txs = txs.sort((a, b) => (b.height ?? 0) - (a.height ?? 0)).slice(0, KEEP_TXS);
}

/** Older blocks of the window, read after a quick resync; merged in below the newest. */
let backfilling: Promise<void> | null = null;
function startBackfill(from: number, to: number) {
  const run: Promise<void> = blocksRange(from, to, "background", undefined, live.blocks)
    .then(mergeOlder)
    .catch(() => {
      /* the window just stays shorter; the next resync tries again */
    })
    .finally(() => {
      if (backfilling === run) backfilling = null;
    });
  backfilling = run;
}

function mergeOlder(older: Block[]) {
  const have = new Set(live.blocks.map((b) => b.height));
  const add = older.filter((b) => !have.has(b.height) && b.height < (live.tip?.height ?? 0));
  if (!add.length) return;
  live.blocks = [...live.blocks, ...add].sort((a, b) => b.height - a.height).slice(0, KEEP_BLOCKS);
  const r = live.round;
  if (r) {
    for (const b of add) {
      const slot = slotOf(b.timestamp.epoch);
      if (roundOf(b.height) === r.number && !r.forged[slot]) {
        r.forged[slot] = { height: b.height, id: b.id, publicKey: b.generator.publicKey };
        r.count++;
      }
    }
  }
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

// ---------- the poller ----------
let lastPoll = 0;
let failures = 0;

function nextPollAt(now: number): number {
  const tip = live.tip!;
  const tipSlot = slotOf(tip.timestamp.epoch);
  let target = Math.max(tipSlot + 1, slotAt(now));
  for (;;) {
    const base = slotStartMs(target);
    const offsets = target - tipSlot > 3 ? STALLED_OFFSETS : POLL_OFFSETS;
    for (const o of offsets) {
      const t = base + o;
      if (t >= now && t > lastPoll + 400) return t;
    }
    target++;
  }
}

async function poll(leader = true) {
  const tip = live.tip!;
  const from = tip.height + 1;
  const sent = Date.now();
  if (leader) lastPoll = nowMs();
  const last = await lastBlock("live");
  failures = 0;
  vouch(last.height); // no newer block than the indexer has: it is not late after all
  let blocks: Block[] = last.height >= from ? [last] : [];
  if (last.height > from) {
    // blocks forged since the last poll that are not the newest: read them by height
    if (last.height - from > CATCH_UP_SINGLES) {
      await resync(leader ? "live" : "interactive");
      return false;
    }
    const between = await Promise.all(
      Array.from({ length: last.height - from }, (_, i) => blockAt(from + i, "live")),
    );
    blocks = [...between.filter((b): b is Block => !!b), last];
  }
  if (!blocks.length) {
    lastEmpty = { height: from, at: sent };
    live.lastSuccess = Date.now();
    if (live.status !== "live") live.status = "live";
    return false;
  }
  // one new block that a poll just before had not seen: a tight measure of when it appeared
  if (leader && blocks.length === 1 && lastEmpty.height === from && sent - lastEmpty.at <= TIGHT_MS) noteArrival(blocks[0]);
  const txs = (await Promise.all(blocks.map((b) => fetchBlockTxs(b, "live").catch(() => [] as Transaction[])))).flat();
  applyBlocks(blocks, txs);
  channel?.postMessage({ type: "blocks", blocks, txs, clockOffset: live.clockOffset });
  return false;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let running = false;

async function loop() {
  for (;;) {
    if (!live.leader || !live.tip || usable()) {
      await sleep(1000);
      continue;
    }
    // back after a long sleep (hidden tab, laptop lid): reload the recent window
    if (slotAt(nowMs()) - slotOf(live.tip.timestamp.epoch) > KEEP_BLOCKS) {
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
    const at = nextPollAt(nowMs());
    let wait = at - nowMs();
    while (wait > 0 && live.leader && !usable() && live.tip?.height === tipHeight) {
      await sleep(Math.min(wait, 2000)); // wake at least every 2 s to notice a lost leadership or a new tip
      wait = at - nowMs();
    }
    if (!live.leader || usable() || live.tip?.height !== tipHeight) continue;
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

export async function startLive() {
  if (running) return;
  running = true;
  setInterval(() => {
    live.now = nowMs();
    // the next slot starts before the next tick: tick right then, "Now" may last only ~0.6 s
    const due = slotStartMs(slotAt(live.now) + 1) - live.now;
    if (due < 500) setTimeout(() => (live.now = nowMs()), due + 1);
    if (!document.hidden) void checkFresh();
    if (usable()) {
      // no news is fine: a slot can pass empty, and an old block is checked (checkFresh)
      if (live.tip) live.lastSuccess = Date.now();
      if (live.tip && live.status !== "live") (live.status = "live"), (live.error = "");
    } else if (live.status === "live" && Date.now() - live.lastSuccess > 20_000) live.status = "delayed";
    // the public API takes over (or stops): the poller looks at usable() itself
    const was = live.gateway;
    live.gateway = usable();
    if (was && !live.gateway && live.tip && !document.hidden) {
      syncRound().catch(() => {});
      gatewayListeners.lost();
    }
  }, 500);

  if (typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel("ark-explorer");
    channel.onmessage = (ev) => {
      const m = ev.data;
      if (live.leader) return;
      if (m?.type === "gateway") return takeEvent(m.event as GwEvent);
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
    if (!live.leader && !document.hidden && live.tip && !usable() && slotAt(nowMs()) - slotOf(live.tip.timestamp.epoch) > 4) {
      poll(false).catch(() => {});
    }
  }, 8000);

  const fromGateway = await startGateway({
    snapshot: applySnapshot,
    events: applyEvents,
    share: (event) => channel?.postMessage({ type: "gateway", event }),
    now: nowMs,
    publicHeight: async () => (await lastBlock("live")).height,
  });
  if (fromGateway) live.gateway = true; // so that a stream refused right away counts as lost
  gatewayTried(fromGateway);

  // (an indexer that answers meanwhile ends this too)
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
}

/** Expected start time (ms, corrected clock) of `slot`. */
export const slotTime = (slot: number) => slotStartMs(slot);
export { chain };

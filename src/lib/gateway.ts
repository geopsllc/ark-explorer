/**
 * Client of the Core v3 indexer (arki.geops.net): one snapshot, then one live stream (server-sent
 * events), instead of polling the public API. The public API stays the fallback.
 *
 * - Every tab reads the snapshot itself; only the leader tab opens the stream and passes its
 *   events on to the other tabs, so a browser holds one stream.
 * - Every event has a position "<run>-<n>". Events are taken strictly in order: known ones are
 *   ignored, a gap or a `reset` means reading the snapshot again. A stream opened with `since`
 *   replays what was missed (a hidden tab closes it and resumes later).
 * - A fork gives the server a new run: a `reset` comes, and the new snapshot may be lower.
 * - `usable()` is false when the stream is refused, or the newest block is over STALE_MS old while
 *   the public API has a newer one (mainnet misses turns: an old block alone says nothing). The
 *   pollers in live.svelte.ts run then. The stream stays open or is tried again with growing
 *   pauses, and polling stops as soon as it is back.
 */
import type { Block, Transaction } from "./types";
import { GATEWAY } from "./site";

export interface GwBlock {
  /** the public API's objects, without confirmations */
  block: Block;
  transactions: Transaction[];
  /** public keys of the validators that missed a turn before this block */
  missed: string[];
  supply: string | null;
}
export interface GwRound {
  number: number;
  start: number;
  /** public keys: slot n is forged by validators[n % 51] */
  validators: string[];
}
export interface GwValidator {
  address: string;
  publicKey: string;
  username: string;
  votes: string;
  /** wallets with at least 1 ARK; null until counted (always beyond the top 100) */
  voters: number | null;
  rank: number;
  resigned: boolean;
  produced: number;
  fees: string;
  rewards: string;
  last?: { id: string; height: number; timestamp: number } | null;
}
export interface GwSnapshot {
  position: string;
  /** oldest block the indexer has */
  from: number;
  supply: string | null;
  blocks: Block[];
  transactions: Transaction[];
  round: GwRound;
  /** ranks 1-100 */
  validators: GwValidator[];
  /** turns: [height of the block that came instead, slot, ms, public key] */
  missed: { since: number; complete: boolean; turns: [number, number, number, string][] };
}
export interface GwEvent {
  id: string;
  kind: "block" | "round" | "votes" | "validators";
  data: any;
}
interface Handlers {
  /** `anew`: after a reset, nothing shown before it counts */
  snapshot: (s: GwSnapshot, anew: boolean) => void;
  events: (list: GwEvent[]) => void;
  /** pass an event on to the other tabs */
  share: (e: GwEvent) => void;
  now: () => number;
  /** height of the public API's newest block */
  publicHeight: () => Promise<number>;
}

const KINDS = ["block", "round", "votes", "validators"] as const;
/** A newest block older than this is checked against the public API. */
const STALE_MS = 24_000;
/** how long "the public API has no newer block either" holds (a slot) */
const VOUCH_MS = 8_000;
const SNAPSHOT_TIMEOUT_MS = 3_000;
/** how long a (re)connecting gateway is waited for before the public API is polled */
const GRACE_MS = 4_000;
/** pauses between tries while it fails */
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000, 120_000];
const KEEP_RECENT = 200;

let on: Handlers | null = null;
let position = "";
/** timestamp and height of the newest block the indexer gave */
let blockMs = 0;
let height = 0;
/** oldest block it has */
let from = 0;
let graceUntil = 0;
/** the public API had no newer block: until then an old block is the chain's, not the indexer's fault */
let vouchedUntil = 0;
let checking = false;
/** the last check found the indexer behind (or could not tell) */
let behind = false;
/** the stream was refused or could not be reached: poll at once, until it opens again */
let cut = false;
let failures = 0;
let lastReset = 0;
/** where the indexer was at its last `reset`: asked for with it, the snapshot is not a cached one */
let resetAt = "";
let source: EventSource | null = null;
let opened = 0;
let leading = false;
let loading: Promise<boolean> | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
/** newest events, for a snapshot that is a little older than the stream */
let recent: GwEvent[] = [];
let queue: GwEvent[] = [];
let flushing: ReturnType<typeof setTimeout> | undefined;

/** The indexer keeps this tab up to date (or is about to again): nothing needs to be polled. */
export const usable = () => !!on && !!position && !cut && (fresh() || Date.now() < Math.max(graceUntil, vouchedUntil) || !behind);
const fresh = () => on!.now() - blockMs < STALE_MS;

/** The public API's newest block, wherever it was read: not above the indexer's means nothing is late. */
export function vouch(publicHeight: number): boolean {
  if (publicHeight > height) return false;
  vouchedUntil = Date.now() + VOUCH_MS;
  behind = false;
  return true;
}
/** Regularly: is an old newest block the chain's (missed turns) or the indexer's? */
export async function checkFresh(): Promise<void> {
  if (!on || !position || checking) return;
  if (fresh()) return void (behind = false);
  if (cut || behind || Date.now() < Math.max(graceUntil, vouchedUntil)) return;
  checking = true;
  try {
    behind = !vouch(await on.publicHeight());
  } catch {
    behind = true; // the pollers say what is wrong
  } finally {
    checking = false;
  }
}
/** Height of its newest block. */
export const gatewayHeight = () => height;
/** The stream has run for a while: its blocks arrive live, not replayed. */
export const streaming = () => !!source && opened > 0 && Date.now() - opened > 5_000;

const parse = (id: string) => {
  const i = id.lastIndexOf("-");
  return { run: id.slice(0, i), n: Number(id.slice(i + 1)) };
};
const pause = () => RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)] * (0.8 + Math.random() * 0.4);

function saw(b: Block) {
  if (b.height < height) return;
  height = b.height;
  blockMs = b.timestamp.unix * 1000;
}

/** Read the snapshot and take it over. Resolves to false when the indexer cannot be used. */
function loadSnapshot(): Promise<boolean> {
  return (loading ??= (async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SNAPSHOT_TIMEOUT_MS);
    try {
      const res = await fetch(`${GATEWAY}/v1/snapshot${resetAt && `?p=${encodeURIComponent(resetAt)}`}`, { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) return false;
      const s = (await res.json()) as GwSnapshot;
      if (!s.position || !s.blocks?.length || !s.round?.validators?.length || !s.validators?.length) return false;
      clearTimeout(flushing);
      flushing = undefined;
      queue = [];
      const anew = !!resetAt || (!!position && parse(position).run !== parse(s.position).run);
      position = s.position;
      resetAt = "";
      height = 0; // lower after a fork
      behind = false;
      from = s.from;
      saw(s.blocks[0]);
      on!.snapshot(s, anew);
      // events that came in while it loaded (or that a cached copy did not have yet)
      const { run, n } = parse(position);
      for (const e of recent) {
        const p = parse(e.id);
        if (p.run === run && p.n > n && !accept(e)) break;
      }
      return true;
    } catch (e) {
      if (!ctrl.signal.aborted && !(e instanceof TypeError)) console.error(e);
      return false;
    } finally {
      clearTimeout(timer);
      loading = null;
    }
  })());
}

/** Queue the event if it is the next one. False: events are missing before it. */
function accept(e: GwEvent): boolean {
  const have = parse(position);
  const p = parse(e.id);
  if (p.run !== have.run || p.n > have.n + 1) return false;
  if (p.n <= have.n) return true;
  position = e.id;
  if (e.kind === "block") saw(e.data.block);
  queue.push(e);
  // replayed events come in bursts: hand them over together
  flushing ??= setTimeout(() => {
    flushing = undefined;
    const list = queue;
    queue = [];
    on!.events(list);
  }, 20);
  return true;
}

/** An event from the stream, or from the tab that holds it. */
export function takeEvent(e: GwEvent) {
  if (!on) return;
  recent.push(e);
  if (recent.length > KEEP_RECENT) recent = recent.slice(-KEEP_RECENT / 2);
  if (loading) return; // looked at again once the snapshot is in
  if (!position || !accept(e)) restart();
}

function close() {
  source?.close();
  source = null;
  opened = 0;
}

/** Try again after a pause that grows with every failure in a row. */
function later(fn: () => void) {
  cut = true;
  clearTimeout(retry);
  retry = setTimeout(() => {
    retry = undefined;
    fn();
  }, pause());
}

/** The position is no use any more: read the snapshot, then go on from there. */
function restart() {
  close();
  if (retry) return;
  const read = async () => {
    if (await loadSnapshot()) {
      if (!leading) {
        cut = false;
        failures = 0;
      }
      connect();
    } else later(read);
  };
  // the first time at once; again and again (a cached snapshot of before a restart) with pauses
  if (failures === 0) {
    failures++;
    graceUntil = Date.now() + GRACE_MS;
    void read();
  } else later(read);
}

/** A block it sent contradicts one on screen (from the public API, on the other side of a fork): start from its snapshot. */
export function reread() {
  resetAt = position;
  restart();
}

function connect() {
  if (!leading || source || !position) return;
  clearTimeout(retry);
  retry = undefined;
  const es = new EventSource(`${GATEWAY}/v1/stream?since=${encodeURIComponent(position)}`);
  source = es;
  let drops = 0;
  es.onopen = () => {
    opened = Date.now();
    cut = false;
    drops = 0;
  };
  for (const kind of KINDS)
    es.addEventListener(kind, (m) => {
      if (source !== es) return;
      failures = 0;
      const e: GwEvent = { id: m.lastEventId, kind, data: JSON.parse(m.data) };
      on!.share(e);
      takeEvent(e);
    });
  es.addEventListener("reset", (m) => {
    if (source !== es) return;
    try {
      resetAt = String(JSON.parse(m.data).position ?? "");
    } catch {}
    // it answers again (it was restarted): earlier failures do not count, unless it keeps resetting
    if (Date.now() - lastReset > 30_000) failures = 0;
    lastReset = Date.now();
    restart();
  });
  es.onerror = () => {
    if (source !== es) return;
    // a dropped connection: the browser reconnects by itself and resumes; a refused one stays closed
    if (es.readyState === EventSource.CONNECTING && opened && ++drops < 3) return;
    close();
    later(connect);
  };
}

/** Only the leader tab holds the stream; a hidden tab lets go of it and resumes when shown. */
export function lead(leader: boolean) {
  if (leader === leading) return;
  leading = leader;
  if (!on) return;
  if (!leader) {
    // another tab holds the stream now (or none does)
    clearTimeout(retry);
    retry = undefined;
    cut = false;
    return close();
  }
  failures = 0;
  cut = false;
  clearTimeout(retry);
  retry = undefined;
  graceUntil = Date.now() + GRACE_MS;
  if (position) connect();
  else restart();
}

/** Start with the snapshot. Resolves to false when the page has to start from the public API. */
export async function startGateway(handlers: Handlers): Promise<boolean> {
  if (!GATEWAY) return false;
  on = handlers;
  const ok = await loadSnapshot();
  if (ok) connect();
  else if (leading) later(restart);
  // an open stream that says nothing while the public API moves on is opened again
  setInterval(() => {
    if (source && opened && Date.now() - opened > 60_000 && on!.now() - blockMs > 60_000) {
      close();
      later(connect);
    }
  }, 10_000);
  return ok;
}

// ---------- single reads (the last 30 days) ----------
const READ_TIMEOUT_MS = 2_500;
const READY_WAIT_MS = 1_500;
/** A page opened directly: the first snapshot is still on its way, wait for it a moment. */
export async function ready(): Promise<void> {
  if (!position && loading) await Promise.race([loading, new Promise((r) => setTimeout(r, READY_WAIT_MS))]);
}
/** GET from the indexer, or null: not in use, no answer in time, or it does not have it. The caller then asks the public API. */
export async function read<T>(path: string, signal?: AbortSignal): Promise<T | null> {
  await ready();
  if (!usable()) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), READ_TIMEOUT_MS);
  const stop = () => ctrl.abort();
  signal?.addEventListener("abort", stop);
  try {
    const res = await fetch(GATEWAY + path, { signal: ctrl.signal });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}
/** Blocks from this height on are in the indexer. */
export const hasHeight = (h: number) => from > 0 && h >= from && h <= height;
/** All validators, by rank. */
export const readValidators = () => read<{ data: GwValidator[] }>("/v1/validators").then((r) => r?.data ?? null);

/**
 * Round and proposer math for Mainsail (ARK's BFT chain), matching the node
 * (ArkEcosystem/mainsail: blockchain-utils round-calculator + proposer-calculator, validator-set):
 *
 * - A round is `roundValidators` (R) BLOCKS. Round 1 starts at the block after genesis. The
 *   testnet's genesis is the ARK devnet snapshot it started from, so it is read from the API (the
 *   first block).
 * - A milestone can change R (rc.10 testnet: 51, then 53 from round 601), so rounds are counted in
 *   segments of one size each (rounds.ts), worked out from the API's round records. Every new round
 *   read from the API is checked against them; when one does not fit, they are worked out again and
 *   everything that depends on them follows, without a reload (onRoundsChanged).
 * - Each block number is decided by consensus rounds 0, 1, 2…; the proposer of consensus round r
 *   is roundValidators[(totalRound + r) % R], where totalRound grows by (commit round + 1) with
 *   every block. A block's `round` is the consensus round it was proposed in, so `round` > 0
 *   means the proposers of rounds 0…round-1 missed (the node's own ProposerReporter counts misses
 *   the same way).
 * - The API stores each round's validators in proposal order (`/rounds/{n}`). Some stored rounds
 *   start at another point of the rotation, so the order is calibrated from real proposers
 *   (roundview.ts) instead of trusted as is.
 * - The testnet gets hard-reset (rc.10 on 2026-12-15: new genesis). The
 *   chain is remembered by its genesis block hash; when that changes, every cached thing from the
 *   old chain (rounds, validators, missed scan) is dropped and the page reloads.
 */
import type { Priority } from "./api";
import { get } from "./api";
import { load, save } from "./storage";
import { STORE } from "./site";
import { changedFrom, findSegments, matches, roundOfHeight, roundSizeOf, roundStartHeight, type RoundRecord, type Segment } from "./rounds";

export const chain = {
  blocktime: 8,
  /** validators per round, in the newest rounds */
  activeDelegates: 53,
  /** height of the genesis block (set by initChain) */
  genesis: 0,
  /** runs of rounds of one size, oldest first (set by initChain) */
  segments: [] as Segment[],
  /** `segments` go back to round 1; false when only the rounds since the gateway's snapshot are known */
  whole: false,
};

export const roundOf = (height: number) => roundOfHeight(chain.segments, height);
export const roundStart = (round: number) => roundStartHeight(chain.segments, round);
/** Validators (and blocks) of `round`. */
export const roundSize = (round: number) => roundSizeOf(chain.segments, round);

/**
 * When a block proposed in consensus round r is timestamped, measured from the previous block's
 * timestamp (testnet, 6,000 blocks, Dec 2026: round 0 8.00 s always, round 1 16.6 s, round 2
 * 29.2 s, round 3 45.8 s, each within ~0.2 s; rare outliers a few seconds later). Every extra
 * round takes 4 s longer than the one before: +8.6, +12.6, +16.6 s.
 */
export const roundArrivalMs = (r: number) => 8000 + 8600 * r + 2000 * r * Math.max(0, r - 1);
/**
 * How long after roundArrivalMs(r) a block of round r can still show up before the turn counts as
 * passed: RPC nodes show a block 1.2-3 s after its timestamp (a lagging one up to ~3.5 s), plus a
 * little for the rare later block in rounds 1+. Until then the turn is "proposing", not yet passed.
 */
export const roundGraceMs = (r: number) => (r === 0 ? 3500 : 4000);

const chainKey = `${STORE}:chain`;
type ChainId = { genesis: number; hash: string; segments: Segment[] };

/** Drop everything cached for this explorer (another chain's rounds, validators, scans). */
function forgetChain() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(`${STORE}:`)) localStorage.removeItem(k);
  } catch {}
}

// Before anything reads a cache: caches written before the segments were recorded belong to an
// older chain, or counted misses with the wrong rounds after the 51 → 53 change.
if (!load<ChainId>(chainKey)?.segments?.length) forgetChain();

const toRecord = (r: any): RoundRecord => ({ round: Number(r.round), height: Number(r.roundHeight), size: (r.validators ?? []).length });

async function latestRecord(priority: Priority): Promise<RoundRecord | null> {
  const r = (await get("/rounds?limit=1", priority)).data?.[0];
  return r ? toRecord(r) : null;
}
function segmentsFrom(latest: RoundRecord, genesis: number, hints: number[], priority: Priority) {
  return findSegments(latest, async (n) => toRecord((await get(`/rounds/${n}`, priority)).data), genesis + 1, hints);
}

/** Genesis and segments; `known` (the cached chain) is kept while the newest round still fits it. */
async function readChain(priority: Priority, known?: ChainId): Promise<ChainId> {
  const [first, config, latest] = await Promise.all([
    get("/blocks?limit=1&orderBy=number:asc", priority),
    get("/node/configuration", priority),
    latestRecord(priority),
  ]);
  const b = Array.isArray(first.data) ? first.data[0] : first.data;
  const genesis = Number(b?.number);
  const size = Number(config.data?.constants?.roundValidators);
  if (!genesis || !b?.hash) throw new Error("Could not read the chain");
  const id = { genesis, hash: String(b.hash) };
  if (known && known.hash === id.hash && latest && matches(known.segments, latest)) return { ...id, segments: known.segments };
  if (latest) return { ...id, segments: await segmentsFrom(latest, genesis, [Number(config.data?.constants?.height)], priority) };
  if (!size) throw new Error("Could not read the chain");
  return { ...id, segments: [{ round: 1, height: genesis + 1, size }] }; // no round yet
}

let chainHash = "";
function apply(id: ChainId) {
  chainHash = id.hash;
  chain.genesis = id.genesis;
  chain.segments = id.segments;
  chain.whole = true;
  chain.activeDelegates = id.segments.at(-1)!.size;
}

const roundListeners = new Set<(fromHeight: number) => void>();
/** Called when the round boundaries turn out different, with the first block whose round changed. */
export function onRoundsChanged(fn: (fromHeight: number) => void) {
  roundListeners.add(fn);
}

function changeSegments(id: ChainId) {
  const from = changedFrom(chain.segments, id.segments);
  // the rounds known so far were right, only the older ones were missing
  const completed = !chain.whole && chain.segments.every((s) => matches(id.segments, { round: s.round, height: s.height, size: s.size }));
  if (from === null || completed) {
    if (chain.whole) return;
    apply(id);
    return save(chainKey, id);
  }
  apply(id);
  save(chainKey, id);
  for (const fn of roundListeners) fn(from);
}

let checking: Promise<void> | null = null;
let lastCheck = 0;
const CHECK_GAP_MS = 5_000;
/**
 * Check the segments against the newest round and work them out again if it does not fit (a
 * milestone changed the round size). At most every 5 s; one request when all is well.
 */
export function checkRounds(priority: Priority = "background"): Promise<void> {
  if (checking) return checking;
  if (!chain.genesis || !chain.whole || Date.now() - lastCheck < CHECK_GAP_MS) return Promise.resolve();
  lastCheck = Date.now();
  checking = (async () => {
    const latest = await latestRecord(priority);
    if (!latest || matches(chain.segments, latest)) return;
    const size = latest.size;
    // most likely the size changed at the newest round itself
    const segments = await segmentsFrom(latest, chain.genesis, [latest.height, latest.height - size, ...chain.segments.map((s) => s.height)], priority);
    changeSegments({ genesis: chain.genesis, hash: chainHash, segments });
  })()
    .catch(() => {})
    .finally(() => (checking = null));
  return checking;
}

let initing: Promise<void> | null = null;
let checked = false;
/**
 * Read the genesis block and the round sizes. Cached, so the page starts at once; the cached chain
 * is then checked in the background: a reset testnet (another genesis) clears the caches and
 * reloads the page, other round sizes are taken over on the fly.
 */
export function initChain(priority: Priority = "interactive"): Promise<void> {
  if (chain.genesis && chain.whole) return Promise.resolve();
  const cached = load<ChainId>(chainKey);
  if (!chain.genesis && cached?.genesis && cached.segments?.length) {
    apply(cached);
    if (!checked) {
      checked = true;
      readChain("background", cached)
        .then((id) => {
          if (id.hash !== cached.hash || id.genesis !== cached.genesis) {
            forgetChain();
            save(chainKey, id);
            location.reload();
          } else changeSegments(id);
        })
        .catch(() => (checked = false));
    }
    return Promise.resolve();
  }
  initing ??= readChain(priority)
    .then((id) => {
      if (chain.genesis) return changeSegments(id);
      apply(id);
      save(chainKey, id);
    })
    .finally(() => (initing = null));
  return initing;
}

/**
 * Take over a round the gateway describes, without a request. On a first visit only this round's
 * boundaries are known then (chain.whole is false): enough for live data; initChain reads the rest
 * when a page needs an older round or the public API takes over.
 */
export function adoptRound(genesis: number, r: { number: number; start: number; validators: string[] }, hash = "") {
  const record: RoundRecord = { round: r.number, height: r.start, size: r.validators.length };
  const known = load<ChainId>(chainKey);
  const other = (g: number, h: string) => g !== genesis || (!!hash && !!h && h !== hash);
  if (chain.genesis ? other(chain.genesis, chainHash) : known?.genesis && other(known.genesis, known.hash)) {
    // the testnet was reset: nothing cached is of use
    forgetChain();
    if (chain.genesis) return location.reload();
  } else if (!chain.genesis && known?.segments?.length) apply(known);
  if (!chain.genesis || !matches(chain.segments, record)) {
    const segment: Segment = { round: r.number, height: r.start, size: record.size };
    const last = chain.segments.at(-1);
    // the round right after a known one: a milestone changed the size here
    const follows = !!last && roundOf(r.start - 1) === r.number - 1 && roundStart(r.number) === r.start && r.number > last.round && newestRound === r.number - 1;
    const segments = follows ? [...chain.segments, segment] : [segment];
    const whole = follows && chain.whole;
    const from = chain.genesis ? changedFrom(chain.segments, segments) : null;
    chain.genesis = genesis;
    chain.segments = segments;
    chain.activeDelegates = record.size;
    chain.whole = whole;
    if (whole) save(chainKey, { genesis, hash: chainHash, segments });
    if (from !== null) for (const fn of roundListeners) fn(from);
  }
  if (hash) chainHash = hash;
  newestRound = r.number;
  // replaces an order cached under the same number (another rotation, or the chain before a reset)
  orderCache.set(r.number, Promise.resolve(r.validators));
  remember([[r.number, r.validators]]);
}
/** the last round adoptRound took over */
let newestRound = 0;
/** The round's order is here already: roundOrder needs no request. */
export const hasRoundOrder = (round: number) => orderCache.has(round);

const orderCache = new Map<number, Promise<string[]>>();
const storeKey = `${STORE}:rounds`;
const KEEP_ROUNDS = 250;

function remember(rounds: [number, string[]][]) {
  const all = load<Record<string, string[]>>(storeKey) ?? {};
  for (const [round, list] of rounds) {
    if (!orderCache.has(round)) orderCache.set(round, Promise.resolve(list));
    all[round] = list;
  }
  const keys = Object.keys(all).map(Number).sort((a, b) => b - a);
  for (const k of keys.slice(KEEP_ROUNDS)) delete all[k];
  save(storeKey, all);
}

/**
 * Validators of `round` in the API's proposal order (addresses). Immutable once the round exists,
 * so cached (memory + localStorage for the last 250 rounds). `latest` (the newest round there is)
 * lets a miss fetch the whole /rounds page around it: 100 rounds per request instead of one.
 */
export function roundOrder(round: number, priority: Priority = "interactive", latest = 0): Promise<string[]> {
  const hit = orderCache.get(round);
  if (hit) return hit;
  const stored = load<Record<string, string[]>>(storeKey)?.[round];
  if (stored) {
    const p = Promise.resolve(stored);
    orderCache.set(round, p);
    return p;
  }
  const one = async () => {
    const { data } = await get(`/rounds/${round}`, priority);
    const list = (data?.validators ?? []) as string[];
    if (!list.length) throw new Error(`Round ${round} is not available yet`);
    // another size or first block than expected: a milestone changed the round size
    if (!matches(chain.segments, toRecord(data))) await checkRounds(priority);
    return list;
  };
  const p = (async () => {
    if (latest > round + 1) {
      // newest first, 100 per page
      const page = Math.floor((latest - round) / 100) + 1;
      const body = await get(`/rounds?limit=100&page=${page}`, priority);
      const rows = (body.data ?? []) as { round: string; validators: string[] }[];
      remember(rows.filter((r) => r.validators?.length).map((r) => [Number(r.round), r.validators]));
      const found = rows.find((r) => Number(r.round) === round);
      if (found) return found.validators;
    }
    const list = await one();
    remember([[round, list]]);
    return list;
  })();
  p.catch(() => orderCache.delete(round));
  orderCache.set(round, p);
  return p;
}

/**
 * Round and proposer math for Mainsail (ARK's BFT chain), matching the node
 * (ArkEcosystem/mainsail: blockchain-utils round-calculator + proposer-calculator, validator-set):
 *
 * - A round is `roundValidators` (R: 51 on the rc.10 testnet, read from /node/configuration)
 *   BLOCKS. Round 1 starts at the block after genesis, so round(height) = floor((height - genesis
 *   - 1) / R) + 1. The testnet's genesis is the ARK devnet snapshot it started from, so it is read
 *   from the API (the first block).
 * - Each block number is decided by consensus rounds 0, 1, 2…; the proposer of consensus round r
 *   is roundValidators[(totalRound + r) % R], where totalRound grows by (commit round + 1) with
 *   every block. A block's `round` is the consensus round it was proposed in, so `round` > 0
 *   means the proposers of rounds 0…round-1 missed (the node's own ProposerReporter counts misses
 *   the same way).
 * - The API stores each round's validators in proposal order (`/rounds/{n}`). Some stored rounds
 *   start at another point of the rotation, so the order is calibrated from real proposers
 *   (roundview.ts) instead of trusted as is.
 * - The testnet gets hard-reset (rc.10 on 2026-12-15: new genesis, 53 → 51 validators). The
 *   chain is remembered by its genesis block hash; when that changes, every cached thing from the
 *   old chain (rounds, validators, missed scan) is dropped and the page reloads.
 */
import type { Priority } from "./api";
import { get } from "./api";
import { load, save } from "./storage";
import { STORE } from "./site";

/** Mainsail testnet constants (/node/configuration: blockTime 8000, roundValidators 51 since rc.10). */
export const chain = {
  blocktime: 8,
  /** validators per round (set by initChain) */
  activeDelegates: 51,
  /** height of the genesis block (set by initChain) */
  genesis: 0,
} as const as { blocktime: number; activeDelegates: number; genesis: number };

export const roundOf = (height: number) => Math.floor((height - chain.genesis - 1) / chain.activeDelegates) + 1;
export const roundStart = (round: number) => chain.genesis + 1 + (round - 1) * chain.activeDelegates;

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
type ChainId = { genesis: number; hash: string; rounds: number };

/** Drop everything cached for this explorer (another chain's rounds, validators, scans). */
function forgetChain() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(`${STORE}:`)) localStorage.removeItem(k);
  } catch {}
}

// Before anything reads a cache: caches written before the chain was recorded (rc.9 and earlier)
// belong to an older chain.
if (!load<ChainId>(chainKey)) forgetChain();

async function readChain(priority: Priority): Promise<ChainId> {
  const [first, config] = await Promise.all([get("/blocks?limit=1&orderBy=number:asc", priority), get("/node/configuration", priority)]);
  const b = Array.isArray(first.data) ? first.data[0] : first.data;
  const genesis = Number(b?.number);
  const rounds = Number(config.data?.constants?.roundValidators);
  if (!genesis || !b?.hash || !rounds) throw new Error("Could not read the chain");
  return { genesis, hash: String(b.hash), rounds };
}

function apply(id: ChainId) {
  chain.genesis = id.genesis;
  chain.activeDelegates = id.rounds;
}

let initing: Promise<void> | null = null;
let checked = false;
/**
 * Read the genesis block and round size. Cached, so the page starts at once; the cached chain is
 * then checked in the background, and a reset testnet (another genesis) clears the caches and
 * reloads the page.
 */
export function initChain(priority: Priority = "interactive"): Promise<void> {
  if (chain.genesis) return Promise.resolve();
  const cached = load<ChainId>(chainKey);
  if (cached?.genesis && cached.rounds) {
    apply(cached);
    if (!checked) {
      checked = true;
      readChain("background")
        .then((id) => {
          if (id.hash !== cached.hash || id.genesis !== cached.genesis) {
            forgetChain();
            save(chainKey, id);
            location.reload();
          } else if (id.rounds !== cached.rounds) {
            // a milestone changed the round size: keep the chain, recompute rounds on reload
            save(chainKey, id);
            location.reload();
          }
        })
        .catch(() => (checked = false));
    }
    return Promise.resolve();
  }
  initing ??= readChain(priority)
    .then((id) => {
      apply(id);
      save(chainKey, id);
    })
    .finally(() => (initing = null));
  return initing;
}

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
  const one = () =>
    get(`/rounds/${round}`, priority).then((body) => {
      const list = (body.data?.validators ?? []) as string[];
      if (list.length !== chain.activeDelegates) throw new Error(`Round ${round} is not available yet`);
      return list;
    });
  const p = (async () => {
    if (latest > round + 1) {
      // newest first, 100 per page
      const page = Math.floor((latest - round) / 100) + 1;
      const body = await get(`/rounds?limit=100&page=${page}`, priority);
      const rows = (body.data ?? []) as { round: string; validators: string[] }[];
      remember(rows.filter((r) => r.validators?.length === chain.activeDelegates).map((r) => [Number(r.round), r.validators]));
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

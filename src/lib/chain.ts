/**
 * Slots, rounds and the forging order of IceRoot (heartwood-core docs/spec/blocks.md "Rounds and
 * the forging order", docs/finality.md section 3.2). The testnet counts its rounds by slot:
 *
 * - slot(t) = ⌊(t − epoch) / blockTime⌋; a block's timestamp is the start of its slot;
 * - a round is N = 53 consecutive slots: round(s) = 1 + ⌊s / N⌋ (genesis is slot 0 of round 1);
 * - the producer of slot s is order[s mod N], where the order is a Durstenfeld shuffle of the
 *   round's seated validators (in rank order) drawn from SHA-256 of the round number;
 * - every seated validator has exactly one slot per round; an empty slot is a missed slot and is
 *   never filled.
 *
 * So the whole round is known from its seated list: one /round/validators call per round (about 7
 * minutes), and the next round's order can even be drawn before its first block from the current
 * seated list (votes rarely change the seats; the first block of the round confirms it).
 */
import type { Priority } from "./api";
import { relay } from "./api";
import { sha256 } from "./sha256";

/** Testnet constants (/network/configuration: epoch 2026-12-11T18:00:00Z, blockTime 8, activeValidators 53). */
export const chain = {
  blocktime: 8,
  activeDelegates: 53,
  epochMs: Date.UTC(2026, 11, 11, 18, 0, 0),
  /** reward tiers by seated rank (10 + 11 + 11 + 11 + 10 seats), base units; set from the configuration */
  rewardTiers: ["0", "0", "0", "0", "0"] as string[],
  /** height from which the next milestone applies (rewards start), 0 when none is announced */
  nextMilestone: 32437,
  /** an election check runs at the start of every round that is a multiple of this (/finality/configuration) */
  electionCheckRounds: 24,
  /** seats one election check swaps */
  seatsPerChange: 1,
  /** the latest round seen opening with an election check (/finality/election), 0 until one is */
  lastCheckRound: 0,
  /** the newest final height, and how many blocks it was behind the tip (read at every round start) */
  finalized: 0,
  finalityLag: 0,
};

/**
 * The first round at or after `round` that opens with an election check: every
 * `electionCheckRounds` rounds, counted from round 0, or from the latest check seen when that one
 * is off that count (the interval changed: rules from a milestone may count from there).
 */
export function nextCheckRound(round: number): number {
  const n = chain.electionCheckRounds;
  const a = chain.lastCheckRound;
  if (a && a % n !== 0) return a >= round ? a : a + Math.ceil((round - a) / n) * n;
  return Math.ceil(round / n) * n;
}
/** The latest round at or before `round` that opened (or opens) with an election check. */
export const lastCheckRoundOf = (round: number) => {
  const c = nextCheckRound(round);
  return c === round ? c : c - chain.electionCheckRounds;
};

/**
 * The election rules, the latest check and finality, read at every round start (three small relay reads), so a
 * change of the interval (e.g. from 24 rounds to 3) shows from the next round on. Returns the check of
 * the running round.
 */
export async function refreshElection() {
  const [f, e, s] = await Promise.all([
    relay("/finality/configuration", {}, "background"),
    relay("/finality/election", {}, "background"),
    relay("/finality/status", {}, "background").catch(() => null), // without it: the usual two rounds
  ]);
  if (s?.finalized_height) {
    chain.finalized = Number(s.finalized_height);
    chain.finalityLag = Number(s.window_lag ?? 0);
  }
  if (f.election_check_rounds) chain.electionCheckRounds = Number(f.election_check_rounds);
  if (f.seats_per_change) chain.seatsPerChange = Number(f.seats_per_change);
  if (e.checked && e.round) chain.lastCheckRound = Math.max(chain.lastCheckRound, Number(e.round));
  return e as ElectionCheck;
}

/** A swap recorded by the block that opened a check round (addresses). */
export interface SeatChange {
  election_height: number;
  entering: string;
  leaving: string;
}
export interface ElectionCheck {
  round: number;
  checked?: boolean;
  change?: SeatChange | null;
}
/**
 * Rounds from a check to its swap's seat. The swap applies at the first round start after the check's
 * block is final. Finality takes about 71 to 108 blocks, so that is normally two rounds; more only
 * while finality runs later than that.
 */
export function swapRounds(): number {
  return chain.finalityLag <= 108 ? Math.max(2, Math.ceil(72 / chain.activeDelegates)) : Math.ceil((chain.finalityLag + 1) / chain.activeDelegates);
}
/** The round a recorded swap is expected to apply at; `next` = the first round start still ahead. */
export function swapRound(check: number, height: number, next: number): number {
  return chain.finalized >= height ? next : Math.max(next, check + swapRounds());
}

export const slotMs = (slot: number) => chain.epochMs + slot * chain.blocktime * 1000;
/** Slot of a time (ms); fractional when `exact` (to place "now" inside a slot). */
export const slotOf = (ms: number, exact = false) => {
  const s = (ms - chain.epochMs) / (chain.blocktime * 1000);
  return exact ? s : Math.floor(s);
};
export const roundOfSlot = (slot: number) => 1 + Math.floor(slot / chain.activeDelegates);
export const roundFirstSlot = (round: number) => (round - 1) * chain.activeDelegates;

/** The reward tier of a seated rank (1-based): ranks 1-10, 11-21, 22-32, 33-43, 44-53. */
export function tierOf(rank: number): number {
  if (rank <= 10) return 0;
  if (rank <= 21) return 1;
  if (rank <= 32) return 2;
  if (rank <= 43) return 3;
  return 4;
}
export const rewardOfRank = (rank: number) => BigInt(chain.rewardTiers[tierOf(rank)] ?? "0");

/**
 * The forging order of `round`: `seated` (in rank order, rank 1 first) shuffled by the stream
 * SHA-256(round), SHA-256(that), … read as little-endian u32 words, with rejection sampling.
 */
export function forgingOrder<T>(round: number, seated: T[]): T[] {
  const out = [...seated];
  let block = sha256(new TextEncoder().encode(String(round)));
  let pos = 0;
  const word = () => {
    if (pos === 32) {
      block = sha256(block);
      pos = 0;
    }
    const w = (block[pos] | (block[pos + 1] << 8) | (block[pos + 2] << 16) | (block[pos + 3] << 24)) >>> 0;
    pos += 4;
    return w;
  };
  const draw = (b: number) => {
    const limit = 2 ** 32 - (2 ** 32 % b);
    for (;;) {
      const r = word();
      if (r < limit) return r % b;
    }
  };
  for (let i = out.length - 1; i >= 1; i--) {
    const j = draw(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** A seated validator of a round, as /round/validators lists it. */
export interface Seat {
  rank: number;
  name: string;
  address: string;
  /** vote weight at the round's start (base units) */
  votes: string;
  /** the relay's ranking_rank: still counts validators resigned for not forging, so not used for ranks */
  voteRank?: number;
}

/** A round: its seated validators by rank, and the forging order (addresses by slot index). */
export interface RoundOrder {
  round: number;
  seats: Seat[];
  /** order[i] produces slot firstSlot + i */
  order: string[];
  /** height of the block that opened the round (0 while none did) */
  firstHeight: number;
  /** true when read from the relay, false when drawn ahead from the previous round's seats */
  confirmed: boolean;
}

const cache = new Map<number, RoundOrder>();

/** Round order from seats in rank order (drawn locally). */
export function orderFromSeats(round: number, seats: Seat[], confirmed: boolean, firstHeight = 0): RoundOrder {
  const r: RoundOrder = { round, seats, order: forgingOrder(round, seats).map((s) => s.address), firstHeight, confirmed };
  return r;
}

/**
 * The relay's current round: its seats in rank order. The relay holds the current round only;
 * the forging_position it reports is checked against the local shuffle (a mismatch means the
 * shuffle rules changed: the relay's order is used then).
 */
export async function currentRound(priority: Priority = "live"): Promise<RoundOrder> {
  const r = await relay("/round/validators", {}, priority);
  const seats: Seat[] = ((r.validators ?? []) as any[])
    .map((v) => ({ rank: Number(v.rank), name: String(v.name), address: String(v.address), votes: String(v.vote_weight ?? "0"), voteRank: Number(v.ranking_rank) || undefined, pos: Number(v.forging_position) }))
    .sort((a, b) => a.rank - b.rank);
  const round = Number(r.round);
  const ro = orderFromSeats(round, seats, true, Number(r.first_height ?? 0));
  const relayOrder: string[] = [];
  for (const s of seats as (Seat & { pos: number })[]) relayOrder[s.pos] = s.address;
  if (relayOrder.length === ro.order.length && relayOrder.some((a, i) => a !== ro.order[i])) {
    console.warn(`Round ${round}: the local shuffle differs from the relay's order; using the relay's`);
    ro.order = relayOrder;
  }
  cache.set(round, ro);
  for (const k of cache.keys()) if (k < round - 3) cache.delete(k);
  return ro;
}

export const cachedRound = (round: number) => cache.get(round);
export function rememberRound(r: RoundOrder) {
  const old = cache.get(r.round);
  if (!old || !old.confirmed || r.confirmed) cache.set(r.round, r);
}

/** Read the reward tiers and the next milestone from /network/configuration (once per visit). */
export async function loadConfiguration(priority: Priority = "background") {
  const [c, f] = await Promise.all([
    relay("/network/configuration", {}, priority),
    relay("/finality/configuration", {}, priority).catch(() => ({})),
  ]);
  if (f.election_check_rounds) chain.electionCheckRounds = Number(f.election_check_rounds);
  if (f.seats_per_change) chain.seatsPerChange = Number(f.seats_per_change);
  const m = c.milestone ?? {};
  if (Array.isArray(m["reward.tiers"]) && m["reward.tiers"].length === 5) chain.rewardTiers = m["reward.tiers"].map(String);
  if (m.blockTime) chain.blocktime = Number(m.blockTime);
  if (m.activeValidators) chain.activeDelegates = Number(m.activeValidators);
  if (c.epoch_unix) chain.epochMs = Number(c.epoch_unix) * 1000;
  chain.nextMilestone = Number(c.next_milestone?.height ?? 0);
}

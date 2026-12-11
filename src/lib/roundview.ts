/**
 * Who forges which slot of a round, and how each slot went. Pure functions (no state, no I/O).
 *
 * IceRoot rounds are counted by slot (chain.ts): round r is the 53 slots from (r − 1) × 53, the
 * validator at order[i] owns slot firstSlot + i, and every seated validator has exactly one slot.
 * A slot without a block stays empty (missed); nobody gets a second turn, so a round never runs
 * long and the Forging View always has 53 rows, one per slot, in time order.
 */
export type TurnStatus =
  | { kind: "forged"; height: number; blocks: number }
  | { kind: "missed"; misses: number }
  | { kind: "forging"; turn: number }
  | { kind: "late"; turn: number }
  | { kind: "pending"; slot: number; next: boolean; turn: number };

export interface RoundInfo {
  number: number;
  /** first slot of the round */
  firstSlot: number;
  /** order[i] (an address) forges slot firstSlot + i */
  order: string[];
  /** blocks of this round by slot (publicKey holds the producer's address) */
  forged: Record<number, { height: number; id: string; publicKey: string }>;
  count: number;
  /** slot of the round's latest block (firstSlot − 1 before the first one) */
  tipSlot: number;
  /** height of the block that opened the round (0 while none did) */
  startHeight: number;
  /** the order was read from the relay (false: drawn ahead from the previous round's seats) */
  confirmed: boolean;
}

export function emptyRound(number: number, firstSlot: number, order: string[], confirmed: boolean): RoundInfo {
  return { number, firstSlot, order: [...order], forged: {}, count: 0, tipSlot: firstSlot - 1, startHeight: 0, confirmed };
}

/** Add one of the round's blocks (any order). */
export function addBlock(r: RoundInfo, b: { height: number; id: string; slot: number; producer: string }) {
  if (b.slot < r.firstSlot || b.slot >= r.firstSlot + r.order.length || r.forged[b.slot]) return;
  r.forged[b.slot] = { height: b.height, id: b.id, publicKey: b.producer };
  r.count++;
  if (b.slot > r.tipSlot) r.tipSlot = b.slot;
  if (!r.startHeight || b.height < r.startHeight) r.startHeight = b.height;
}

export const cloneRound = (r: RoundInfo): RoundInfo => ({ ...r, order: [...r.order], forged: { ...r.forged } });

/**
 * A slot's block is due from its start; it shows up over the event stream a moment later. A slot
 * counts as late from its end until `graceMs` after it, then missed (no block can come for it
 * after that: the next slot's producer has moved on).
 */
export const LATE_GRACE_MS = 3000;

/**
 * Status of slot `s`. `now` is the current slot with its fraction (chain.slotOf(t, true)), `tip`
 * the newest block's slot on the chain (a later block proves the slot was passed).
 */
export function slotStatus(r: RoundInfo, s: number, now: number, tip: number, blockMs: number): TurnStatus {
  const f = r.forged[s];
  if (f) return { kind: "forged", height: f.height, blocks: 1 };
  if (s < tip) return { kind: "missed", misses: 1 };
  const cur = Math.floor(now);
  if (s === cur) return { kind: "forging", turn: 1 };
  if (s < cur) return (now - (s + 1)) * blockMs < LATE_GRACE_MS ? { kind: "late", turn: 1 } : { kind: "missed", misses: 1 };
  return { kind: "pending", slot: s, next: s === cur + 1, turn: 1 };
}

/** Forging View: the round's 53 slots in time order. */
export function roundSlots(r: RoundInfo, now: number, tip: number, blockMs: number) {
  return r.order.map((pk, i) => {
    const slot = r.firstSlot + i;
    return { slot, pk, turn: 1, st: slotStatus(r, slot, now, tip, blockMs) };
  });
}

/** Rank View: each validator's one slot of the round. */
export function validatorStatus(r: RoundInfo, now: number, tip: number, blockMs: number): Map<string, TurnStatus> {
  const out = new Map<string, TurnStatus>();
  for (const { pk, st } of roundSlots(r, now, tip, blockMs)) out.set(pk, st);
  return out;
}

/** The producer of slot `slot` if it lies in this round. */
export function forgerOf(r: RoundInfo, slot: number): string | undefined {
  const i = Math.floor(slot) - r.firstSlot;
  return i >= 0 && i < r.order.length ? r.order[i] : undefined;
}

/**
 * Forging health from the slots of a validator's current streak of missed slots (since its last
 * block), ascending:
 * - forging: produced a block in its last slot;
 * - missed: missed its last slot (a restart or a network hiccup costs one slot);
 * - dead ("not-forging"): 2 missed slots in a row at least half a round apart, or 3+.
 * A validator's slots are normally a round (53 slots) apart, but the shuffle can put its slots of
 * two rounds back to back (last slot of one round, first of the next): two misses that close prove
 * little, so they stay "missed" until the span (or a third miss) shows real downtime.
 */
export function healthFromStreak(streak: number[], n: number): "forging" | "missed" | "not-forging" {
  if (streak.length === 0) return "forging";
  if (streak.length >= 3) return "not-forging";
  if (streak.length === 2 && streak[1] - streak[0] >= Math.ceil(n / 2)) return "not-forging";
  return "missed";
}

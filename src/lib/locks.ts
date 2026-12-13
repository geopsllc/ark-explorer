/**
 * Time locks and hash locks (Seedbed). The indexer's /lock/list (not in /network/options) lists
 * them with every field, filtered by state (open, claimed, refunded), kind (time-lock, htlc),
 * sender, recipient and asset_id; the relay's /lock reads one.
 */
import { indexer, notFound, relay, type Priority } from "./api";
import { slotMs } from "./chain";
import type { LockRow } from "./types";

export function mapLock(l: any): LockRow {
  const closed = l.closed && typeof l.closed === "object" ? l.closed : null;
  return {
    id: String(l.lock_id),
    kind: String(l.kind ?? "lock"),
    assetId: String(l.currency?.metadata?.asset_id ?? ""),
    symbol: String(l.currency?.symbol ?? "?"),
    decimals: Number(l.currency?.decimals ?? 0),
    amount: String(l.amount ?? "0"),
    sender: String(l.sender ?? ""),
    recipient: String(l.recipient ?? ""),
    claimable: !!l.claimable_now,
    state: l.state ?? undefined,
    unlockSlot: l.unlock_slot ?? undefined,
    expiryHeight: l.expiry_height ?? l.expiry ?? undefined,
    hashLock: l.hash_lock ?? undefined,
    secret: l.secret ?? undefined,
    createdTx: l.created?.transaction_identifier?.hash,
    createdHeight: l.created?.height,
    closedTx: closed?.transaction_identifier?.hash,
    closedHeight: closed?.height,
  };
}

export interface LockFilter {
  state?: "open" | "claimed" | "refunded";
  kind?: "time-lock" | "htlc";
  sender?: string;
  recipient?: string;
  asset_id?: string;
}

/** One page of locks, newest first as the indexer gives them. */
export async function listLocks(filter: LockFilter, offset: number, limit: number, priority: Priority = "interactive", signal?: AbortSignal) {
  const r = await indexer("/lock/list", { ...filter, offset, limit }, priority, signal);
  return { locks: ((r.locks ?? []) as any[]).map(mapLock), total: Number(r.total_count ?? 0) };
}

/** One lock by id (null when the chain has none). */
export async function getLock(id: string, signal?: AbortSignal): Promise<LockRow | null> {
  try {
    const r = await relay("/lock", { lock_id: id }, "interactive", signal);
    return r.lock ? mapLock(r.lock) : null;
  } catch (e: any) {
    if (notFound(e) || e?.status === 400) return null;
    throw e;
  }
}

export const lockKindText = (k: string) => (k === "time-lock" ? "Time lock" : k === "htlc" || k === "hash-lock" ? "Hash lock" : k);

/** Unlock time of a time lock (ms), if it has one. */
export const unlockMs = (l: LockRow) => (l.unlockSlot !== undefined ? slotMs(l.unlockSlot) : 0);

/** Can the recipient take it now: a time lock past its slot (a hash lock needs the secret). */
export function claimableNow(l: LockRow, nowMs: number): boolean {
  if (l.state && l.state !== "open") return false;
  if (l.claimable) return true;
  return l.kind === "time-lock" && l.unlockSlot !== undefined && slotMs(l.unlockSlot) <= nowMs;
}


/**
 * Who opened a lock, for the transactions that close one. A claim is signed by the lock's
 * recipient and names only the lock id, so its real source comes from the lock itself (one relay
 * /lock call per lock, kept for the session: a lock's sender never changes).
 */
import { getLock } from "./locks";
import type { LockRow, Transaction } from "./types";

const cache = $state<Record<string, LockRow | null>>({});
const asked = new Set<string>();

/** The lock, once loaded (undefined while loading, null when the chain has none). */
export function cachedLock(id: string): LockRow | null | undefined {
  if (!asked.has(id)) {
    asked.add(id);
    getLock(id).then(
      (x) => (cache[id] = x),
      () => (cache[id] = null),
    );
  }
  return cache[id];
}

const CLAIMS = new Set(["TIME_LOCK_CLAIM", "HTLC_CLAIM"]);

/** A claim: the signer receives what someone else locked. */
export const isClaim = (t: Transaction) => CLAIMS.has(t.typeName);

/** The locks a claim closes (from its operations, else its body). */
function claimLockIds(t: Transaction): string[] {
  const b = t.body ?? {};
  const ids = [...t.ops.map((o) => o.lockId), ...((b.lock_ids ?? []) as unknown[]), b.lock_id];
  return [...new Set(ids.filter((x): x is string => typeof x === "string" && x !== ""))];
}

/**
 * Who locked what a claim takes: the senders of its locks (undefined while any is loading; empty
 * when none could be read).
 */
export function claimSources(t: Transaction): string[] | undefined {
  const ids = claimLockIds(t).slice(0, 20);
  const locks = ids.map(cachedLock);
  if (locks.some((l) => l === undefined)) return undefined;
  return [...new Set(locks.filter((l): l is LockRow => !!l && !!l.sender).map((l) => l.sender))];
}

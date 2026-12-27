/**
 * What a revoke takes back. The network resigns a validator that stops forging without any
 * transaction, so a revoke whose validator has no resignation of its own just before it takes back
 * an automatic one. Read from the list of resignation transactions (100 per request, newest first,
 * kept for the session), once a revoke is on screen or the resignations are opened.
 */
import { indexer } from "./api";
import type { Transaction } from "./types";

type Origin = "auto" | "own" | "unknown";
interface Row {
  id: string;
  sender: string;
  kind: string;
  height: number;
  position: number;
}
const PAGE = 100;
/** Requests at most for one reading; an older revoke is then just a revoke. */
const MAX_PAGES = 5;

const origins = $state<Record<string, Origin>>({});
const waiting = new Map<string, Row>();
let rows: Row[] = [];
/** the list is read up to this height, and down to its start (`complete`) */
let upTo = 0;
let complete = false;
let reading = false;

const older = (a: Row, b: Row) => a.height < b.height || (a.height === b.height && a.position < b.position);

/** The validator's resignation or revoke just before this one (undefined: none among the rows read). */
const before = (r: Row) => rows.find((x) => x.sender === r.sender && x.id !== r.id && older(x, r));

/** Answers what the rows read so far can; true when nothing is left open. */
function settle(): boolean {
  for (const [id, r] of waiting) {
    if (r.height !== Infinity && r.height > upTo) continue;
    const b = before(r);
    if (!b && !complete) continue;
    origins[id] = b && b.kind !== "revoke" ? "own" : "auto";
    waiting.delete(id);
  }
  return !waiting.size;
}

async function read(ahead = false) {
  if (reading) return;
  reading = true;
  try {
    await Promise.resolve(); // the other revokes on screen ask in the same moment
    const known = new Set(rows.map((r) => r.id));
    const fresh: Row[] = [];
    let tip = 0;
    for (let p = 0; p < MAX_PAGES && ((ahead && !p) || (waiting.size && !(upTo && settle()))); p++) {
      const r = await indexer("/search/transactions", { type: "VALIDATOR_RESIGN", offset: p * PAGE, limit: PAGE }, "interactive");
      const got = ((r.transactions ?? []) as any[]).map((e): Row => {
        const m = e.transaction.metadata ?? {};
        return { id: e.transaction.transaction_identifier.hash, sender: String(m.sender), kind: String(m.body?.kind ?? ""), height: Number(e.block_identifier.index), position: Number(m.position ?? 0) };
      });
      tip ||= Number(r.block_identifier?.index ?? got[0]?.height ?? 0);
      for (const x of got) if (!known.has(x.id)) known.add(x.id), fresh.push(x);
      rows = [...rows, ...fresh.splice(0)].sort((a, b) => (older(a, b) ? 1 : -1));
      if (got.length < PAGE) complete = true;
      upTo = Math.max(upTo, tip);
    }
  } catch {
    /* they stay plain revokes */
  } finally {
    settle();
    for (const id of waiting.keys()) origins[id] = "unknown";
    waiting.clear();
    reading = false;
  }
}

/** Reads the list while the page's own rows load, so the labels come with them. */
export function readAhead() {
  if (!upTo) void read(true);
}

/** What this revoke takes back (undefined while it is looked up). */
export function revokedOrigin(t: Transaction): Origin | undefined {
  if (!origins[t.id] && !waiting.has(t.id)) {
    waiting.set(t.id, { id: t.id, sender: t.sender, kind: "revoke", height: t.height ?? Infinity, position: t.position ?? 0 });
    void read();
  }
  return origins[t.id];
}

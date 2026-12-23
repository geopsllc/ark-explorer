/**
 * Every API request goes through here. The IceRoot API is Mesh (Rosetta) style: every call is a
 * POST with a JSON body that names the network. Two services sit behind one edge:
 *
 * - the relay (PRIMARY_API): live state: validators, the current round, accounts, names;
 * - the indexer (INDEXER_API): history: blocks, transactions, votes, missed slots, and the block
 *   event stream (live.svelte.ts), which is what keeps the explorer live without polling.
 *
 * Limits (heartwood-core docs/spec/api.md section 8, indexer.md section 4): the edge limits each
 * client over a 60 s window (HTTP 429 with `retry_after_seconds`), and the indexer serves at most 3
 * requests in flight per client (one more is answered 503 `unavailable`, retriable), the relay 8.
 * Both serve a client one "heavy" read at a time (names, holders, measurements, searches without a
 * key field; asset lists, voters), and the indexer has two permits for the whole server, so it can
 * also answer 503 while others run them.
 *
 * So requests are queued per service (at most MAX_IN_FLIGHT at once, the user's first), counted in
 * a sliding 60 s window, and each priority stops at its own share of the budget. After a 429 the
 * service is paused for the time the edge asks.
 *
 * Priorities:
 * - interactive (what the user is looking at): 10 s timeout, retried on 503/500 and network errors;
 * - live (round order at a round change): 4 s timeout, one retry;
 * - background (directory, catch-up): 8 s timeout, retried on 503 only;
 * - bulk (the 24 h missed-slot list): like background, with a smaller share of the budget.
 */
import { INDEXER_API, MAX_IN_FLIGHT, NETWORK_ID, PRIMARY_API, REQUEST_BUDGET } from "./site";

export type Priority = "interactive" | "live" | "background" | "bulk";

export class ApiError extends Error {
  constructor(
    message: string,
    public status?: number,
    /** the API's error name, e.g. "block_not_found" */
    public code?: string,
  ) {
    super(message);
  }
}

export class RateLimitError extends ApiError {
  constructor(public seconds: number) {
    super(`The API rate limit was reached. Retrying in ${Math.max(1, Math.ceil(seconds))}s…`, 429, "rate_limited");
  }
}

/** True for the API's "no such thing" answers (any *_not_found). */
export const notFound = (e: unknown) => e instanceof ApiError && (e.status === 404 || /not_found$/.test(e.code ?? ""));

const TIMEOUT: Record<Priority, number> = { interactive: 10_000, live: 4_000, background: 8_000, bulk: 8_000 };
/** Retry waits (ms) for retriable answers (503 unavailable, 500) and network errors. */
const RETRY: Record<Priority, number[]> = {
  interactive: [400, 1200, 2500],
  live: [600],
  background: [1500, 4000],
  bulk: [2000, 5000],
};
/** Share of the per-minute budget each priority may use (the rest stays free for higher ones). */
const SHARE: Record<Priority, number> = { interactive: 1, live: 0.9, background: 0.75, bulk: 0.5 };
const RANK: Record<Priority, number> = { interactive: 0, live: 1, background: 2, bulk: 3 };
const MAX_SILENT_WAIT_MS = 3000;
const WINDOW_MS = 60_000;

/** One service behind the edge: its own queue of requests in flight. */
interface Queue {
  inFlight: number;
  waiting: { rank: number; go: () => void }[];
}
interface Service extends Queue {
  base: string;
  /**
   * Heavy reads hold the client's ONE heavy-read permit on their service (a second one at the same
   * time is answered 503), so they wait for each other here instead.
   */
  heavy: Queue;
  isHeavy: (path: string, body: Record<string, unknown>) => boolean;
}
const queue = (): Queue => ({ inFlight: 0, waiting: [] });
const relaySvc: Service = { base: PRIMARY_API, ...queue(), heavy: queue(), isHeavy: (path) => RELAY_HEAVY.has(path) };
const indexerSvc: Service = { base: INDEXER_API, ...queue(), heavy: queue(), isHeavy: indexerHeavy };
const HEAVY_GAP_MS = 250;
/** api.md section 1 "Limits" */
const RELAY_HEAVY = new Set(["/account/all-balances", "/asset", "/asset/list", "/account/locks", "/validator/voters", "/finality/evidence", "/finality/proof"]);
/** indexer.md "Heavy reads": these always, */
const HEAVY_ALWAYS = new Set(["/name/list", "/validator/snapshot", "/validator/sharing", "/validator/funding", "/validator/reliability", "/asset/holders"]);
/** these from this offset on, */
const DEEP = 1000;
const HEAVY_DEEP = new Set(["/asset/transactions", "/lock/list", "/swap/list", "/finality/rounds", "/validator/penalties", "/validator/rounds", "/account/received"]);
/** and searches without one of their key fields, deep, or with `or`. */
const KEY_FIELDS: Record<string, string[]> = {
  "/search/transactions": ["transaction_identifier", "account_identifier", "address", "sender", "recipient", "memo"],
  "/search/blocks": ["validator_identifier"],
  "/search/missed-slots": ["validator_identifier"],
  "/search/votes": ["voter", "validator_identifier"],
};
function indexerHeavy(path: string, body: Record<string, unknown>): boolean {
  if (HEAVY_ALWAYS.has(path)) return true;
  const deep = Number(body.offset ?? 0) >= DEEP;
  if (HEAVY_DEEP.has(path)) return deep;
  const keys = KEY_FIELDS[path];
  if (!keys) return false;
  return !keys.some((k) => body[k] !== undefined) || deep || body.operator === "or";
}

/** The edge counts requests per client, whichever service they go to. */
const started: number[] = [];
let pausedUntil = 0;

export const stats = { requests: 0, last429: 0, byRoute: {} as Record<string, number> };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function budgetWait(priority: Priority, now: number): number {
  while (started.length && now - started[0] >= WINDOW_MS) started.shift();
  if (now < pausedUntil) return pausedUntil - now;
  const limit = Math.floor(REQUEST_BUDGET * SHARE[priority]);
  if (started.length < limit) return 0;
  return started[started.length - limit] + WINDOW_MS - now + 5;
}

async function acquireBudget(priority: Priority) {
  for (;;) {
    const wait = budgetWait(priority, Date.now());
    if (wait === 0) break;
    if (priority === "interactive" && wait > MAX_SILENT_WAIT_MS) throw new RateLimitError(wait / 1000);
    await sleep(Math.min(wait, 1000));
  }
  started.push(Date.now());
}

/** A place among the service's MAX_IN_FLIGHT requests; higher priorities are served first. */
function acquireSlot(s: Queue, priority: Priority, max = MAX_IN_FLIGHT): Promise<void> {
  if (s.inFlight < max) {
    s.inFlight++;
    return Promise.resolve();
  }
  return new Promise((go) => {
    const rank = RANK[priority];
    const i = s.waiting.findIndex((w) => w.rank > rank);
    const entry = { rank, go: () => (s.inFlight++, go()) };
    if (i < 0) s.waiting.push(entry);
    else s.waiting.splice(i, 0, entry);
  });
}
function releaseSlot(s: Queue) {
  s.inFlight--;
  s.waiting.shift()?.go();
}

async function once(s: Service, path: string, body: object, priority: Priority, signal?: AbortSignal): Promise<any> {
  const heavy = s.isHeavy(path, body as Record<string, unknown>);
  if (heavy) await acquireSlot(s.heavy, priority, 1);
  try {
    return await onceInSlot(s, path, body, priority, signal);
  } finally {
    // the permit is freed a moment after the answer: the next heavy read waits a little
    if (heavy) setTimeout(() => releaseSlot(s.heavy), HEAVY_GAP_MS);
  }
}

async function onceInSlot(s: Service, path: string, body: object, priority: Priority, signal?: AbortSignal): Promise<any> {
  await acquireSlot(s, priority);
  try {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    await acquireBudget(priority);
    stats.requests++;
    stats.byRoute[path] = (stats.byRoute[path] ?? 0) + 1;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT[priority]);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener("abort", onAbort);
    let res: Response;
    try {
      res = await fetch(s.base + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ network_identifier: NETWORK_ID, ...body }),
        signal: ctrl.signal,
        cache: "no-store",
      });
    } catch {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      throw new ApiError(ctrl.signal.aborted ? "The API did not answer in time" : "Network error");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      if (res.ok) throw new ApiError("Invalid response from the API", res.status);
    }
    if (res.status === 429 || data?.message === "rate_limited") {
      const secs = Number(data?.details?.retry_after_seconds ?? res.headers.get("retry-after") ?? 30) || 30;
      stats.last429 = Date.now();
      pausedUntil = Date.now() + secs * 1000;
      throw new RateLimitError(secs);
    }
    if (!res.ok) {
      const code: string | undefined = data?.message;
      const why = [code, data?.details?.refusal].filter(Boolean).join(": ").replace(/_/g, " ");
      // a retriable refusal (unavailable: the indexer was busy) is reported as 503 so it is retried
      throw new ApiError(`API error ${res.status}${why ? ": " + why : ""}`, data?.retriable ? 503 : res.status, code);
    }
    return data;
  } finally {
    releaseSlot(s);
  }
}

async function call(s: Service, path: string, body: object, priority: Priority, signal?: AbortSignal): Promise<any> {
  const plan = RETRY[priority];
  let tries = 0;
  let rate = 0;
  for (;;) {
    try {
      return await once(s, path, body, priority, signal);
    } catch (e: any) {
      if (e?.name === "AbortError") throw e;
      if (e instanceof RateLimitError) {
        if (priority === "interactive" && rate === 0 && e.seconds * 1000 <= MAX_SILENT_WAIT_MS) {
          rate++;
          await sleep(e.seconds * 1000 + 100);
          continue;
        }
        throw e;
      }
      const status: number | undefined = e?.status;
      const retriable = status === undefined ? priority !== "background" && priority !== "bulk" : status >= 500;
      if (!retriable || tries >= plan.length) throw e;
      await sleep(plan[tries++]);
    }
  }
}

/** 502/503/504: a gateway or backend that is down for the moment (pages retry these on a timer). */
export const isGatewayError = (e: any) => e instanceof ApiError && (e.status === 502 || e.status === 503 || e.status === 504);

/** POST to the relay (live state). */
export const relay = (path: string, body: object = {}, priority: Priority = "interactive", signal?: AbortSignal) =>
  call(relaySvc, path, body, priority, signal);

/** POST to the indexer (history). */
export const indexer = (path: string, body: object = {}, priority: Priority = "interactive", signal?: AbortSignal) =>
  call(indexerSvc, path, body, priority, signal);
/** One try, no retries (for polling: "not there yet" is an answer, not a failure). */
export const indexerOnce = (path: string, body: object = {}, priority: Priority = "interactive", signal?: AbortSignal) =>
  once(indexerSvc, path, body, priority, signal);

if (import.meta.env.DEV) (window as any).__apiStats = stats;

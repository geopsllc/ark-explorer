import { RateLimitError, isGatewayError } from "./api";

/**
 * Load data for a page: tracks loading/error, cancels on reload, and when the rate limit is hit
 * it waits and retries by itself (showing "Retrying in Ns…"). Gateway errors (502/503/504) that outlast
 * the quick retries in `get` are retried on a backing-off timer (5, 10, 20, 40 s, then every 60 s), and
 * data already on screen stays there meanwhile.
 */
const GATEWAY_BACKOFF = [5_000, 10_000, 20_000, 40_000, 60_000];
export function loader<T>(fn: (signal: AbortSignal) => Promise<T>) {
  const s = $state({ data: null as T | null, loading: true, error: "" });
  let ctrl: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let gatewayTries = 0;

  async function run(keep = false) {
    ctrl?.abort();
    if (retryTimer) clearTimeout(retryTimer);
    const c = (ctrl = new AbortController());
    s.loading = true;
    if (!keep) s.data = null;
    s.error = "";
    try {
      const d = await fn(c.signal);
      if (c.signal.aborted) return;
      s.data = d;
      gatewayTries = 0;
    } catch (e: any) {
      if (c.signal.aborted || e?.name === "AbortError") return;
      if (e instanceof RateLimitError) {
        s.error = e.message;
        retryTimer = setTimeout(() => run(keep), e.seconds * 1000 + 200);
      } else if (isGatewayError(e)) {
        const wait = GATEWAY_BACKOFF[Math.min(gatewayTries++, GATEWAY_BACKOFF.length - 1)];
        // keep what is on screen; only an empty page says why it is still empty
        if (s.data === null) s.error = `The API is having trouble (${e.status}). Retrying in ${wait / 1000}s…`;
        retryTimer = setTimeout(() => run(true), wait);
      } else {
        s.error = e?.message ?? String(e);
      }
    } finally {
      if (!c.signal.aborted) s.loading = false;
    }
  }

  return {
    get state() {
      return s;
    },
    run,
    destroy() {
      ctrl?.abort();
      if (retryTimer) clearTimeout(retryTimer);
    },
  };
}

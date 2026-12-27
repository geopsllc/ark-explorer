<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import Pager from "../components/Pager.svelte";
  import TxTable from "../components/TxTable.svelte";
  import { indexer } from "../lib/api";
  import { attachTimes } from "../lib/blocktimes";
  import { live, onGap, onNewBlocks } from "../lib/live.svelte";
  import { loader } from "../lib/loader.svelte";
  import { route, setQuery } from "../lib/router.svelte";
  import { formatInt } from "../lib/format";
  import { mapTx } from "../lib/ice";
  import { readAhead } from "../lib/resigns.svelte";
  import type { Transaction } from "../lib/types";

  const SIZE = 25;
  const page = $derived(Math.max(1, parseInt(route.query.page ?? "1", 10) || 1));

  // Type filters. The indexer's search takes one operation type, so most filters are one search
  // per page, like the unfiltered list (FEE: user transactions, not blocks' reward payouts).
  // Transfers and multipayments are both TRANSFER (a multipayment has several outputs): those
  // are read newest first, 100 per search (at most LOCAL_CAP rows), and split here: the page shows
  // what is found so far while the rest is read in the background. Rare types
  // (multisignatures, burns, locks, claims, authority and metadata changes) are left out.
  const LOCAL_CAP = 1000;
  type Filter = { key: string; label: string; type: string; local?: boolean; match: (t: Transaction) => boolean };
  const outputs = (t: Transaction) => (t.body?.outputs?.length as number | undefined) ?? 0;
  const of = (type: string) => (t: Transaction) => t.typeName === type;
  const FILTERS: Filter[] = [
    { key: "all", label: "All", type: "FEE", match: (t) => t.typeName !== "BLOCK" },
    { key: "transfers", label: "Transfers", type: "TRANSFER", local: true, match: (t) => t.typeName === "TRANSFER" && outputs(t) <= 1 },
    { key: "multipayments", label: "Multipayments", type: "TRANSFER", local: true, match: (t) => t.typeName === "TRANSFER" && outputs(t) > 1 },
    { key: "votes", label: "Votes", type: "VOTE", match: of("VOTE") },
    { key: "registrations", label: "Registrations", type: "VALIDATOR_REGISTER", match: of("VALIDATOR_REGISTER") },
    { key: "resignations", label: "Resignations", type: "VALIDATOR_RESIGN", match: of("VALIDATOR_RESIGN") },
    { key: "usernames", label: "Usernames", type: "NAME_REGISTER", match: of("NAME_REGISTER") },
    { key: "declarations", label: "Declarations", type: "SHARE_DECLARE", match: of("SHARE_DECLARE") },
    { key: "assets", label: "Assets", type: "ASSET_CREATE", match: of("ASSET_CREATE") },
    { key: "swaps", label: "Swaps", type: "SWAP", match: of("SWAP") },
  ];
  const filter = $derived(FILTERS.find((f) => f.key === route.query.type) ?? FILTERS[0]);
  let totals = $state<Record<string, number>>({});
  const total = $derived(totals[filter.key] ?? 0);
  /** more transfers than LOCAL_CAP: only the newest are split */
  let capped = $state(false);
  /** still reading: the total is what was found so far */
  let counting = $state(false);
  /** aborted when the page is left */
  const gone = new AbortController();

  const toTxs = (r: any) =>
    ((r.transactions ?? []) as any[]).map((e) => mapTx(e.transaction, e.block_identifier?.hash, Number(e.block_identifier?.index)));

  // rows of a locally split type, newest first, shared by the filters that use it
  interface Local {
    rows: Transaction[];
    /** rows of the chain's list covered so far */
    offset: number;
    complete: boolean;
    /** the search under way, shared by whoever needs more rows */
    reading: Promise<void> | null;
  }
  const localRows = new Map<string, Local>();
  function localOf(type: string): Local {
    let e = localRows.get(type);
    if (!e) localRows.set(type, (e = { rows: [], offset: 0, complete: false, reading: null }));
    return e;
  }
  const allRead = (e: Local) => e.complete || e.offset >= LOCAL_CAP;
  const pageOf = (e: Local, f: Filter, p: number) => e.rows.filter(f.match).slice((p - 1) * SIZE, p * SIZE);

  /** The next 100 rows of a type. */
  function readMore(type: string, priority: "interactive" | "background"): Promise<void> {
    const e = localOf(type);
    e.reading ??= indexer("/search/transactions", { type, offset: e.offset, limit: 100 }, priority, gone.signal)
      .then((r) => {
        const got = toTxs(r);
        const known = new Set(e.rows.map((t) => t.id));
        e.rows.push(...got.filter((t) => !known.has(t.id)));
        e.offset += got.length;
        e.complete = got.length < 100 || e.offset >= Number(r.total_count ?? 0);
        showCounts(type);
      })
      .finally(() => (e.reading = null));
    return e.reading;
  }
  function showCounts(type: string) {
    const e = localOf(type);
    for (const f of FILTERS) if (f.local && f.type === type) totals[f.key] = e.rows.filter(f.match).length;
    if (!filter.local || filter.type !== type) return; // another tab was opened meanwhile
    counting = !allRead(e);
    capped = !e.complete && !counting;
  }

  /** Read the rest while its filter stays open, filling up the page on screen as rows turn up. */
  let filling = false;
  async function fill() {
    if (filling) return;
    filling = true;
    try {
      let failed = 0;
      while (!gone.signal.aborted && filter.local && !allRead(localOf(filter.type)) && failed < 5) {
        const f = filter;
        const p = page;
        try {
          await readMore(f.type, "background");
          failed = 0;
        } catch {
          failed++;
          await new Promise((r) => setTimeout(r, 5000));
          continue;
        }
        if (rows.length >= SIZE) continue;
        const found = await attachTimes(pageOf(localOf(f.type), f, p), gone.signal);
        if (f === filter && p === page && !l.state.loading) rows = found;
      }
    } catch {
      /* the page was left */
    } finally {
      filling = false;
    }
  }

  const l = loader(async (signal) => {
    const f = filter;
    if (f.local) {
      const e = localOf(f.type);
      const p = page;
      while (!pageOf(e, f, p).length && !allRead(e)) {
        await readMore(f.type, "interactive");
        if (signal.aborted) return [];
      }
      showCounts(f.type);
      return attachTimes(pageOf(e, f, p), signal);
    }
    capped = counting = false;
    if (f.key === "resignations") readAhead();
    const r = await indexer("/search/transactions", { type: f.type, offset: (page - 1) * SIZE, limit: SIZE }, "interactive", signal);
    totals[f.key] = Number(r.total_count ?? 0);
    return attachTimes(toTxs(r), signal);
  });
  onDestroy(() => {
    gone.abort();
    l.destroy();
  });
  $effect(() => {
    void page;
    void filter;
    untrack(() => l.run());
  });

  // page 1 stays live: new transactions from new blocks are added on top
  let rows = $state<Transaction[]>([]);
  $effect(() => {
    rows = l.state.data ?? [];
    if (l.state.data && filter.local) untrack(() => void fill());
  });
  const off = onNewBlocks((_b, txs) => {
    // locally split types keep new rows too, for when their filter is opened
    for (const [type, entry] of localRows) {
      const known = new Set(entry.rows.map((t) => t.id));
      const fresh = txs.filter((t) => !known.has(t.id) && t.typeName === type);
      entry.rows.unshift(...fresh);
      entry.offset += fresh.length; // they push the unread rows down the list
      if (fresh.length && filter.type === type) showCounts(type);
    }
    if (page !== 1 || !txs.length || !l.state.data) return;
    const seen = new Set(rows.map((t) => t.id));
    const add = txs.filter((t) => !seen.has(t.id) && filter.match(t));
    if (!add.length) return;
    if (!filter.local) totals[filter.key] = total + add.length;
    rows = [...add, ...rows].slice(0, SIZE);
  });
  onDestroy(off);
  onDestroy(
    onGap(() => {
      localRows.clear();
      l.run(true);
    }),
  );

  const pages = $derived(Math.max(1, Math.ceil(total / SIZE)));
</script>

<div class="page">
  <div class="page-head">
    <div>
      <h1>Transactions</h1>
      <p>
        {total ? formatInt(total) : ""}{total && counting ? "+" : ""}{total && page === 1 ? " · live" : ""}
        {#if capped}<span class="faint"> · among the newest {formatInt(LOCAL_CAP)} transfers</span>{/if}
      </p>
    </div>
  </div>
  <div class="card">
    <div class="card-head">
      <div class="seg wrap">
        {#each FILTERS as f}
          <button class:on={filter.key === f.key} onclick={() => setQuery({ type: f.key === "all" ? undefined : f.key, page: undefined })}>
            {f.label}
          </button>
        {/each}
      </div>
    </div>
    {#if l.state.error}
      <div class="notice error" style="border:0">{l.state.error}</div>
    {:else if l.state.loading && !rows.length}
      <div class="notice" style="border:0">Loading…</div>
    {:else if !rows.length}
      <div class="notice" style="border:0">No transactions of this kind yet.</div>
    {/if}
    {#if rows.length}<TxTable txs={rows} flashNew={page === 1} showBlock={false} />{/if}
    {#if total}<Pager {page} {pages} onpage={(p) => setQuery({ page: p === 1 ? undefined : p })} />{/if}
  </div>
</div>

<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import Pager from "../components/Pager.svelte";
  import TxTable from "../components/TxTable.svelte";
  import { pagedNewestFirst } from "../lib/api";
  import { attachHeights } from "../lib/heights.svelte";
  import { live, onNewBlocks } from "../lib/live.svelte";
  import { loader } from "../lib/loader.svelte";
  import { route, setQuery } from "../lib/router.svelte";
  import { formatInt } from "../lib/format";
  import type { Transaction } from "../lib/types";

  const SIZE = 25;
  const page = $derived(Math.max(1, parseInt(route.query.page ?? "1", 10) || 1));

  // Type filters: the API filters by typeGroup/type itself (one request per page, like the
  // unfiltered list). Types with no transactions on mainnet (HTLC) are left out.
  type Filter = { key: string; label: string; type?: number };
  const FILTERS: Filter[] = [
    { key: "all", label: "All" },
    { key: "transfers", label: "Transfers", type: 0 },
    { key: "multipayments", label: "Multipayments", type: 6 },
    { key: "votes", label: "Votes", type: 3 },
    { key: "registrations", label: "Registrations", type: 2 },
    { key: "resignations", label: "Resignations", type: 7 },
    { key: "second-signatures", label: "Second signatures", type: 1 },
    { key: "multisignatures", label: "Multisignatures", type: 4 },
    { key: "ipfs", label: "IPFS", type: 5 },
  ];
  const filter = $derived(FILTERS.find((f) => f.key === route.query.type) ?? FILTERS[0]);
  const matches = (f: Filter, t: Transaction) => f.type === undefined || (t.typeGroup === 1 && t.type === f.type);
  // totals per filter: also the known total that deep pages are read from (see pagedNewestFirst)
  let totals = $state<Record<string, number>>({});
  const total = $derived(totals[filter.key] ?? 0);

  const l = loader(async (signal) => {
    const f = filter;
    const path = f.type === undefined ? "/transactions" : `/transactions?typeGroup=1&type=${f.type}`;
    const r = await pagedNewestFirst<Transaction>(path, page, SIZE, totals[f.key] ?? 0, signal);
    totals[f.key] = r.totalCount;
    return attachHeights(r.data, signal);
  });
  onDestroy(() => l.destroy());
  $effect(() => {
    void page;
    void filter;
    untrack(() => l.run());
  });

  // page 1 stays live: new transactions from new blocks are added on top
  let rows = $state<Transaction[]>([]);
  $effect(() => {
    rows = l.state.data ?? [];
  });
  const off = onNewBlocks((_b, txs) => {
    if (page !== 1 || !txs.length || !l.state.data) return;
    const seen = new Set(rows.map((t) => t.id));
    const add = txs.filter((t) => !seen.has(t.id) && matches(filter, t));
    if (!add.length) return;
    totals[filter.key] = total + add.length;
    rows = [...add, ...rows].slice(0, SIZE);
  });
  onDestroy(off);

  const pages = $derived(Math.max(1, Math.ceil(total / SIZE)));
</script>

<div class="page">
  <div class="page-head">
    <div>
      <h1>Transactions</h1>
      <p>{total ? formatInt(total) : ""}{total && page === 1 ? " · live" : ""}</p>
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
    {#if rows.length}<TxTable txs={rows} flashNew={page === 1} />{/if}
    {#if total}<Pager {page} {pages} onpage={(p) => setQuery({ page: p === 1 ? undefined : p })} />{/if}
  </div>
</div>

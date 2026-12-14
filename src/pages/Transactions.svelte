<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import Pager from "../components/Pager.svelte";
  import TxTable from "../components/TxTable.svelte";
  import { get, pagedNewestFirst } from "../lib/api";
  import { attachHeights } from "../lib/heights";
  import { live, onNewBlocks } from "../lib/live.svelte";
  import { loader } from "../lib/loader.svelte";
  import { route, setQuery } from "../lib/router.svelte";
  import { formatInt } from "../lib/format";
  import { CONSENSUS, mapTx, MS_GROUP, MS_TYPE, MULTIPAYMENT, USERNAMES } from "../lib/ms";
  import type { Transaction } from "../lib/types";

  const SIZE = 25;
  const page = $derived(Math.max(1, parseInt(route.query.page ?? "1", 10) || 1));

  // Type filters. The API filters by `to` (contract) and `data` (calldata prefix; `0x` = none), so
  // transfers, multipayments and usernames are one request per page like the unfiltered list.
  // Votes (with unvotes), registrations and resignations are all consensus-contract calls with no
  // single server filter: those calls are read newest first, 100 per request (at most LOCAL_CAP
  // rows), and filtered here.
  const LOCAL_CAP = 1000;
  type Filter = { key: string; label: string; query?: string; local?: string; match: (t: Transaction) => boolean };
  const isType = (t: Transaction, group: number, ...types: number[]) => t.typeGroup === group && types.includes(t.type);
  const FILTERS: Filter[] = [
    { key: "all", label: "All", match: () => true },
    { key: "transfers", label: "Transfers", query: "data=0x", match: (t) => !!t.recipient && !t.data },
    { key: "multipayments", label: "Multipayments", query: `to=${MULTIPAYMENT}`, match: (t) => isType(t, 1, 6) },
    { key: "votes", label: "Votes", local: `to=${CONSENSUS}`, match: (t) => isType(t, 1, 3) },
    { key: "registrations", label: "Registrations", local: `to=${CONSENSUS}`, match: (t) => isType(t, 1, 2) },
    { key: "resignations", label: "Resignations", local: `to=${CONSENSUS}`, match: (t) => isType(t, 1, 7) },
    { key: "usernames", label: "Usernames", query: `to=${USERNAMES}`, match: (t) => isType(t, MS_GROUP, MS_TYPE.usernameRegistration, MS_TYPE.usernameResignation) },
  ];
  const filter = $derived(FILTERS.find((f) => f.key === route.query.type) ?? FILTERS[0]);
  let totals = $state<Record<string, number>>({});
  const total = $derived(totals[filter.key] ?? 0);
  let capped = $state(false);

  // rows of a locally filtered query, newest first, shared by the filters that use it
  const localRows = new Map<string, { rows: Transaction[]; complete: boolean }>();
  async function readLocal(query: string, signal: AbortSignal) {
    const have = localRows.get(query);
    if (have) return have;
    const rows: Transaction[] = [];
    let complete = false;
    for (let p = 1; rows.length < LOCAL_CAP; p++) {
      const body = await get(`/transactions?${query}&fullReceipt=true&page=${p}&limit=100&orderBy=timestamp:desc`, "interactive", signal);
      const data = (body.data as any[]).map(mapTx);
      rows.push(...data);
      if (data.length < 100 || rows.length >= (body.meta?.totalCount ?? 0)) {
        complete = true;
        break;
      }
    }
    const entry = { rows, complete };
    localRows.set(query, entry);
    return entry;
  }

  const l = loader(async (signal) => {
    const f = filter;
    if (f.local) {
      const { rows, complete } = await readLocal(f.local, signal);
      const hits = rows.filter(f.match);
      totals[f.key] = hits.length;
      capped = !complete;
      return attachHeights(hits.slice((page - 1) * SIZE, page * SIZE), signal);
    }
    capped = false;
    const path = `/transactions?fullReceipt=true${f.query ? "&" + f.query : ""}`;
    const r = await pagedNewestFirst<any>(path, page, SIZE, totals[f.key] ?? 0, signal);
    totals[f.key] = r.totalCount;
    return attachHeights(r.data.map(mapTx), signal);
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
    // locally filtered lists keep the new consensus calls too, for when their filter is opened
    for (const [query, entry] of localRows) {
      const to = query.replace(/^to=/, "").toLowerCase();
      const known = new Set(entry.rows.map((t) => t.id));
      entry.rows.unshift(...txs.filter((t) => !known.has(t.id) && t.recipient?.toLowerCase() === to));
    }
    if (page !== 1 || !txs.length || !l.state.data) return;
    const seen = new Set(rows.map((t) => t.id));
    const add = txs.filter((t) => !seen.has(t.id) && filter.match(t));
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
      <p>
        {total ? formatInt(total) : ""}{total && page === 1 ? " · live" : ""}
        {#if capped}<span class="faint"> · among the newest {formatInt(LOCAL_CAP)} consensus calls</span>{/if}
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
    {#if rows.length}<TxTable txs={rows} flashNew={page === 1} />{/if}
    {#if total}<Pager {page} {pages} onpage={(p) => setQuery({ page: p === 1 ? undefined : p })} />{/if}
  </div>
</div>

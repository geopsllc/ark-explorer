<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import Pager from "../components/Pager.svelte";
  import TxTable from "../components/TxTable.svelte";
  import { indexer } from "../lib/api";
  import { attachTimes } from "../lib/blocktimes";
  import { live, onNewBlocks } from "../lib/live.svelte";
  import { loader } from "../lib/loader.svelte";
  import { route, setQuery } from "../lib/router.svelte";
  import { formatInt } from "../lib/format";
  import { mapTx } from "../lib/ice";
  import type { Transaction } from "../lib/types";

  const SIZE = 25;
  const page = $derived(Math.max(1, parseInt(route.query.page ?? "1", 10) || 1));

  // Type filters. The indexer's search takes one operation type, so most filters are one search
  // per page, like the unfiltered list (FEE: user transactions, not blocks' reward payouts).
  // Transfers and multipayments are both TRANSFER (a multipayment has several outputs): those
  // are read newest first, 100 per search (at most LOCAL_CAP rows), and split here. Types with no
  // use on the testnet yet (claims, refunds, authority and metadata changes) are left out.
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
    { key: "names", label: "Names", type: "NAME_REGISTER", match: of("NAME_REGISTER") },
    { key: "shares", label: "Share declarations", type: "SHARE_DECLARE", match: of("SHARE_DECLARE") },
    { key: "multisig", label: "Multisignatures", type: "MULTISIG_REGISTER", match: of("MULTISIG_REGISTER") },
    { key: "assets", label: "Assets", type: "ASSET_CREATE", match: of("ASSET_CREATE") },
    { key: "burns", label: "Burns", type: "BURN", match: of("BURN") },
    { key: "time-locks", label: "Time locks", type: "TIME_LOCK_TRANSFER", match: of("TIME_LOCK_TRANSFER") },
    { key: "hash-locks", label: "Hash locks", type: "HTLC_LOCK", match: of("HTLC_LOCK") },
    { key: "swaps", label: "Swaps", type: "SWAP", match: of("SWAP") },
  ];
  const filter = $derived(FILTERS.find((f) => f.key === route.query.type) ?? FILTERS[0]);
  let totals = $state<Record<string, number>>({});
  const total = $derived(totals[filter.key] ?? 0);
  let capped = $state(false);

  const toTxs = (r: any) =>
    ((r.transactions ?? []) as any[]).map((e) => mapTx(e.transaction, e.block_identifier?.hash, Number(e.block_identifier?.index)));

  // rows of a locally split type, newest first, shared by the filters that use it
  const localRows = new Map<string, { rows: Transaction[]; complete: boolean }>();
  async function readLocal(type: string, signal: AbortSignal) {
    const have = localRows.get(type);
    if (have) return have;
    const rows: Transaction[] = [];
    let complete = false;
    while (rows.length < LOCAL_CAP) {
      const r = await indexer("/search/transactions", { type, offset: rows.length, limit: 100 }, "interactive", signal);
      const got = toTxs(r);
      rows.push(...got);
      if (got.length < 100 || rows.length >= Number(r.total_count ?? 0)) {
        complete = true;
        break;
      }
    }
    const entry = { rows, complete };
    localRows.set(type, entry);
    return entry;
  }

  const l = loader(async (signal) => {
    const f = filter;
    if (f.local) {
      const { rows, complete } = await readLocal(f.type, signal);
      const hits = rows.filter(f.match);
      totals[f.key] = hits.length;
      capped = !complete;
      return attachTimes(hits.slice((page - 1) * SIZE, page * SIZE), signal);
    }
    capped = false;
    const r = await indexer("/search/transactions", { type: f.type, offset: (page - 1) * SIZE, limit: SIZE }, "interactive", signal);
    totals[f.key] = Number(r.total_count ?? 0);
    return attachTimes(toTxs(r), signal);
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
    // locally split types keep new rows too, for when their filter is opened
    for (const [type, entry] of localRows) {
      const known = new Set(entry.rows.map((t) => t.id));
      entry.rows.unshift(...txs.filter((t) => !known.has(t.id) && t.typeName === type));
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
    {#if rows.length}<TxTable txs={rows} flashNew={page === 1} />{/if}
    {#if total}<Pager {page} {pages} onpage={(p) => setQuery({ page: p === 1 ? undefined : p })} />{/if}
  </div>
</div>

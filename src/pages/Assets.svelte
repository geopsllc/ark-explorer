<script lang="ts">
  // Every native asset on the chain, from the relay's /asset/list (one request per 100 assets,
  // refreshed on each visit); ROOT first, then by age. Tabs for every lock (indexer /lock/list)
  // and every swap (indexer search by type): one request per tab and page.
  import { onDestroy, untrack } from "svelte";
  import Addr from "../components/Addr.svelte";
  import LockTable from "../components/LockTable.svelte";
  import SwapTable from "../components/SwapTable.svelte";
  import { indexer } from "../lib/api";
  import { attachTimes } from "../lib/blocktimes";
  import { mapTx } from "../lib/ice";
  import { listLocks, type LockFilter } from "../lib/locks";
  import { loader } from "../lib/loader.svelte";
  import type { LockRow, Transaction } from "../lib/types";
  import Pager from "../components/Pager.svelte";
  import { assetList, assetReg, isRootAsset, loadAssets, unitsText } from "../lib/assets.svelte";
  import { formatInt } from "../lib/format";
  import { route, setQuery } from "../lib/router.svelte";

  const SIZE = 25;
  const page = $derived(Math.max(1, parseInt(route.query.page ?? "1", 10) || 1));
  type Tab = "assets" | "locks" | "swaps";
  const tab = $derived<Tab>(route.query.tab === "locks" || route.query.tab === "swaps" ? route.query.tab : "assets");
  /** lock filters: state (open by default) and kind */
  const lstate = $derived(["claimed", "refunded", "all"].includes(route.query.state ?? "") ? route.query.state! : "open");
  const lkind = $derived(route.query.kind === "time-lock" || route.query.kind === "htlc" ? route.query.kind : "");

  let totals = $state<Record<string, number>>({});
  const list = loader(async (signal) => {
    if (tab === "locks") {
      const f: LockFilter = {};
      if (lstate !== "all") f.state = lstate as LockFilter["state"];
      if (lkind) f.kind = lkind as LockFilter["kind"];
      const r = await listLocks(f, (page - 1) * SIZE, SIZE, "interactive", signal);
      totals.locks = r.total;
      return { locks: r.locks, swaps: [] as Transaction[] };
    }
    const r = await indexer("/search/transactions", { type: "SWAP", offset: (page - 1) * SIZE, limit: SIZE }, "interactive", signal);
    totals.swaps = Number(r.total_count ?? 0);
    const txs = ((r.transactions ?? []) as any[]).map((e) => mapTx(e.transaction, e.block_identifier?.hash, Number(e.block_identifier?.index)));
    return { locks: [] as LockRow[], swaps: await attachTimes(txs, signal) };
  });
  $effect(() => {
    void tab;
    void page;
    void lstate;
    void lkind;
    if (tab !== "assets") untrack(() => list.run());
  });
  onDestroy(() => list.destroy());
  const tabs: { key: Tab; label: string }[] = [
    { key: "assets", label: "Assets" },
    { key: "locks", label: "Locks" },
    { key: "swaps", label: "Swaps" },
  ];
  const states = [
    { key: "open", label: "Open" },
    { key: "claimed", label: "Claimed" },
    { key: "refunded", label: "Refunded" },
    { key: "all", label: "All" },
  ];
  const kinds = [
    { key: "", label: "All kinds" },
    { key: "time-lock", label: "Time locks" },
    { key: "htlc", label: "Hash locks" },
  ];
  let error = $state("");
  loadAssets(true).catch((e) => (error = e?.message ?? String(e)));

  const all = $derived(assetReg.loaded ? assetList() : []);
  const rows = $derived(all.slice((page - 1) * SIZE, page * SIZE));
  const pages = $derived(Math.max(1, Math.ceil((tab === "assets" ? all.length : (totals[tab] ?? 0)) / SIZE)));
  const policyText: Record<string, string> = { protocol: "protocol", fixed: "fixed supply" };
</script>

<div class="page">
  <div class="page-head">
    <div>
      <h1>Assets</h1>
      <p>{#if assetReg.loaded}{formatInt(all.length)} native assets, ROOT included{/if}</p>
    </div>
  </div>
  <div class="card">
    <div class="card-head wrap">
      <div class="seg">
        {#each tabs as t}
          <button class:on={tab === t.key} onclick={() => setQuery({ tab: t.key === "assets" ? undefined : t.key, page: undefined, state: undefined, kind: undefined })}>
            {t.label}{#if t.key === "assets" && assetReg.loaded}<span class="count faint hide-xs">{formatInt(all.length)}</span>{:else if totals[t.key] !== undefined}<span class="count faint hide-xs">{formatInt(totals[t.key])}</span>{/if}
          </button>
        {/each}
      </div>
      {#if tab === "locks"}
        <div class="filters">
          <div class="seg small">
            {#each states as x}<button class:on={lstate === x.key} onclick={() => setQuery({ state: x.key === "open" ? undefined : x.key, page: undefined })}>{x.label}</button>{/each}
          </div>
          <div class="seg small">
            {#each kinds as x}<button class:on={lkind === x.key} onclick={() => setQuery({ kind: x.key || undefined, page: undefined })}>{x.label}</button>{/each}
          </div>
        </div>
      {/if}
    </div>
    {#if tab !== "assets"}
      {#if list.state.error}
        <div class="notice error" style="border:0">{list.state.error}</div>
      {:else if list.state.loading && !list.state.data}
        <div class="notice" style="border:0">Loading…</div>
      {:else if tab === "locks"}
        <LockTable locks={list.state.data?.locks ?? []} empty={lstate === "open" ? "No open locks." : "No locks."} />
      {:else}
        <SwapTable txs={list.state.data?.swaps ?? []} />
      {/if}
      {#if (totals[tab] ?? 0) > SIZE}<Pager {page} {pages} onpage={(p) => setQuery({ page: p === 1 ? undefined : p })} />{/if}
    {:else if error && !assetReg.loaded}
      <div class="notice error" style="border:0">{error}</div>
    {:else if !assetReg.loaded}
      <div class="notice" style="border:0">Loading…</div>
    {:else}
      <div class="table-wrap">
        <table class="dense">
          <thead>
            <tr>
              <th>Asset</th>
              <th class="right">Supply</th>
              <th class="hide-sm">Policy</th>
              <th class="right hide-sm">Created</th>
              <th class="hide-md">Creator</th>
            </tr>
          </thead>
          <tbody>
            {#each rows as a (a.id)}
              <tr>
                <td><a href="#/asset/{a.id}"><b>{a.symbol}</b></a>{#if a.name && a.name !== a.symbol}<span class="muted">&nbsp;· {a.name}</span>{/if}</td>
                <td class="right"><span class="num">{unitsText(a.supply, a.decimals, 2)}</span> <span class="muted">{a.symbol}</span></td>
                <td class="hide-sm muted">{policyText[a.policy ?? ""] ?? a.policy ?? "–"}</td>
                <td class="right hide-sm">{#if a.createdHeight}<a href="#/block/{a.createdHeight}">#{formatInt(a.createdHeight)}</a>{:else}<span class="faint">genesis</span>{/if}</td>
                <td class="hide-md">{#if a.creator}<span class="trunc" style="--trunc:180px"><Addr address={a.creator} /></span>{:else if isRootAsset(a.id)}<span class="faint">the protocol</span>{:else}<span class="faint">–</span>{/if}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if all.length > SIZE}<Pager {page} {pages} onpage={(p) => setQuery({ page: p === 1 ? undefined : p })} />{/if}
    {/if}
  </div>
</div>

<style>
  .card-head.wrap {
    flex-wrap: wrap;
    gap: 10px;
  }
  .filters {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .seg.small button {
    font-size: 12px;
    padding: 4px 9px;
  }
</style>

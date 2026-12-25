<script lang="ts">
  // One native asset: its record (relay /asset/list, cached), its holders (indexer /asset/holders)
  // and its transactions (indexer /search/transactions with a currency filter); one request per
  // tab and page.
  import { onDestroy, untrack } from "svelte";
  import Addr from "../components/Addr.svelte";
  import Copy from "../components/Copy.svelte";
  import Sym from "../components/Sym.svelte";
  import Pager from "../components/Pager.svelte";
  import TxTable from "../components/TxTable.svelte";
  import { indexer } from "../lib/api";
  import { assetReg, findAsset, isRootAsset, loadAssets, unitsText, type AssetInfo } from "../lib/assets.svelte";
  import { attachTimes } from "../lib/blocktimes";
  import { formatInt } from "../lib/format";
  import { mapTx } from "../lib/ice";
  import { onGap, onNewBlocks } from "../lib/live.svelte";
  import { loader } from "../lib/loader.svelte";
  import { route, setQuery } from "../lib/router.svelte";
  import type { LockRow, Transaction } from "../lib/types";
  import LockTable from "../components/LockTable.svelte";
  import { listLocks } from "../lib/locks";

  let { id }: { id: string } = $props();

  type Tab = "holders" | "transactions" | "locks";
  const SIZE = 25;
  // ROOT moves in every transaction (block rewards too): its list is the Transactions page
  const tab = $derived<Tab>(route.query.tab === "transactions" && !isRootAsset(id) ? "transactions" : route.query.tab === "locks" ? "locks" : "holders");
  const page = $derived(Math.max(1, parseInt(route.query.page ?? "1", 10) || 1));

  // ----- the asset: from the registry; an asset newer than the cache reloads it once -----
  let missing = $state(false);
  let error = $state("");
  (async () => {
    try {
      await loadAssets();
      if (!findAsset(id)) await loadAssets(true);
      if (!findAsset(id)) missing = true;
    } catch (e: any) {
      error = e?.message ?? String(e);
    }
  })();
  const a = $derived<AssetInfo | undefined>((void assetReg.byId, findAsset(id)));
  $effect(() => {
    // a symbol in the address bar becomes the id (symbols need not stay unique)
    if (a && id !== a.id) history.replaceState(null, "", `#/asset/${a.id}` + (location.hash.includes("?") ? "?" + location.hash.split("?")[1] : ""));
  });

  // ----- holders / transactions -----
  interface Holder {
    address: string;
    balance: string;
  }
  let totals = $state<Record<string, number>>({});
  const list = loader(async (signal) => {
    const x = a!;
    if (tab === "locks") {
      const r = await listLocks({ state: "open", asset_id: x.id }, (page - 1) * SIZE, SIZE, "interactive", signal);
      totals.locks = r.total;
      return { holders: [] as Holder[], txs: [] as Transaction[], locks: r.locks };
    }
    if (tab === "holders") {
      const r = await indexer("/asset/holders", { asset_id: x.id, offset: (page - 1) * SIZE, limit: SIZE }, "interactive", signal);
      totals.holders = Number(r.total_count ?? 0);
      return { holders: ((r.holders ?? []) as any[]).map((h) => ({ address: String(h.address), balance: String(h.balance) })) as Holder[], txs: [] as Transaction[], locks: [] as LockRow[] };
    }
    const currency = { symbol: x.symbol, decimals: x.decimals, metadata: { asset_id: x.id } };
    const r = await indexer("/search/transactions", { currency, offset: (page - 1) * SIZE, limit: SIZE }, "interactive", signal);
    totals.transactions = Number(r.total_count ?? 0);
    const txs = ((r.transactions ?? []) as any[]).map((e) => mapTx(e.transaction, e.block_identifier?.hash, Number(e.block_identifier?.index)));
    return { holders: [] as Holder[], txs: await attachTimes(txs, signal), locks: [] as LockRow[] };
  });
  // the holder count shows on its tile whichever tab is open: one light request
  $effect(() => {
    const x = a;
    if (x && totals.holders === undefined && tab !== "holders")
      untrack(() => indexer("/asset/holders", { asset_id: x.id, limit: 1 }).then((r) => (totals.holders = Number(r.total_count ?? 0)), () => {}));
  });
  $effect(() => {
    void tab;
    void page;
    if (a) untrack(() => list.run());
  });
  onDestroy(() => list.destroy());

  // live: a block that moves this asset refreshes its record and the first page
  const off = onNewBlocks((_b, txs) => {
    const x = a;
    // every block moves ROOT: its page refreshes on demand only
    if (!x || isRootAsset(x.id) || !txs.some((t) => t.ops.some((o) => o.assetId === x.id))) return;
    refresh();
  });
  function refresh() {
    loadAssets(true).catch(() => {});
    if (page === 1) list.run(true);
  }
  onDestroy(off);
  onDestroy(onGap(() => a && !isRootAsset(a.id) && refresh()));

  const pages = $derived(Math.max(1, Math.ceil((totals[tab] ?? 0) / SIZE)));
  const share = (balance: string) => {
    const s = BigInt(a?.supply ?? "0");
    return s > 0n ? Number((BigInt(balance) * 1_000_000n) / s) / 10_000 : 0;
  };
  const amt = (v: string) => unitsText(v, a?.decimals ?? 0);
  const policyText: Record<string, string> = { protocol: "Set by the protocol (block rewards, burned fees)", fixed: "Fixed: no more can be issued" };
  const tabs = $derived([
    { key: "holders", label: "Holders" },
    ...(a && !isRootAsset(a.id) ? [{ key: "transactions", label: "Transactions" }] : []),
    { key: "locks", label: "Open locks" },
  ]);
</script>

<!-- a tile's amount: whole from 1,000 up, so that it fits on phones too -->
{#snippet tile(v: string)}{unitsText(v, a!.decimals, BigInt(v || "0") >= 1000n * 10n ** BigInt(a!.decimals) ? 0 : 2)}{#if isRootAsset(a!.id)}<Sym />{:else}{" "}<span class="unit">{a!.symbol}</span>{/if}{/snippet}

<div class="page">
  <div class="page-head">
    <div>
      <h1>{a ? a.symbol : "Asset"}{#if a?.name && a.name !== a.symbol}<span class="muted" style="font-weight:400">&nbsp;· {a.name}</span>{/if}</h1>
      {#if a}<p class="mono break">{a.id} <Copy text={a.id} /></p>{/if}
    </div>
    {#if a}<span class="pill">{isRootAsset(a.id) ? "native coin" : "native asset"}</span>{/if}
  </div>

  {#if error && !a}
    <div class="notice error">{error}</div>
  {:else if missing}
    <div class="notice">No asset with this ID or symbol. <a href="#/assets">All assets</a></div>
  {:else if !a}
    <div class="notice">Loading…</div>
  {:else}
    <div class="stats">
      <div class="stat">
        <div class="label">Supply</div>
        <div class="value" title="{amt(a.supply)} {a.symbol}">{@render tile(a.supply)}</div>
        <div class="sub">{a.decimals} decimals</div>
      </div>
      <div class="stat">
        <div class="label">Holders</div>
        <div class="value">{totals.holders !== undefined ? formatInt(totals.holders) : "…"}</div>
      </div>
      <div class="stat">
        <div class="label">Burned</div>
        <div class="value" title="{amt(a.burned)} {a.symbol}">{@render tile(a.burned)}</div>
      </div>
      <div class="stat">
        <div class="label">Locked</div>
        <div class="value" title="{amt(a.locked)} {a.symbol}">{@render tile(a.locked)}</div>
        <div class="sub" title="in open time locks and hash locks">in open locks</div>
      </div>
    </div>

    <div class="card" style="margin-bottom:18px">
      <div class="kv">
        <div class="k">Supply policy</div>
        <div>{policyText[a.policy ?? ""] ?? a.policy ?? "–"}</div>
        <div class="k">Issued</div>
        <div><span class="num">{amt(a.issued)}</span> <span class="muted">{a.symbol}</span></div>
        {#if a.migratedOut !== "0"}
          <div class="k">Moved out</div>
          <div><span class="num">{amt(a.migratedOut)}</span> <span class="muted">{a.symbol}</span></div>
        {/if}
        <div class="k">Controlled by</div>
        <div>
          {#if !a.authority || a.authority === "protocol"}<span class="muted">the protocol</span>{:else}<Addr address={a.authority} full />{/if}
          {#if a.pendingAuthority}<div class="faint">handover proposed to <Addr address={a.pendingAuthority} />, not accepted yet</div>{/if}
        </div>
        <div class="k">Metadata</div>
        <div>{#if a.metadata?.uri}<a href={a.metadata.uri} target="_blank" rel="noopener noreferrer" class="break">{a.metadata.uri}</a>{#if a.metadata.contentHash}<div class="mono faint break small">hash {a.metadata.contentHash}</div>{/if}{:else}<span class="faint">none</span>{/if}</div>
        <div class="k">Created</div>
        <div>
          {#if a.createdHeight}
            at block <a href="#/block/{a.createdHeight}">#{formatInt(a.createdHeight)}</a>{#if a.creator}&nbsp;by <Addr address={a.creator} />{/if}{#if a.createdTx}&nbsp;· <a href="#/transaction/{a.createdTx}">view transaction</a>{/if}
          {:else}<span class="muted">at genesis</span>{/if}
        </div>
        {#if isRootAsset(a.id)}
          <div class="k">Transactions</div>
          <div><a href="#/transactions">all transactions</a></div>
        {/if}
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="seg">
          {#each tabs as t}
            <button class:on={tab === t.key} onclick={() => setQuery({ tab: t.key === "holders" ? undefined : t.key, page: undefined })}>
              {t.label}{#if totals[t.key] !== undefined}<span class="count faint hide-xs">{formatInt(totals[t.key])}</span>{/if}
            </button>
          {/each}
        </div>
      </div>
      {#if list.state.error}
        <div class="notice error" style="border:0">{list.state.error}</div>
      {:else if list.state.loading && !list.state.data}
        <div class="notice" style="border:0">Loading…</div>
      {:else if tab === "holders"}
        <div class="table-wrap">
          <table class="dense">
            <thead><tr><th class="right">#</th><th>Wallet</th><th class="right">Balance</th><th class="right hide-xs">%</th></tr></thead>
            <tbody>
              {#each list.state.data?.holders ?? [] as h, i (h.address)}
                <tr>
                  <td class="right faint num">{formatInt((page - 1) * SIZE + i + 1)}</td>
                  <td><span class="trunc h-addr" style="--trunc:560px"><Addr address={h.address} full /></span></td>
                  <td class="right"><span class="num">{amt(h.balance)}</span> <span class="muted">{a.symbol}</span></td>
                  <td class="right muted num hide-xs">{share(h.balance).toFixed(2)}%</td>
                </tr>
              {:else}
                <tr><td colspan="4" class="muted">No holders.</td></tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else if tab === "locks"}
        <LockTable locks={list.state.data?.locks ?? []} empty="No open locks." />
      {:else}
        <TxTable txs={list.state.data?.txs ?? []} />
      {/if}
      {#if (totals[tab] ?? 0) > SIZE}<Pager {page} {pages} onpage={(p) => setQuery({ page: p === 1 ? undefined : p })} />{/if}
    </div>
  {/if}
</div>

<style>
  .unit {
    color: var(--muted);
    font-weight: 500;
  }
  .small {
    font-size: 0.85em;
  }
  @media (max-width: 899px) {
    .h-addr {
      --trunc: 150px !important;
    }
  }
</style>

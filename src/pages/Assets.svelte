<script lang="ts">
  // Every native asset on the chain, from the relay's /asset/list (one request per 100 assets,
  // refreshed on each visit); ROOT first, then by age.
  import Addr from "../components/Addr.svelte";
  import Pager from "../components/Pager.svelte";
  import { assetList, assetReg, isRootAsset, loadAssets, unitsText } from "../lib/assets.svelte";
  import { formatInt } from "../lib/format";
  import { route, setQuery } from "../lib/router.svelte";

  const SIZE = 25;
  const page = $derived(Math.max(1, parseInt(route.query.page ?? "1", 10) || 1));
  let error = $state("");
  loadAssets(true).catch((e) => (error = e?.message ?? String(e)));

  const all = $derived(assetReg.loaded ? assetList() : []);
  const rows = $derived(all.slice((page - 1) * SIZE, page * SIZE));
  const pages = $derived(Math.max(1, Math.ceil(all.length / SIZE)));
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
    {#if error && !assetReg.loaded}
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

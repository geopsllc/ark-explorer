<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import Addr from "../components/Addr.svelte";
  import Amount from "../components/Amount.svelte";
  import Pager from "../components/Pager.svelte";
  import { indexer } from "../lib/api";
  import { formatInt } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { loader } from "../lib/loader.svelte";
  import { route, setQuery } from "../lib/router.svelte";
  import { ROOT_ASSET } from "../lib/ice";

  // the indexer's holder list of ROOT: accounts with a balance, largest first (one request per page)
  const SIZE = 25;
  const page = $derived(Math.max(1, parseInt(route.query.page ?? "1", 10) || 1));
  let total = $state(0);

  const l = loader(async (signal) => {
    const r = await indexer("/asset/holders", { asset_id: ROOT_ASSET, offset: (page - 1) * SIZE, limit: SIZE }, "interactive", signal);
    total = Number(r.total_count ?? 0);
    return ((r.holders ?? []) as any[]).map((h) => ({ address: String(h.address), balance: String(h.balance) }));
  });
  onDestroy(() => l.destroy());
  $effect(() => {
    void page;
    untrack(() => l.run());
  });

  const pages = $derived(Math.max(1, Math.ceil(total / SIZE)));
  const share = (balance: string) => (live.supply ? Number((BigInt(balance) * 1_000_000n) / live.supply) / 10_000 : 0);
</script>

<div class="page">
  <div class="page-head">
    <div>
      <h1>Wallets</h1>
      <p>{#if total}{formatInt(total)} wallets with a balance, largest first{/if}</p>
    </div>
  </div>
  <div class="card">
    {#if l.state.error}
      <div class="notice error" style="border:0">{l.state.error}</div>
    {:else if l.state.loading && !l.state.data}
      <div class="notice" style="border:0">Loading…</div>
    {/if}
    {#if l.state.data?.length}
      <div class="table-wrap">
        <table class="dense">
          <thead>
            <tr>
              <th class="right" title="Rank by balance">#</th>
              <th>Wallet</th>
              <th class="right">Balance</th>
              <th class="right w-share" title="Share of the total supply">%</th>
            </tr>
          </thead>
          <tbody>
            {#each l.state.data as w, i (w.address)}
              <tr>
                <td class="right faint num">{formatInt((page - 1) * SIZE + i + 1)}</td>
                <td><span class="trunc w-addr" style="--trunc:560px"><Addr address={w.address} full /></span></td>
                <td class="right"><Amount value={w.balance} decimals={0} /></td>
                <td class="right muted num w-share">{share(w.balance).toFixed(2)}%</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
    {#if total}<Pager {page} {pages} onpage={(p) => setQuery({ page: p === 1 ? undefined : p })} />{/if}
  </div>
</div>

<style>
  @media (max-width: 899px) {
    .w-addr {
      --trunc: 150px !important;
    }
  }
  @media (max-width: 379px) {
    .w-share {
      display: none;
    }
  }
</style>

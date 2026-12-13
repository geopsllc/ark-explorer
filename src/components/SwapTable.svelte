<script lang="ts">
  // Swaps: a maker's signed offer (give X, want Y), filled by the transaction's sender (the taker).
  // The body is Heartwood's view form (crypto/src/transactions/json.rs swap_value).
  import Addr from "./Addr.svelte";
  import Amount from "./Amount.svelte";
  import { assetOf, isRootAsset, loadAssets, unitsText } from "../lib/assets.svelte";
  import { ago, formatInt, shortAddress } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import type { Transaction } from "../lib/types";

  let { txs, me = "" }: { txs: Transaction[]; me?: string } = $props();
  $effect(() => {
    if (txs.length) loadAssets().catch(() => {});
  });
</script>

{#snippet amountIn(value: string, id: string)}
  {#if isRootAsset(id)}<Amount value={value} decimals={18} />
  {:else}{@const a = assetOf(id)}<span class="num">{unitsText(value, a?.decimals ?? 0)}</span> <a class="muted" href="#/asset/{id}">{a?.symbol ?? shortAddress(id, 4)}</a>{/if}
{/snippet}

<div class="table-wrap">
  <table class="dense">
    <thead>
      <tr>
        <th>Swap</th>
        <th class="hide-sm">Age</th>
        <th>Maker gave</th>
        <th>Taker gave</th>
        <th class="right hide-sm">Block</th>
      </tr>
    </thead>
    <tbody>
      {#each txs as t (t.id)}
        {@const b = t.body ?? {}}
        <tr>
          <td class="nowrap"><a class="mono" href="#/transaction/{t.id}" title={t.id}>{shortAddress(t.id, 5)}</a></td>
          <td class="muted hide-sm nowrap">{#if t.timestamp}{ago(t.timestamp.unix, live.now)}{:else}–{/if}</td>
          <td><div class="nowrap">{@render amountIn(String(b.give_amount ?? "0"), String(b.give_asset ?? ""))}</div><div class="faint small"><Addr address={String(b.maker ?? "")} self={me} /></div></td>
          <td><div class="nowrap">{@render amountIn(String(b.want_amount ?? "0"), String(b.want_asset ?? ""))}</div><div class="faint small"><Addr address={t.sender} self={me} /></div></td>
          <td class="right hide-sm">{#if t.height}<a href="#/block/{t.height}">{formatInt(t.height)}</a>{/if}</td>
        </tr>
      {:else}
        <tr><td colspan="5" class="muted">No swaps yet.</td></tr>
      {/each}
    </tbody>
  </table>
</div>

<style>
  .small {
    font-size: 0.85em;
  }
</style>

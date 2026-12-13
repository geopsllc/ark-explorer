<script lang="ts">
  // Time locks and hash locks: kind, amount in the asset's decimals, who sent it to whom, when it
  // unlocks (or expires), its state and the transaction that made it. With `me`, the direction is
  // told from that wallet's side.
  import Addr from "./Addr.svelte";
  import Amount from "./Amount.svelte";
  import { isRootAsset, unitsText } from "../lib/assets.svelte";
  import { countdown, formatDate, formatInt, shortAddress } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { claimableNow, lockKindText, unlockMs } from "../lib/locks";
  import { sameAddress } from "../lib/ice";
  import type { LockRow } from "../lib/types";

  let { locks, me = "", empty = "No locks." }: { locks: LockRow[]; me?: string; empty?: string } = $props();

  /** a hash lock's expiry block as a rough time (8 s slots; misses make it later) */
  function expiryText(h: number): string {
    const tip = live.tip;
    if (!tip || h <= tip.height) return "";
    return `~${countdown((h - tip.height) * 8000)}`;
  }
</script>

<div class="table-wrap">
  <table class="dense">
    <thead>
      <tr>
        <th>Lock</th>
        <th>{me ? "Direction" : "From → to"}</th>
        <th class="right">Amount</th>
        <th>Unlocks</th>
        <th class="right hide-sm">Created</th>
      </tr>
    </thead>
    <tbody>
      {#each locks as l (l.id)}
        {@const ms = unlockMs(l)}
        <tr>
          <td class="nowrap"><a href="#/lock/{l.id}" title={l.id}>{lockKindText(l.kind)}</a> <span class="mono faint hide-md">{shortAddress(l.id, 4)}</span></td>
          <td>
            {#if sameAddress(l.sender, l.recipient)}<Addr address={l.sender} self={me} /> <span class="muted">to itself</span>
            {:else if me && sameAddress(l.recipient, me)}<span class="muted">from</span> <Addr address={l.sender} />
            {:else if me}<span class="muted">to</span> <Addr address={l.recipient} />
            {:else}<Addr address={l.sender} /> <span class="muted">→</span> <Addr address={l.recipient} />{/if}
          </td>
          <td class="right nowrap">{#if isRootAsset(l.assetId)}<Amount value={l.amount} decimals={18} />{:else}<span class="num">{unitsText(l.amount, l.decimals)}</span> <a class="muted" href="#/asset/{l.assetId}">{l.symbol}</a>{/if}</td>
          <td>
            {#if l.state === "claimed"}<span class="muted">claimed</span>{#if l.closedTx}&nbsp;<a href="#/transaction/{l.closedTx}">#{formatInt(l.closedHeight ?? 0)}</a>{/if}
            {:else if l.state === "refunded"}<span class="muted">refunded</span>{#if l.closedTx}&nbsp;<a href="#/transaction/{l.closedTx}">#{formatInt(l.closedHeight ?? 0)}</a>{/if}
            {:else if claimableNow(l, live.now)}<span class="green">claimable now</span>
            {:else if ms}<span class="nowrap">{formatDate(ms / 1000)}</span> <span class="faint nowrap">· in {countdown(Math.max(0, ms - live.now))}</span>
            {:else if l.expiryHeight}<span class="nowrap">with the secret until #{formatInt(l.expiryHeight)}</span> <span class="faint">{expiryText(l.expiryHeight)}</span>
            {:else}<span class="faint">locked</span>{/if}
          </td>
          <td class="right hide-sm">{#if l.createdTx}<a href="#/transaction/{l.createdTx}">#{formatInt(l.createdHeight ?? 0)}</a>{:else}<span class="faint">–</span>{/if}</td>
        </tr>
      {:else}
        <tr><td colspan="5" class="muted">{empty}</td></tr>
      {/each}
    </tbody>
  </table>
</div>

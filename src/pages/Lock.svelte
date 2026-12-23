<script lang="ts">
  // One time lock or hash lock (relay /lock): what it holds, for whom, until when, and how it ended.
  import { onDestroy } from "svelte";
  import Addr from "../components/Addr.svelte";
  import Amount from "../components/Amount.svelte";
  import Copy from "../components/Copy.svelte";
  import { isRootAsset, unitsText } from "../lib/assets.svelte";
  import { countdown, formatDate, formatInt } from "../lib/format";
  import { live, onGap, onNewBlocks } from "../lib/live.svelte";
  import { loader } from "../lib/loader.svelte";
  import { claimableNow, getLock, lockKindText, unlockMs } from "../lib/locks";

  let { id }: { id: string } = $props();

  const l = loader(async (signal) => {
    const x = await getLock(id.toLowerCase(), signal);
    if (!x) throw new Error("Not found");
    return x;
  });
  l.run();
  onDestroy(() => l.destroy());
  // an open lock may be claimed or refunded in any block that names it
  const off = onNewBlocks((_b, txs) => {
    const x = l.state.data;
    if (x?.state === "open" && txs.some((t) => /^(TIME_LOCK_CLAIM|HTLC_CLAIM|HTLC_REFUND)$/.test(t.typeName) && JSON.stringify(t.body ?? {}).includes(x.id))) l.run(true);
  });
  onDestroy(off);
  onDestroy(onGap(() => l.state.data?.state === "open" && l.run(true)));

  const x = $derived(l.state.data);
  const ms = $derived(x ? unlockMs(x) : 0);
  const stateText = $derived(!x ? "" : x.state === "claimed" ? "Claimed" : x.state === "refunded" ? "Refunded" : claimableNow(x, live.now) ? "Claimable" : "Locked");
  const stateClass = $derived(stateText === "Claimable" ? "green" : stateText === "Locked" ? "warn" : "");
</script>

<div class="page">
  <div class="page-head">
    <div>
      <h1>{x ? lockKindText(x.kind) : "Lock"}</h1>
      <p class="mono break">{id.toLowerCase()} <Copy text={id.toLowerCase()} /></p>
    </div>
    {#if x}<span class="pill {stateClass}">{stateText}</span>{/if}
  </div>

  {#if l.state.error}
    <div class="notice" class:error={l.state.error !== "Not found"}>{l.state.error === "Not found" ? "No lock with this ID." : l.state.error}</div>
  {:else if !x}
    <div class="notice">Loading…</div>
  {:else}
    <div class="card">
      <div class="kv">
        <div class="k">Amount</div>
        <div>{#if isRootAsset(x.assetId)}<Amount value={x.amount} decimals={18} />{:else}<span class="num">{unitsText(x.amount, x.decimals)}</span> <a href="#/asset/{x.assetId}">{x.symbol}</a>{/if}</div>
        <div class="k">From</div>
        <div><Addr address={x.sender} full /></div>
        <div class="k">To</div>
        <div><Addr address={x.recipient} full /></div>
        {#if x.unlockSlot !== undefined}
          <div class="k">Unlocks</div>
          <div>{formatDate(ms / 1000)} <span class="faint">(slot {formatInt(x.unlockSlot)}){#if ms > live.now}&nbsp;· in {countdown(ms - live.now)}{/if}</span></div>
        {/if}
        {#if x.hashLock}
          <div class="k">Hash lock</div>
          <div class="mono break small">{x.hashLock}</div>
        {/if}
        {#if x.expiryHeight}
          <div class="k">Expires</div>
          <div>at block #{formatInt(x.expiryHeight)}<div class="faint small">until then the recipient can claim it with the secret; after it the sender can take it back</div></div>
        {/if}
        {#if x.secret}
          <div class="k">Secret</div>
          <div class="mono break small">{x.secret}</div>
        {/if}
        <div class="k">Created</div>
        <div>{#if x.createdTx}at block <a href="#/block/{x.createdHeight}">#{formatInt(x.createdHeight ?? 0)}</a>&nbsp;· <a href="#/transaction/{x.createdTx}">view transaction</a>{:else}<span class="faint">–</span>{/if}</div>
        {#if x.state && x.state !== "open"}
          <div class="k">{x.state === "claimed" ? "Claimed" : "Refunded"}</div>
          <div>{#if x.closedTx}at block <a href="#/block/{x.closedHeight}">#{formatInt(x.closedHeight ?? 0)}</a>&nbsp;· <a href="#/transaction/{x.closedTx}">view transaction</a>{:else}<span class="faint">yes</span>{/if}</div>
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  .small {
    font-size: 0.85em;
  }
</style>

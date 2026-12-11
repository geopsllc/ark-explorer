<script lang="ts">
  import { onDestroy } from "svelte";
  import Addr from "../components/Addr.svelte";
  import Amount from "../components/Amount.svelte";
  import Copy from "../components/Copy.svelte";
  import TxTable from "../components/TxTable.svelte";
  import { indexer, notFound } from "../lib/api";
  import { live } from "../lib/live.svelte";
  import { loader } from "../lib/loader.svelte";
  import { formatDate, formatInt, ago } from "../lib/format";
  import { mapBlock } from "../lib/ice";
  import { cachedRound, chain, roundFirstSlot, roundOfSlot } from "../lib/chain";

  let { id }: { id: string } = $props();

  const l = loader(async (signal) => {
    const ident = /^\d+$/.test(id) ? { index: Number(id) } : { hash: id.toLowerCase() };
    let r;
    try {
      r = await indexer("/block", { block_identifier: ident }, "interactive", signal);
    } catch (e) {
      if (notFound(e) || (e as any)?.code === "indexer_behind") throw new Error("Not found");
      throw e;
    }
    const { block, txs } = mapBlock(r.block);
    // the empty slots right before this block, and whose they were: worked out from the block
    // below when it is in the live window, else one search
    let missedBy: string[] = [];
    let missedCount = 0;
    const prev = live.blocks.find((x) => x.height === block.height - 1);
    if (block.height > 1 && prev) {
      missedCount = block.slot - prev.slot - 1;
      for (let s = prev.slot + 1; s < block.slot; s++) {
        const o = cachedRound(roundOfSlot(s));
        const a = o?.order[s - roundFirstSlot(o.round)];
        if (a) missedBy.push(a);
      }
    }
    if (block.height > 1 && (!prev || missedBy.length < missedCount)) {
      const m = await indexer("/search/missed-slots", { min_block: block.height, max_block: block.height, limit: 100 }, "interactive", signal).catch(() => null);
      if (m) {
        const list = ((m.missed_slots ?? []) as any[]).sort((x, y) => x.slot - y.slot);
        missedBy = list.map((x) => String(x.validator?.address ?? ""));
        missedCount = Number(m.total_count ?? list.length);
      }
    }
    return { block, txs: txs.filter((t) => t.typeName !== "BLOCK"), payouts: txs.find((t) => t.typeName === "BLOCK"), missedBy, missedCount };
  });
  l.run();
  onDestroy(() => l.destroy());

  // a block that is not forged yet: wait for it
  $effect(() => {
    if (/^\d+$/.test(id) && l.state.error === "Not found" && live.tip && live.tip.height >= Number(id)) l.run();
  });

  const b = $derived(l.state.data?.block);
  const confirmations = $derived(b && live.tip ? Math.max(1, live.tip.height - b.height + 1) : b?.confirmations);
  const slotInRound = $derived(b ? b.slot - roundFirstSlot(b.round) + 1 : 0);
</script>

<div class="page">
  <div class="page-head">
    <div>
      <h1>Block {b ? `#${formatInt(b.height)}` : ""}</h1>
      {#if b}<p>Forged {ago(b.timestamp.unix, live.now)} by <Addr address={b.generator.address} /></p>{/if}
    </div>
    {#if b}
      <div class="nav">
        <a class="btn" href="#/block/{b.height - 1}">‹ Previous</a>
        {#if live.tip && b.height < live.tip.height}<a class="btn" href="#/block/{b.height + 1}">Next ›</a>{/if}
      </div>
    {/if}
  </div>

  {#if l.state.error}
    <div class="notice" class:error={l.state.error !== "Not found"}>
      {#if l.state.error === "Not found"}
        {#if /^\d+$/.test(id) && live.tip && Number(id) > live.tip.height}
          Block #{formatInt(Number(id))} has not been produced yet. This page will update when it is.
        {:else}No block with this ID or height.{/if}
      {:else}{l.state.error}{/if}
    </div>
  {:else if !b}
    <div class="notice">Loading…</div>
  {:else}
    <div class="card">
      <div class="kv">
        <div class="k">ID</div>
        <div class="mono break">{b.id} <Copy text={b.id} /></div>
        <div class="k">Height</div>
        <div>{formatInt(b.height)}</div>
        <div class="k">Time</div>
        <div>{formatDate(b.timestamp.unix)} <span class="faint">({ago(b.timestamp.unix, live.now)})</span></div>
        <div class="k">Confirmations</div>
        <div>{formatInt(confirmations)}</div>
        <div class="k">Forged by</div>
        <div><Addr address={b.generator.address} full /></div>
        <div class="k">Transactions</div>
        <div>{b.transactions}</div>
        <div class="k">Round</div>
        <div>{formatInt(b.round)} <span class="faint">· slot {slotInRound} of {chain.activeDelegates} (slot {formatInt(b.slot)})</span></div>
        {#if l.state.data && l.state.data.missedCount > 0}
          <div class="k">Missed before</div>
          <div><span class="warn">{l.state.data.missedCount === 1 ? "1 empty slot" : `${l.state.data.missedCount} empty slots`}</span>{#if l.state.data.missedBy.length}: {#each l.state.data.missedBy as a, i}{#if i}, {/if}<Addr address={a} />{/each}{/if}</div>
        {/if}
        {#if b.finalized !== undefined}
          <div class="k">Finalized</div>
          <div>{b.finalized ? "yes" : "not yet"}</div>
        {/if}
        <div class="k">Fees</div>
        <div><Amount value={b.forged.fee} />{#if b.forged.burned && b.forged.burned !== "0"} <span class="faint">· burned <Amount value={b.forged.burned} /></span>{/if}</div>
        <div class="k">Reward</div>
        <div><Amount value={b.forged.reward} /></div>
        {#if b.forged.payout && b.forged.payout !== "0"}
          <div class="k">Forger payout</div>
          <div><Amount value={b.forged.payout} /></div>
        {/if}
        {#if l.state.data?.payouts?.credits.length}
          <div class="k">Paid to</div>
          <div>{#each l.state.data.payouts.credits as c, i}{#if i}, {/if}<Addr address={c.address} /> <Amount value={c.amount} />{/each}</div>
        {/if}
        <div class="k">Previous block</div>
        <div class="mono break"><a href="#/block/{b.height - 1}">{b.previous}</a></div>
        <div class="k">Size</div>
        <div>{formatInt(b.size ?? 0)} bytes <span class="faint">· payload {formatInt(b.payload.length)} bytes</span></div>
        <div class="k">Payload root</div>
        <div class="mono break faint">{b.roots?.payload}</div>
        <div class="k">Witness root</div>
        <div class="mono break faint">{b.roots?.witness}</div>
        <div class="k">Economics hash</div>
        <div class="mono break faint">{b.roots?.economics}</div>
      </div>
    </div>
    {#if l.state.data && l.state.data.txs.length}
      <h2 style="margin:24px 0 12px">Transactions</h2>
      <div class="card"><TxTable txs={l.state.data.txs} showBlock={false} /></div>
    {/if}
  {/if}
</div>

<style>
  .nav {
    display: flex;
    gap: 8px;
  }
  .nav a:hover {
    text-decoration: none;
  }
</style>

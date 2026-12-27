<script lang="ts">
  import { onDestroy } from "svelte";
  import Addr from "../components/Addr.svelte";
  import Amount from "../components/Amount.svelte";
  import Copy from "../components/Copy.svelte";
  import { indexer, notFound, relay } from "../lib/api";
  import { attachTimes } from "../lib/blocktimes";
  import { live, onGap, onNewBlocks } from "../lib/live.svelte";
  import { loader } from "../lib/loader.svelte";
  import { delegateByName } from "../lib/delegates.svelte";
  import { ago, formatDate, formatInt } from "../lib/format";
  import { txMove, txTypeDetail, txTypeHint, txTypeName, txTypeTone, txVotes } from "../lib/txinfo";
  import SeedbedRows, { SEEDBED_KINDS } from "../components/SeedbedRows.svelte";
  import { loadAssets, unitsText } from "../lib/assets.svelte";
  import { mapTx } from "../lib/ice";
  import { claimSources, isClaim } from "../lib/lockcache.svelte";

  let { id }: { id: string } = $props();

  const l = loader(async (signal) => {
    const hash = id.toLowerCase();
    const r = await indexer("/search/transactions", { transaction_identifier: { hash }, limit: 1 }, "interactive", signal);
    const e = (r.transactions ?? [])[0];
    if (e) {
      const t = mapTx(e.transaction, e.block_identifier?.hash, Number(e.block_identifier?.index));
      await attachTimes([t], signal);
      return { tx: t, pending: false };
    }
    // not in a block yet: maybe in the pool
    try {
      const p = await relay("/mempool/transaction", { transaction_identifier: { hash } }, "interactive", signal);
      return { tx: mapTx(p.transaction, "", undefined), pending: true };
    } catch (err) {
      if (notFound(err)) throw new Error("Not found");
      throw err;
    }
  });
  l.run();
  onDestroy(() => l.destroy());
  // pending -> confirmed
  const off = onNewBlocks((_b, txs) => {
    if (l.state.data?.pending && txs.some((t) => t.id === id.toLowerCase())) l.run(true);
  });
  onDestroy(off);
  onDestroy(onGap(() => l.state.data?.pending && l.run(true)));

  const t = $derived(l.state.data?.tx);
  const pending = $derived(l.state.data?.pending);
  const confirmations = $derived(t?.height && live.tip ? Math.max(1, live.tip.height - t.height + 1) : (t?.confirmations ?? 0));
  /** credits to others (transfers: the outputs; a native asset's come from the body) */
  const outputs = $derived(
    !t ? [] : t.asset && t.typeName === "TRANSFER"
      ? ((t.body?.outputs ?? []) as any[]).map((o) => ({ address: String(o.recipient), amount: String(o.amount) }))
      : t.credits.filter((c) => c.address !== t.sender),
  );
  const mv = $derived(t ? txMove(t) : null);
  /** Seedbed kinds lay out their own amounts; claims and refunds also show what they released */
  const showAmount = $derived(!!t && (!SEEDBED_KINDS.has(t.typeName) || ["TIME_LOCK_CLAIM", "HTLC_CLAIM", "HTLC_REFUND"].includes(t.typeName)));
  // asset names and decimals for anything that names a native asset
  $effect(() => {
    if (t && (t.asset || SEEDBED_KINDS.has(t.typeName))) void loadAssets().catch(() => {});
  });
  const votes = $derived(t?.typeName === "VOTE" ? txVotes(t) : []);
  const bodyExtra = $derived(t?.body && !["TRANSFER", "VOTE"].includes(t.typeName) && !SEEDBED_KINDS.has(t.typeName) ? t.body : null);
</script>

{#snippet moved(v: string | bigint)}
  {#if mv?.asset}<span class="num">{unitsText(v, mv.asset.decimals)}</span> <span class="muted" title={mv.asset.id}>{mv.asset.symbol}</span>{:else}<Amount value={v} />{/if}
{/snippet}

<div class="page">
  <div class="page-head">
    <div>
      <h1>{t ? txTypeName(t) : "Transaction"}{#if t && txTypeDetail(t)}{" "}<span class={txTypeTone(t)}>{txTypeDetail(t)}</span>{/if}</h1>
      {#if t}<p>{pending ? "Waiting for a block" : t.timestamp ? `Confirmed ${ago(t.timestamp.unix, live.now)}` : "Confirmed"}</p>{/if}
    </div>
    {#if t}
      {#if pending}<span class="pill warn"><span class="dot"></span>Pending</span>
      {:else}<span class="pill green">{formatInt(confirmations)} confirmations</span>{/if}
    {/if}
  </div>

  {#if l.state.error}
    <div class="notice" class:error={l.state.error !== "Not found"}>{l.state.error === "Not found" ? "No transaction with this ID." : l.state.error}</div>
  {:else if !t}
    <div class="notice">Loading…</div>
  {:else}
    <div class="card">
      <div class="kv">
        <div class="k">ID</div>
        <div class="mono break">{t.id} <Copy text={t.id} /></div>
        {#if !pending}
          <div class="k">Block</div>
          <div>{#if t.height}<a href="#/block/{t.height}">#{formatInt(t.height)}</a>{/if} <a class="mono faint break" href="#/block/{t.blockId}">{t.blockId}</a></div>
          {#if t.timestamp}
            <div class="k">Time</div>
            <div>{formatDate(t.timestamp.unix)} <span class="faint">({ago(t.timestamp.unix, live.now)})</span></div>
          {/if}
        {/if}
        <div class="k">Type</div>
        <div title={txTypeHint(t)}>{txTypeName(t)}{#if txTypeDetail(t)}{" "}<span class={txTypeTone(t)}>{txTypeDetail(t)}</span>{/if}</div>
        {#if isClaim(t)}
          {@const src = claimSources(t)}
          <div class="k">From</div>
          <div>{#if src === undefined}<span class="faint">loading…</span>{:else if src.length}{#each src as a, i}{#if i}<br />{/if}<Addr address={a} full />{/each}<div class="faint small">locked it; claimed by the recipient below</div>{:else}<span class="faint">unknown</span>{/if}</div>
          <div class="k">To</div>
          <div><Addr address={t.sender} full /></div>
        {:else}
          <div class="k">From</div>
          <div><Addr address={t.sender} full /></div>
        {/if}
        {#if !isClaim(t) && outputs.length > 1}
          <div class="k">Recipients</div>
          <div>{outputs.length} outputs, total {@render moved(mv?.amount ?? 0n)}</div>
        {:else if !isClaim(t) && outputs.length === 1}
          <div class="k">To</div>
          <div><Addr address={outputs[0].address} full /></div>
        {:else if !isClaim(t) && t.recipient}
          <div class="k">To</div>
          <div><Addr address={t.recipient} full /></div>
        {/if}
        {#if !pending}
          <div class="k">Status</div>
          <div><span class="green">Success</span></div>
        {/if}
        {#if t.typeName === "VOTE"}
          <div class="k">Votes</div>
          <div>
            {#if !votes.length}<span class="pill red">Vote withdrawn</span>{/if}
            {#each votes as v}
              {@const d = delegateByName(v.validator)}
              <span class="pill green" style="margin:0 6px 6px 0">
                {#if d}<a href="#/wallet/{d.address}">{v.validator}</a>{:else}{v.validator}{/if}
                <span class="faint">{v.basisPoints / 100}%</span>
              </span>
            {/each}
          </div>
        {/if}
        {#if SEEDBED_KINDS.has(t.typeName)}
          <SeedbedRows {t} />
        {:else if t.asset}
          <div class="k">Asset</div>
          <div><a href="#/asset/{t.asset.id}"><b>{t.asset.symbol}</b></a> <span class="mono faint break small">{t.asset.id}</span></div>
        {/if}
        {#if showAmount}
          <div class="k">Amount</div>
          <div>{@render moved(mv?.amount ?? 0n)}</div>
        {/if}
        <div class="k">Fee</div>
        <div><Amount value={t.fee} decimals={18} /></div>
        {#if t.vendorField}
          <div class="k">Memo</div>
          <div class="break">{t.vendorField}</div>
        {/if}
        <div class="k">Nonce</div>
        <div>{t.nonce}</div>
        {#if t.size}
          <div class="k">Size</div>
          <div>{formatInt(t.size)} bytes</div>
        {/if}
        {#if t.witness?.length}
          <div class="k">Signed by</div>
          <div class="faint">{#each t.witness as w, i}{#if i}<br />{/if}{w.key_id ? "account key" : `member ${w.member}`} · ML-DSA-65 · {formatInt(w.signature_length)} bytes{#if w.key_id} <span class="mono break">({w.key_id})</span>{/if}{/each}</div>
        {/if}
        {#if bodyExtra}
          <div class="k">Details</div>
          <div><pre class="mono">{JSON.stringify(bodyExtra, null, 2)}</pre></div>
        {/if}
      </div>
    </div>

    {#if outputs.length > 1}
      <h2 style="margin:24px 0 12px">Outputs</h2>
      <div class="card table-wrap">
        <table>
          <thead><tr><th>#</th><th>Recipient</th><th class="right">Amount</th></tr></thead>
          <tbody>
            {#each outputs as p, i}
              <tr>
                <td class="faint">{i + 1}</td>
                <td><Addr address={p.address} full /></td>
                <td class="right">{@render moved(p.amount)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  {/if}
</div>
<style>
  .small {
    font-size: 0.85em;
  }
  pre {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-all;
    color: var(--muted);
  }
</style>

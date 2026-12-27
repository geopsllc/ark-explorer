<script lang="ts">
  import Sym from "./Sym.svelte";
  import Addr from "./Addr.svelte";
  import { live } from "../lib/live.svelte";
  import { ago, agoShort, arkCompact, formatInt, shortAddress } from "../lib/format";
  import { txMove, txTypeDetail, txTypeHint, txTypeName, txTypeTone, txVotes } from "../lib/txinfo";
  import { unitsText } from "../lib/assets.svelte";
  import type { Transaction } from "../lib/types";
  import { claimSources, isClaim } from "../lib/lockcache.svelte";

  let { txs, me = "", showBlock = true, flashNew = false }: { txs: Transaction[]; me?: string; showBlock?: boolean; flashNew?: boolean } = $props();

  function recipients(t: Transaction): string[] {
    // a claim pays its signer
    if (isClaim(t)) return [t.sender];
    const others = [...new Set(t.credits.filter((c) => c.address !== t.sender).map((c) => c.address))];
    return t.recipient ? [t.recipient] : others;
  }
</script>

<div class="table-wrap">
  <table>
    <thead>
      <tr>
        <th>ID</th>
        <th class="t-age">Age</th>
        <th class="t-type">Type</th>
        <th class="t-from">From</th>
        <th class="t-to">To</th>
        <th class="right">Amount</th>
        <th class="right t-fee">Fee</th>
        {#if showBlock}<th class="right t-block">Block</th>{/if}
      </tr>
    </thead>
    <tbody>
      {#each txs as t (t.id)}
        {@const rec = recipients(t)}
        {@const mv = txMove(t, me)}
        {@const amt = mv.amount}
        <tr class:flash={flashNew && t.height === live.tip?.height}>
          <td class="nowrap"><a class="mono" href="#/transaction/{t.id}" title={t.id}><span class="id-long">{shortAddress(t.id, 6)}</span><span class="id-short">{shortAddress(t.id, 4)}</span></a><span class="t-typeinline faint"> · {txTypeName(t)}{#if txTypeDetail(t)}{" "}<span class={txTypeTone(t)}>{txTypeDetail(t)}</span>{/if}</span></td>
          <td class="muted t-age">{#if t.timestamp}<span class="wide-only">{ago(t.timestamp.unix, live.now)}</span><span class="narrow-only">{agoShort(t.timestamp.unix, live.now)}</span>{:else}<span class="faint">–</span>{/if}</td>
          <td class="t-type">
            <span class="trunc" style="--trunc:230px" title={txTypeHint(t)}>{txTypeName(t)}{#if txTypeDetail(t)}{" "}<span class={txTypeTone(t)}>{txTypeDetail(t)}</span>{/if}
            {#if t.typeName === "VOTE"}
              {@const v = txVotes(t)}
              {#if v.length}<span class="vote green" title={v.map((x) => `${x.validator} ${x.basisPoints / 100}%`).join(", ")}>{v.length} validators</span>{/if}
            {/if}{#if t.asset}<span class="vote green" title={t.asset.id}>{t.asset.symbol}</span>{/if}</span>
          </td>
          <td class="t-from"><span class="trunc" style="--trunc:150px">
            {#if isClaim(t)}
              {@const src = claimSources(t)}
              {#if src === undefined}<span class="faint">…</span>{:else if src.length === 1}<Addr address={src[0]} self={me} />{:else if src.length > 1}<span class="muted">{src.length} senders</span>{:else}<span class="faint">–</span>{/if}
            {:else}<Addr address={t.sender} self={me} />{/if}
          </span></td>
          <td class="t-to"><span class="trunc" style="--trunc:150px">
            {#if rec.length > 1}
              <span class="muted">{rec.length} recipients</span>
            {:else if rec.length === 1}
              <Addr address={rec[0]} self={me} />
            {:else}<span class="faint">–</span>{/if}
          </span></td>
          <td class="right" class:green={me && amt > 0n} class:red={me && amt < 0n}>
            {#if amt === 0n}<span class="faint">0</span>{:else}{me && amt > 0n ? "+" : ""}{me && amt < 0n ? "-" : ""}{#if mv.asset}{unitsText(amt < 0n ? -amt : amt, mv.asset.decimals, 2)}<span class="asym" title={mv.asset.id}>{mv.asset.symbol}</span>{:else}{arkCompact(amt < 0n ? -amt : amt)}<Sym />{/if}{/if}
          </td>
          <td class="right muted t-fee">{arkCompact(t.fee)}<Sym /></td>
          {#if showBlock}
            <td class="right t-block">{#if t.height}<a href="#/block/{t.height}">{formatInt(t.height)}</a>{:else}<a href="#/block/{t.blockId}">view</a>{/if}</td>
          {/if}
        </tr>
      {:else}
        <tr><td colspan="8" class="muted">No transactions.</td></tr>
      {/each}
    </tbody>
  </table>
</div>

<style>
  /* a native asset's symbol after its amount, like the ROOT glyph but in text */
  .asym {
    margin-left: 0.3em;
    color: var(--muted);
    letter-spacing: 0.02em;
  }
  /* columns drop out least-important first (natural table width ~880px) */
  .t-typeinline,
  .id-short {
    display: none;
  }
  @media (max-width: 430px) {
    .id-long {
      display: none;
    }
    .id-short {
      display: inline;
    }
  }
  @media (max-width: 955px) {
    .t-block {
      display: none;
    }
  }
  @media (max-width: 855px) {
    .t-fee {
      display: none;
    }
  }
  @media (max-width: 770px) {
    .t-from {
      display: none;
    }
  }
  @media (max-width: 620px) {
    .t-to {
      display: none;
    }
  }
  @media (max-width: 500px) {
    .t-type {
      display: none;
    }
    .t-typeinline {
      display: inline;
    }
  }
  @media (max-width: 380px) {
    .t-age {
      display: none;
    }
  }

  .vote {
    margin-left: 6px;
  }
</style>

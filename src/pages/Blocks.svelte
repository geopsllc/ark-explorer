<script lang="ts">
  import Sym from "../components/Sym.svelte";
  import { onDestroy, untrack } from "svelte";
  import Addr from "../components/Addr.svelte";
  import Pager from "../components/Pager.svelte";
  import { indexer } from "../lib/api";
  import { live } from "../lib/live.svelte";
  import { loader } from "../lib/loader.svelte";
  import { route, setQuery } from "../lib/router.svelte";
  import { ago, agoShort, arkCompact, formatInt } from "../lib/format";
  import { mapSummary } from "../lib/ice";
  import type { Block } from "../lib/types";

  const SIZE = 25;
  const page = $derived(Math.max(1, parseInt(route.query.page ?? "1", 10) || 1));
  // deeper pages are pinned to the height they were opened at, so rows don't shift under you
  let anchor = $state(parseInt(route.query.from ?? "0", 10) || 0);

  // block lists are read by height range (one request per page; one block more for the gap below the last row)
  const l = loader(async (signal) => {
    const top = anchor || live.tip?.height || 0;
    const hi = top - (page - 1) * SIZE;
    const lo = Math.max(1, hi - SIZE);
    if (hi < 1) return [] as Block[];
    const body = await indexer("/search/blocks", { min_block: lo, max_block: hi, limit: SIZE + 1 }, "interactive", signal);
    return ((body.blocks ?? []) as any[]).map((b) => mapSummary(b, live.tip?.height ?? 0));
  });
  onDestroy(() => l.destroy());

  // reload only when the page changes (not on every new block)
  const hasTip = $derived(!!live.tip);
  $effect(() => {
    if (page > 1 && hasTip) {
      untrack(() => {
        if (!anchor) {
          anchor = live.tip!.height;
          setQuery({ from: anchor });
        }
        l.run();
      });
    }
  });

  const all = $derived(page === 1 ? live.blocks.slice(0, SIZE + 1) : (l.state.data ?? []));
  /** each row with the slots missed right before it (the gap to the block below) */
  const rows = $derived(
    all.slice(0, SIZE).map((b, i) => ({ b, missed: all[i + 1] && all[i + 1].height === b.height - 1 ? b.slot - all[i + 1].slot - 1 : b.height === 1 ? 0 : -1 })),
  );
  const pages = $derived(Math.ceil(Math.max(0, anchor || live.tip?.height || 0) / SIZE));

  function goPage(p: number) {
    if (p === 1) {
      anchor = 0;
      setQuery({ page: undefined, from: undefined });
    } else {
      if (!anchor && live.tip) anchor = live.tip.height;
      setQuery({ page: p, from: anchor });
    }
  }
</script>

<div class="page">
  <div class="page-head">
    <div>
      <h1>Blocks</h1>
      <p>{page === 1 ? "Latest, live" : `Below #${formatInt(anchor)}`}</p>
    </div>
  </div>
  <div class="card">
    {#if page > 1 && l.state.error}
      <div class="notice error" style="border:0">{l.state.error}</div>
    {/if}
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Height</th>
            <th>Age</th>
            <th>Forged by</th>
            <th class="right"><span class="wide-only">Transactions</span><span class="narrow-only">Txs</span></th>
            <th class="right b-amount" title="Empty slots right before this block (validators that missed their slot)">Missed</th>
            <th class="right b-fees">Fees</th>
            <th class="right b-reward">Reward</th>
          </tr>
        </thead>
        <tbody>
          {#each rows as { b, missed } (b.id)}
            <tr class:flash={page === 1 && b.height === live.tip?.height}>
              <td><a href="#/block/{b.height}">{formatInt(b.height)}</a></td>
              <td class="muted"><span class="wide-only">{ago(b.timestamp.unix, live.now)}</span><span class="narrow-only">{agoShort(b.timestamp.unix, live.now)}</span></td>
              <td><span class="trunc forger" style="--trunc:150px"><Addr address={b.generator.address} /></span></td>
              <td class="right" class:faint={!b.transactions}>{b.transactions}</td>
              <td class="right b-amount" class:faint={missed <= 0} class:warn={missed > 0}>{missed < 0 ? "–" : missed}</td>
              <td class="right muted b-fees">{arkCompact(b.forged.fee)}<Sym /></td>
              <td class="right muted b-reward">{arkCompact(b.forged.reward)}<Sym /></td>
            </tr>
          {:else}
            <tr><td colspan="7" class="muted">{l.state.loading || !live.tip ? "Loading…" : "No blocks."}</td></tr>
          {/each}
        </tbody>
      </table>
    </div>
    {#if live.tip}<Pager {page} {pages} onpage={goPage} />{/if}
  </div>
</div>

<style>
  /* columns drop out least-important first (natural table width ~690px) */
  @media (max-width: 770px) {
    .b-reward {
      display: none;
    }
  }
  @media (max-width: 640px) {
    .b-fees {
      display: none;
    }
  }
  @media (max-width: 520px) {
    .b-amount {
      display: none;
    }
  }
  @media (max-width: 420px) {
    .forger {
      --trunc: 96px !important;
    }
  }
</style>

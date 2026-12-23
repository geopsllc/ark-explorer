<script lang="ts">
  import { knownLabel, knownWallet } from "../lib/known.svelte";
  import { mapAccount, mapTx, rootBalanceOf, sameAddress } from "../lib/ice";
  import Sym from "../components/Sym.svelte";
  import { onDestroy, untrack } from "svelte";
  import Addr from "../components/Addr.svelte";
  import Amount from "../components/Amount.svelte";
  import Copy from "../components/Copy.svelte";
  import Pager from "../components/Pager.svelte";
  import TxTable from "../components/TxTable.svelte";
  import { indexer, notFound, relay } from "../lib/api";
  import { attachTimes } from "../lib/blocktimes";
  import { chain } from "../lib/chain";
  import { live, onGap, onNewBlocks } from "../lib/live.svelte";
  import { loader } from "../lib/loader.svelte";
  import { delegateByName, delegateByPk, dir, forgingHealth, missed, missedCount, missedSinceLastBlock } from "../lib/delegates.svelte";
  import { route, setQuery } from "../lib/router.svelte";
  import { ago, arkCompact, formatInt } from "../lib/format";
  import { assetOf, loadAssets, unitsText } from "../lib/assets.svelte";
  import { involves } from "../lib/txinfo";
  import { ADDRESS } from "../lib/search";
  import type { LockRow, Transaction } from "../lib/types";
  import LockTable from "../components/LockTable.svelte";
  import { listLocks } from "../lib/locks";

  let { id }: { id: string } = $props();

  type Tab = "all" | "sent" | "received" | "forged" | "voters";
  const SIZE = 25;
  const tab = $derived((route.query.tab as Tab) || "all");
  const page = $derived(Math.max(1, parseInt(route.query.page ?? "1", 10) || 1));

  // ----- wallet: one request (the relay's account details carry the balances, the vote and the name) -----
  const w = loader(async (signal) => {
    let address = id.toLowerCase();
    if (!ADDRESS.test(address)) {
      // a validator's or an account's name
      const d = delegateByName(id);
      if (d) address = d.address;
      else {
        try {
          const r = await relay("/name", { name: id.toLowerCase() }, "interactive", signal);
          address = r.name?.holder ?? r.holder;
        } catch (e) {
          if (notFound(e) || (e as any)?.status === 400) throw new Error("Not found");
          throw e;
        }
        if (!address) throw new Error("Not found");
      }
    }
    const d = await relay("/account/details", { account_identifier: { address } }, "interactive", signal);
    let balance = rootBalanceOf(d.balances);
    if (balance === undefined) {
      const b = await relay("/account/balance", { account_identifier: { address } }, "interactive", signal);
      balance = rootBalanceOf(b.balances) ?? "0";
    }
    const acc = mapAccount({ ...d, address: d.address ?? address }, balance);
    // open time locks and hash locks it sent or can claim (only when there are any): two requests
    if (acc.locks && acc.locks.asRecipient + acc.locks.asSender > 0) {
      try {
        const [out, inc] = await Promise.all([
          acc.locks.asSender ? listLocks({ state: "open", sender: acc.address }, 0, 100, "interactive", signal) : null,
          acc.locks.asRecipient ? listLocks({ state: "open", recipient: acc.address }, 0, 100, "interactive", signal) : null,
        ]);
        const byId = new Map<string, LockRow>();
        for (const l of [...(inc?.locks ?? []), ...(out?.locks ?? [])]) byId.set(l.id, l);
        acc.lockList = [...byId.values()].sort((a, b) => (b.createdHeight ?? 0) - (a.createdHeight ?? 0));
      } catch {
        /* the count still shows */
      }
    }
    return acc;
  });
  untrack(() => w.run());

  const wallet = $derived(w.state.data);
  $effect(() => {
    if (wallet?.assets.length) void loadAssets().catch(() => {});
  });
  const kw = $derived(knownWallet(wallet?.address ?? id));
  const address = $derived(wallet?.address ?? (ADDRESS.test(id.toLowerCase()) ? id.toLowerCase() : ""));
  const del = $derived(wallet?.validator);
  const delegate = $derived((void dir.version, wallet ? delegateByPk(wallet.address) : undefined));
  /** the account's vote weight split: validators by basis points */
  const votes = $derived(wallet?.votes ?? []);
  $effect(() => {
    if (wallet && id !== wallet.address) history.replaceState(null, "", `#/wallet/${wallet.address}` + (location.hash.includes("?") ? "?" + location.hash.split("?")[1] : ""));
  });

  // ----- transactions / voters (one request per tab and page) -----
  interface Voter {
    address: string;
    balance: string;
    basisPoints: number;
    weight: string;
    counts: boolean;
  }
  let totals = $state<Record<string, number>>({});
  /** what has been read of each history search, kept until its total changes */
  const histories = new Map<string, { total: number; entries: any[] }>();
  /** the newest `need` rows of one search (fewer if it has fewer), newest first */
  async function readStream(query: Record<string, unknown>, need: number, signal: AbortSignal) {
    const key = JSON.stringify(query);
    const first = await indexer("/search/transactions", { ...query, offset: 0, limit: Math.min(100, need) }, "interactive", signal);
    const total = Number(first.total_count ?? 0);
    let h = histories.get(key);
    if (!h || h.total !== total) {
      h = { total, entries: [...((first.transactions ?? []) as any[])] };
      histories.set(key, h);
    }
    while (h.entries.length < Math.min(need, h.total)) {
      const r = await indexer("/search/transactions", { ...query, offset: h.entries.length, limit: 100 }, "interactive", signal);
      const more: any[] = r.transactions ?? [];
      if (!more.length) break;
      h.entries.push(...more);
    }
    return { total: h.total, entries: h.entries.slice(0, need) };
  }
  const list = loader(async (signal) => {
    if (!address) return { txs: [] as Transaction[], voters: [] as Voter[] };
    if (tab === "voters") {
      const r = await relay("/validator/voters", { validator_identifier: { address }, offset: (page - 1) * SIZE, limit: SIZE }, "interactive", signal);
      totals.voters = Number(r.total_count ?? 0);
      const voters: Voter[] = ((r.voters ?? []) as any[]).map((v) => ({
        address: String(v.address),
        balance: String(v.balance ?? "0"),
        basisPoints: Number(v.basis_points ?? 0),
        weight: String(v.weight ?? "0"),
        counts: v.counts !== false,
      }));
      return { txs: [] as Transaction[], voters };
    }
    if (tab !== "all") {
      const who = tab === "sent" ? { sender: address } : tab === "received" ? { recipient: address } : { address, type: "REWARD" };
      const r = await indexer("/search/transactions", { ...who, offset: (page - 1) * SIZE, limit: SIZE }, "interactive", signal);
      totals[tab] = Number(r.total_count ?? 0);
      const txs = ((r.transactions ?? []) as any[]).map((e) => mapTx(e.transaction, e.block_identifier?.hash, Number(e.block_identifier?.index)));
      return { txs: await attachTimes(txs, signal), voters: [] as Voter[] };
    }
    // Block credits (a validator's reward) are not transactions anyone sent: "all" merges the
    // sender and recipient searches, which never return them (a transfer to oneself is in both:
    // kept once), so a validator's thousands of blocks don't bury its transactions.
    const need = page * SIZE;
    const streams = await Promise.all([readStream({ sender: address }, need, signal), readStream({ recipient: address }, need, signal)]);
    const seen = new Set<string>();
    const merged: any[] = [];
    for (const e of streams.flatMap((st) => st.entries).sort((a, b) => Number(b.block_identifier?.index ?? 0) - Number(a.block_identifier?.index ?? 0))) {
      const key = `${e.block_identifier?.index}|${e.transaction?.transaction_identifier?.hash}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(e);
    }
    // rows of one search past what the other has read could still sort above them: only rows
    // newer than every unfinished search's last row are certain
    const floor = Math.max(-1, ...streams.filter((st) => st.entries.length < st.total).map((st) => Number(st.entries[st.entries.length - 1]?.block_identifier?.index ?? -1)));
    const slice = merged.filter((e) => Number(e.block_identifier?.index ?? 0) >= floor).slice((page - 1) * SIZE, need);
    // exact once both are read; before that the sum, less the duplicates seen so far
    totals.all = streams.reduce((n, st) => n + st.total, 0) - (streams.reduce((n, st) => n + st.entries.length, 0) - merged.length);
    const txs = slice.map((e) => mapTx(e.transaction, e.block_identifier?.hash, Number(e.block_identifier?.index)));
    return { txs: await attachTimes(txs, signal), voters: [] as Voter[] };
  });
  $effect(() => {
    void tab;
    void page;
    if (address) untrack(() => list.run());
  });
  onDestroy(() => {
    w.destroy();
    list.destroy();
  });

  // the other tabs' counts, so they show before a tab is opened: one row of each search (the
  // voter count comes with the validator directory)
  async function loadCounts(a: string, validator: boolean) {
    const count = (who: Record<string, unknown>) =>
      indexer("/search/transactions", { ...who, offset: 0, limit: 1 }, "background").then((r) => Number(r.total_count ?? 0));
    const [sent, received, forged] = await Promise.all([
      count({ sender: a }),
      count({ recipient: a }),
      validator ? count({ address: a, type: "REWARD" }) : Promise.resolve(undefined),
    ]);
    if (a !== address) return;
    totals.sent = sent;
    totals.received = received;
    if (forged !== undefined) totals.forged = forged;
  }
  const tabCount = (k: string): number | undefined => totals[k] ?? (k === "voters" ? delegate?.voters : undefined);
  const countKey = $derived(wallet ? `${wallet.address}|${!!del}` : "");
  $effect(() => {
    if (!countKey) return;
    const a = wallet!.address;
    const v = !!del;
    untrack(() => loadCounts(a, v).catch(() => {}));
  });

  // live: refresh when a new block touches this wallet (its transactions, or a reward it earned)
  const off = onNewBlocks((blocks, txs) => {
    if (!address) return;
    const earned = blocks.some((b) => sameAddress(b.generator.address, address) && BigInt(b.forged.reward) + BigInt(b.forged.fee) > 0n);
    if (earned || txs.some((t) => involves(t, address))) refresh();
  });
  function refresh() {
    w.run(true);
    if (page === 1 && tab !== "voters") list.run(true);
    loadCounts(address, !!del).catch(() => {});
  }
  onDestroy(off);
  onDestroy(onGap(() => address && refresh()));

  // votes moved: the total follows the directory; the voters are read again (no request unless the voters tab is open, then one at most every 30 s)
  let seenVotes: string | undefined;
  let votersAt = 0;
  let votersTimer: ReturnType<typeof setTimeout> | undefined;
  function refreshVoters() {
    votersTimer = undefined;
    votersAt = Date.now();
    if (document.hidden || !address) return;
    if (tab === "voters") list.run(true);
    else delete totals.voters; // the directory's count follows the votes
  }
  $effect(() => {
    const v = delegate?.votes;
    untrack(() => {
      if (v === undefined || v === seenVotes) return;
      if (seenVotes !== undefined) votersTimer ??= setTimeout(refreshVoters, Math.max(0, votersAt + 30_000 - Date.now()));
      seenVotes = v;
    });
  });
  onDestroy(() => clearTimeout(votersTimer));

  const pages = $derived(Math.max(1, Math.ceil((totals[tab] ?? 0) / SIZE)));
  const isActive = $derived(!!delegate && !delegate.isResigned && delegate.rank > 0 && delegate.rank <= chain.activeDelegates);
  const healthMissed = $derived(delegate ? (void missed.lastMissed, void live.now, missedSinceLastBlock(delegate)) : 0);
  const healthState = $derived(delegate ? (void missed.lastMissed, void live.now, forgingHealth(delegate)) : "forging");
  const voteShare = (v: Voter) => (delegate && BigInt(delegate.votes) > 0n ? ((Number((BigInt(v.weight) * 10000n) / BigInt(delegate.votes)) / 100).toFixed(2) + "%") : "");
  const authText: Record<string, string> = { none: "No transaction yet (the key shows with the first one)", key: "Single key (ML-DSA-65)", key_and_second: "Key and second key", multisig: "Multisignature" };
  const tabs = $derived([
    { key: "all", label: "Transactions" },
    { key: "sent", label: "Sent" },
    { key: "received", label: "Received" },
    ...(del ? [{ key: "forged", label: "Forged" }, { key: "voters", label: "Voters" }] : []),
  ]);
</script>

<div class="page">
  <div class="page-head">
    <div style="min-width:0">
      <h1>{del?.name || wallet?.name || kw?.name || "Wallet"}</h1>
      <p class="mono break head-addr">{wallet?.address ?? id} {#if wallet}<Copy text={wallet.address} />{/if}</p>
    </div>
    {#if del}
      <div>
        {#if del.status !== "active"}<span class="pill red">{del.status === "resigned_temporary" ? "Resigned validator (temporarily)" : "Resigned validator"}</span>
        {:else if isActive}
          <span class="pill green" title="Seat in this round, and rank by votes">Active validator · seat {delegate?.rank}{#if delegate?.voteRank && delegate.voteRank !== delegate.rank} · rank {delegate.voteRank}{/if}</span>
        {:else}<span class="pill" title="Rank by votes; seats change one per election check">Standby validator · rank {delegate?.voteRank || "–"}</span>{/if}
        {#if delegate?.pending}<span class="pill" class:accent={delegate.pending.role === "entering"} class:warn={delegate.pending.role === "leaving"} title="Recorded by the election check at block #{delegate.pending.height}; applies at a round start">{delegate.pending.role === "entering" ? "Entering a seat" : "Leaving its seat"}</span>{/if}
      </div>
    {:else if kw}
      <div><span class="pill accent" title="Every block's reward pays a share to the protocol's donation addresses">{knownLabel(kw)}</span></div>
    {/if}
  </div>

  {#if w.state.error}
    <div class="notice" class:error={w.state.error !== "Not found"}>{w.state.error === "Not found" ? "No wallet or validator found." : w.state.error}</div>
  {:else if !wallet}
    <div class="notice">Loading…</div>
  {:else}
    <div class="stats">
      <div class="stat">
        <div class="label">Balance</div>
        <div class="value">{arkCompact(wallet.balance)}<Sym /></div>
        <div class="sub"><Amount value={wallet.balance} /></div>
      </div>
      <!-- validators can't vote on IceRoot: the tile is for ordinary wallets only -->
      {#if !del}
      <div class="stat">
        <div class="label">Voting for</div>
        <div class="value">
          {#if votes.length}{votes.length} validators{:else}<span class="faint">nobody</span>{/if}
        </div>
        {#if votes.length}<div class="sub">{votes.length > 0 ? `${(votes.reduce((s, v) => s + v.basisPoints, 0) / 100).toFixed(0)}% of its weight split` : ""}</div>{/if}
      </div>
      {/if}
      {#if del}
        <div class="stat">
          <div class="label">Votes received</div>
          <div class="value">{delegate ? arkCompact(delegate.votes) : "…"}<Sym /></div>
          <div class="sub">{delegate?.voters !== undefined ? `${formatInt(delegate.voters)} voters` : totals.voters ? `${formatInt(totals.voters)} voters` : ""}</div>
        </div>
        <div class="stat">
          <div class="label">Blocks (30 days)</div>
          <div class="value">{formatInt(delegate?.blocks.produced ?? 0)}</div>
          <div class="sub">
            {#if delegate?.blocks.last}last <a href="#/block/{delegate.blocks.last.height}">{ago(delegate.blocks.last.timestamp.unix, live.now)}</a>{/if}
          </div>
        </div>
        <div class="stat">
          <div class="label">Production</div>
          <div class="value">{delegate?.production.assigned ? `${delegate.production.approval.toFixed(2)}%` : "–"}</div>
          <div class="sub">{delegate?.production.assigned ? `${formatInt(delegate.production.forged ?? 0)} of ${formatInt(delegate.production.assigned)} slots` : "no slot yet"}</div>
        </div>
        {#if isActive}
          <div class="stat">
            <div class="label">Missed ({missed.windowHours} h)</div>
            <div class="value" class:warn={missedCount(wallet.address) > 0}>{missedCount(wallet.address)}</div>
            <div class="sub">
              {#if healthState === "unknown"}<span class="faint">checking recent blocks…</span>{:else if healthState === "forging"}<span class="green">forging</span>{:else if healthState === "missed"}<span class="warn">missed {healthMissed > 1 ? `last ${healthMissed} slots` : "last slot"}</span>{:else}<span class="red" title={`${healthMissed} missed slots in a row`}>dead</span> <span class="faint">· {healthMissed} in a row</span>{/if}
              {#if !missed.ready} · scanning {Math.round(missed.progress * 100)}%{/if}
            </div>
          </div>
        {/if}
      {/if}
    </div>

    <div class="card" style="margin-bottom:18px">
      <div class="kv">
        {#if wallet.name}
          <div class="k">Name</div>
          <div>{wallet.name}</div>
        {/if}
        <div class="k">Nonce</div>
        <div>{wallet.nonce}</div>
        <div class="k">Signing</div>
        <div>{wallet.multisig ? `Multisignature: ${wallet.multisig.threshold} of ${wallet.multisig.members}` : (authText[wallet.auth] ?? wallet.auth)}</div>
        {#if votes.length}
          <div class="k">Vote</div>
          <div class="votes">
            {#each votes as v}
              {@const d = delegateByName(v.validator)}
              <span class="pill" style="margin:0 6px 6px 0">{#if d}<a href="#/wallet/{d.address}">{v.validator}</a>{:else}{v.validator}{/if} <span class="faint">{v.basisPoints / 100}%</span></span>
            {/each}
          </div>
        {/if}
        {#if wallet.locks && wallet.locks.asRecipient + wallet.locks.asSender > 0 && !wallet.lockList}
          <div class="k">Open locks</div>
          <div>{wallet.locks.asRecipient} to claim · {wallet.locks.asSender} sent</div>
        {/if}
        {#if delegate}
          <div class="k">Registered</div>
          <div>{#if delegate.registrationHeight}at block <a href="#/block/{delegate.registrationHeight}">#{formatInt(delegate.registrationHeight)}</a>{/if}{#if delegate.selfFundedBp !== undefined}<span class="faint">&nbsp;· {(delegate.selfFundedBp / 100).toFixed(2)}% of its votes self-funded</span>{/if}</div>
        {/if}
      </div>
    </div>

    {#if wallet.assets.length}
      <div class="card" style="margin-bottom:18px">
        <div class="card-head"><h2>Assets <span class="faint">{wallet.assets.length}</span></h2></div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Asset</th><th class="hide-sm">Asset ID</th><th class="right">Balance</th></tr></thead>
            <tbody>
              {#each wallet.assets as a (a.id)}
                {@const info = assetOf(a.id)}
                <tr>
                  <td><a href="#/asset/{a.id}"><b>{a.symbol}</b></a>{#if info?.name && info.name !== a.symbol}<span class="muted">&nbsp;· {info.name}</span>{/if}</td>
                  <td class="hide-sm"><span class="mono faint">{a.id.slice(0, 10)}…{a.id.slice(-6)}</span> <Copy text={a.id} /></td>
                  <td class="right"><span class="num">{unitsText(a.balance, a.decimals)}</span> <span class="muted">{a.symbol}</span></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </div>
    {/if}

    {#if wallet.lockList?.length}
      <div class="card" style="margin-bottom:18px">
        <div class="card-head"><h2>Open locks <span class="faint">{wallet.lockList.length}</span></h2></div>
        <LockTable locks={wallet.lockList} me={wallet.address} />
      </div>
    {/if}

    <div class="card">
      <div class="card-head">
        <div class="seg">
          {#each tabs as t}
            <button class:on={tab === t.key} onclick={() => setQuery({ tab: t.key === "all" ? undefined : t.key, page: undefined })}>
              {t.label}{#if tabCount(t.key) !== undefined}<span class="count faint hide-xs">{formatInt(tabCount(t.key)!)}</span>{/if}
            </button>
          {/each}
        </div>
      </div>
      {#if list.state.error}
        <div class="notice error" style="border:0">{list.state.error}</div>
      {:else if list.state.loading && !list.state.data}
        <div class="notice" style="border:0">Loading…</div>
      {:else if tab === "voters"}
        <div class="table-wrap">
          <table>
            <thead><tr><th>Voter</th><th class="right">Balance</th><th class="right hide-xs" title="Share of the voter's weight given to this validator">Split</th><th class="right"><span class="wide-only">Share of votes</span><span class="narrow-only" title="Share of votes">%</span></th></tr></thead>
            <tbody>
              {#each list.state.data?.voters ?? [] as v (v.address)}
                <tr>
                  <td><Addr address={v.address} full /></td>
                  <td class="right"><Amount value={v.balance} decimals={2} /></td>
                  <td class="right muted hide-xs">{v.basisPoints / 100}%</td>
                  <td class="right muted" title={v.counts ? "" : "Carries no weight: above the supply threshold at the round's snapshot"}>{v.counts ? voteShare(v) : "–"}</td>
                </tr>
              {:else}
                <tr><td colspan="4" class="muted">No voters.</td></tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else}
        <TxTable txs={list.state.data?.txs ?? []} me={wallet.address} showBlock={false} />
      {/if}
      {#if (totals[tab] ?? 0) > SIZE}<Pager {page} {pages} onpage={(p) => setQuery({ page: p === 1 ? undefined : p })} />{/if}
    </div>
  {/if}
</div>

<style>
  .head-addr {
    color: var(--text);
  }
</style>

<script lang="ts">
  import { knownWallet } from "../lib/known.svelte";
  import Sym from "../components/Sym.svelte";
  import { onDestroy, untrack } from "svelte";
  import Addr from "../components/Addr.svelte";
  import Amount from "../components/Amount.svelte";
  import Copy from "../components/Copy.svelte";
  import Pager from "../components/Pager.svelte";
  import TxTable from "../components/TxTable.svelte";
  import { ApiError, get, pagedNewestFirst } from "../lib/api";
  import { chain } from "../lib/chain";
  import { live, onNewBlocks } from "../lib/live.svelte";
  import { loader } from "../lib/loader.svelte";
  import { delegateByPk, dir, forgingHealth, missed, missedSinceLastBlock } from "../lib/delegates.svelte";
  import { route, setQuery } from "../lib/router.svelte";
  import { ago, arkCompact, formatInt } from "../lib/format";
  import { involves } from "../lib/txinfo";
  import type { Transaction, Wallet } from "../lib/types";

  let { id }: { id: string } = $props();

  type Tab = "all" | "sent" | "received" | "voters";
  const SIZE = 25;
  const tab = $derived((route.query.tab as Tab) || "all");
  const page = $derived(Math.max(1, parseInt(route.query.page ?? "1", 10) || 1));

  // ----- wallet -----
  const w = loader(async (signal) => {
    try {
      return (await get(`/wallets/${encodeURIComponent(id)}`, "interactive", signal)).data as Wallet;
    } catch (e) {
      // a valid address that never received anything is "not found" by the API
      if (e instanceof ApiError && e.status === 404 && /^[A-Za-z0-9]{34}$/.test(id)) {
        return { address: id, balance: "0", nonce: "0", attributes: {}, publicKey: null, cold: true } as Wallet & { cold: boolean };
      }
      throw e;
    }
  });
  untrack(() => w.run());

  const wallet = $derived(w.state.data);
  /** an exchange or ARK team wallet from the public known-wallets list */
  const kw = $derived(knownWallet(wallet?.address ?? id));
  // a plain address needs no lookup first: its transactions load alongside the wallet
  const address = $derived(wallet?.address ?? (/^A[1-9A-HJ-NP-Za-km-z]{33}$/.test(id) ? id : ""));
  const cold = $derived(!!(wallet as any)?.cold);
  const del = $derived(wallet?.attributes?.delegate);
  const delegate = $derived((void dir.version, wallet?.publicKey ? delegateByPk(wallet.publicKey) : undefined));
  /** votes for this validator: the directory's (kept current), else the wallet's own */
  const voteBalance = $derived(delegate?.votes ?? del?.voteBalance ?? "0");
  const votedFor = $derived(wallet?.attributes?.vote ? delegateByPk(wallet.attributes.vote) : undefined);
  // the API accepts names and public keys too: show the canonical address in the URL
  $effect(() => {
    if (wallet && id !== wallet.address) history.replaceState(null, "", `#/wallet/${wallet.address}` + (location.hash.includes("?") ? "?" + location.hash.split("?")[1] : ""));
  });

  // ----- transactions / voters -----
  let totals = $state<Record<string, number>>({});
  const list = loader(async (signal) => {
    if (!address || cold) return { txs: [] as Transaction[], voters: [] as Wallet[] };
    if (tab === "voters") {
      if (!wallet?.publicKey) return { txs: [] as Transaction[], voters: [] as Wallet[] };
      const body = await get(`/delegates/${wallet!.publicKey}/voters?page=${page}&limit=${SIZE}&orderBy=balance:desc`, "interactive", signal);
      totals.voters = body.meta?.totalCount ?? 0;
      return { txs: [] as Transaction[], voters: body.data as Wallet[] };
    }
    const suffix = tab === "all" ? "" : `/${tab}`;
    const r = await pagedNewestFirst<Transaction>(`/wallets/${address}/transactions${suffix}`, page, SIZE, totals[tab] ?? 0, signal);
    totals[tab] = r.totalCount;
    return { txs: r.data, voters: [] as Wallet[] }; // no block column: heights need throttled list queries
  });
  $effect(() => {
    void tab;
    void page;
    void cold;
    void (tab === "voters" && wallet?.publicKey); // voters need the wallet's public key
    if (address) untrack(() => list.run());
  });
  onDestroy(() => {
    w.destroy();
    list.destroy();
  });

  // every tab's count up front (one limit=1 request each), not just the tabs that were opened
  const countsAbort = new AbortController();
  onDestroy(() => countsAbort.abort());
  async function loadCounts() {
    if (!address) return;
    if (cold) {
      totals = { all: 0, sent: 0, received: 0 };
      return;
    }
    const want: [string, string][] = [
      ["all", `/wallets/${address}/transactions?limit=1`],
      ["sent", `/wallets/${address}/transactions/sent?limit=1`],
      ["received", `/wallets/${address}/transactions/received?limit=1`],
    ];
    if (del && wallet?.publicKey) want.push(["voters", `/delegates/${wallet.publicKey}/voters?limit=1`]);
    await Promise.all(
      want.map(async ([k, path]) => {
        try {
          const body = await get(path, "background", countsAbort.signal);
          if (typeof body.meta?.totalCount === "number") totals[k] = body.meta.totalCount;
        } catch {
          /* the count shows up when the tab is opened */
        }
      }),
    );
  }
  $effect(() => {
    void address;
    void cold;
    void (del && wallet?.publicKey);
    untrack(() => loadCounts());
  });

  // live: refresh when a new block touches this wallet (or it forged one)
  const off = onNewBlocks((blocks, txs) => {
    if (!address) return;
    const forged = wallet?.publicKey && blocks.some((b) => b.generator.publicKey === wallet.publicKey);
    if (forged || txs.some((t) => involves(t, address))) {
      w.run(true);
      if (page === 1 && tab !== "voters") list.run(true);
      loadCounts();
    }
  });
  onDestroy(off);

  // votes moved: the total follows the directory; the voters are read again (one request at most every 30 s, since on a busy network totals move all the time)
  let seenVotes: string | undefined;
  let votersAt = 0;
  let votersTimer: ReturnType<typeof setTimeout> | undefined;
  function refreshVoters() {
    votersTimer = undefined;
    votersAt = Date.now();
    if (document.hidden || !address) return;
    if (tab === "voters") list.run(true);
    else
      get(`/delegates/${wallet?.publicKey}/voters?limit=1`, "background", countsAbort.signal)
        .then((r) => typeof r.meta?.totalCount === "number" && (totals.voters = r.meta.totalCount))
        .catch(() => {});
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
  const healthMissed = $derived(delegate ? (void missed.lastMissed, missedSinceLastBlock(delegate)) : 0);
  const healthState = $derived(delegate ? (void missed.lastMissed, forgingHealth(delegate)) : "forging");
  const tabs = $derived([
    { key: "all", label: "Transactions" },
    { key: "sent", label: "Sent" },
    { key: "received", label: "Received" },
    ...(del ? [{ key: "voters", label: "Voters" }] : []),
  ]);
</script>

<div class="page">
  <div class="page-head">
    <div style="min-width:0">
      <h1>{del?.username ?? kw?.name ?? "Wallet"}</h1>
      <p class="mono break head-addr">{wallet?.address ?? id} {#if wallet}<Copy text={wallet.address} />{/if}</p>
    </div>
    {#if del}
      <div>
        {#if del.resigned || delegate?.isResigned}<span class="pill red">Resigned validator</span>
        {:else if isActive}
          <span class="pill green">Active validator · rank {delegate?.rank}</span>
        {:else}<span class="pill">Standby validator · rank {delegate?.rank ?? del.rank ?? "–"}</span>{/if}
      </div>
    {:else if kw}
      <div><span class="pill accent" title="Named in ARK's public known-wallets list">{kw.type === "team" ? "ARK team" : "Exchange"}</span></div>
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
      <div class="stat">
        <div class="label">Voting for</div>
        <div class="value">
          {#if votedFor}<a href="#/wallet/{votedFor.address}">{votedFor.username}</a>
          {:else if wallet.attributes?.vote}<span class="mono">{wallet.attributes.vote.slice(0, 10)}…</span>
          {:else}<span class="faint">nobody</span>{/if}
        </div>
        {#if votedFor}<div class="sub">rank {votedFor.rank}</div>{/if}
      </div>
      {#if del}
        <div class="stat">
          <div class="label">Votes received</div>
          <div class="value">{arkCompact(voteBalance)}<Sym /></div>
          <div class="sub">
            {delegate ? `${delegate.production.approval.toFixed(2)}% · ` : ""}{dir.voters[wallet.publicKey ?? ""] !== undefined
              ? `${formatInt(dir.voters[wallet.publicKey ?? ""])} voters`
              : totals.voters
                ? `${formatInt(totals.voters)} voters`
                : ""}
          </div>
        </div>
        <div class="stat">
          <div class="label">Blocks produced</div>
          <div class="value">{formatInt(delegate?.blocks.produced ?? del.producedBlocks)}</div>
          <div class="sub">
            {#if delegate?.blocks.last}last <a href="#/block/{delegate.blocks.last.height}">{ago(delegate.blocks.last.timestamp.unix, live.now)}</a>{/if}
          </div>
        </div>
        <div class="stat">
          <div class="label">Forged</div>
          <div class="value">{arkCompact(BigInt(del.forgedRewards) + BigInt(del.forgedFees))}<Sym /></div>
          <div class="sub">{arkCompact(del.forgedFees)}<Sym /> in fees</div>
        </div>
        {#if isActive}
          <div class="stat">
            <div class="label">Missed ({missed.windowHours} h)</div>
            <div class="value" class:warn={(missed.counts[wallet.publicKey ?? ""] ?? 0) > 0}>{missed.counts[wallet.publicKey ?? ""] ?? 0}</div>
            <div class="sub">
              {#if healthState === "unknown"}<span class="faint">checking recent blocks…</span>{:else if healthState === "forging"}<span class="green">forging</span>{:else if healthState === "missed"}<span class="warn">missed {healthMissed > 1 ? `last ${healthMissed} turns` : "last turn"}</span>{:else}<span class="red" title={`${healthMissed} missed turns in a row`}>dead</span> <span class="faint">· {healthMissed} in a row</span>{/if}
              {#if !missed.ready} · scanning {Math.round(missed.progress * 100)}%{/if}
            </div>
          </div>
        {/if}
      {/if}
    </div>

    <div class="card" style="margin-bottom:18px">
      <div class="kv">
        <div class="k">Public key</div>
        <div class="mono break">{wallet.publicKey ?? "not revealed yet (no outgoing transactions)"}</div>
        <div class="k">Nonce</div>
        <div>{wallet.nonce}</div>
        <div class="k">Second signature</div>
        <div>{wallet.attributes?.secondPublicKey ? "Yes" : "No"}</div>
        {#if wallet.attributes?.multiSignature}
          <div class="k">Multisignature</div>
          <div>{wallet.attributes.multiSignature.min} of {wallet.attributes.multiSignature.publicKeys.length}</div>
        {/if}
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="seg">
          {#each tabs as t}
            <button class:on={tab === t.key} onclick={() => setQuery({ tab: t.key === "all" ? undefined : t.key, page: undefined })}>
              {t.label}{#if totals[t.key] !== undefined}<span class="count faint hide-xs">{formatInt(totals[t.key])}</span>{/if}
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
            <thead><tr><th>Voter</th><th class="right">Balance</th><th class="right"><span class="wide-only">Share of votes</span><span class="narrow-only" title="Share of votes">%</span></th></tr></thead>
            <tbody>
              {#each list.state.data?.voters ?? [] as v (v.address)}
                <tr>
                  <td><Addr address={v.address} full /></td>
                  <td class="right"><Amount value={v.balance} decimals={2} /></td>
                  <td class="right muted">{BigInt(voteBalance) > 0n ? ((Number(BigInt(v.balance) * 10000n / BigInt(voteBalance)) / 100).toFixed(2) + "%") : ""}</td>
                </tr>
              {:else}
                <tr><td colspan="3" class="muted">No voters.</td></tr>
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

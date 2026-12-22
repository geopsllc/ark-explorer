<script lang="ts">
  // Hidden page (#/shares, or type "shares" in search): what sharing validators really pay voters, from
  // the terms they declared on the chain and the indexer's measurement of their payouts
  // (lib/shares.svelte.ts). The table costs one request more than any other page, however many share;
  // seats and votes come with the round, which is read first, then with the live directory.
  import { onDestroy, untrack } from "svelte";
  import Sym from "../components/Sym.svelte";
  import Addr from "../components/Addr.svelte";
  import { arkToNumber, countdown, formatDate, formatInt } from "../lib/format";
  import { route, setQuery } from "../lib/router.svelte";
  import { live } from "../lib/live.svelte";
  import { chain, rewardOfRank } from "../lib/chain";
  import { delegateByAddress, dir } from "../lib/delegates.svelte";
  import { loader } from "../lib/loader.svelte";
  import { effectiveMs, followShares, inFull, intervalEnd, listed, loadDetail, loadShares, MIN_SHARE_BP, paidShare, reading, shares, type Interval, type Reading, type Sharer } from "../lib/shares.svelte";
  import type { Delegate } from "../lib/types";

  /** A vote is split: at most this much of a balance goes to one validator (vote.maxBasisPointsPerValidator). */
  const PER_VALIDATOR = 0.05;
  const MAX_PICKS = 1 / PER_VALIDATOR;

  let open = $state<string | null>(null);
  function toggle(address: string) {
    open = open === address ? null : address;
    if (open) void loadDetail(open);
  }

  const PRESETS = [1_000, 10_000, 100_000];
  let amountText = $state(route.query.amount ?? "1000");
  const amount = $derived(Math.max(0, Number(amountText.replace(/[,\s]/g, "")) || 0));
  const slice = $derived(amount * PER_VALIDATOR);
  // keep the amount in the URL (shareable); only `amount` is tracked, not the route it writes
  $effect(() => {
    const a = amount;
    untrack(() => setQuery({ amount: a === 1000 ? undefined : a }));
  });

  type SortKey = "reward" | "share" | "votes" | "voters" | "rank";
  let sort = $state<SortKey>("reward");
  let desc = $state(true);
  function sortBy(k: SortKey) {
    if (sort === k) desc = !desc;
    else (sort = k), (desc = k !== "rank");
  }

  /** A seated validator; voters, production and payouts are not known until the directory is read. */
  interface Seated {
    username: string;
    rank: number;
    votes: string;
    voters?: number;
    /** part of its slots it forged, 0..1 */
    forges: number;
    payouts?: Delegate["payouts"];
  }
  const roster = $derived(new Map((live.roster?.seats ?? []).map((s): [string, Seated] => [s.address, { username: s.name, rank: s.rank, votes: s.votes, forges: 1 }])));
  function seatOf(address: string): Seated | undefined {
    if (!dir.loaded) return roster.get(address);
    const d = delegateByAddress(address);
    if (!d || !d.rank || d.isResigned) return undefined;
    return { username: d.username, rank: d.rank, votes: d.votes, voters: d.voters, forges: d.production.assigned ? d.production.approval / 100 : 1, payouts: d.payouts };
  }

  const list = loader(async (signal) => {
    await loadShares(signal);
    return true;
  });
  list.run(true);
  const unfollow = followShares(() => list.run(true));
  onDestroy(() => {
    unfollow();
    list.destroy();
  });

  const now = $derived(live.now || Date.now());
  /** to the minute: the figures do not change faster */
  const minute = $derived(Math.floor(now / 60_000) * 60_000);

  /** The producer's part of a block reward (the rest is the network's donations), from the latest blocks. */
  let payoutPart = $state(0.9);
  $effect(() => {
    const b = live.blocks.find((x) => x.forged.payout && BigInt(x.forged.reward) > 0n && !x.transactions);
    if (b) payoutPart = arkToNumber(b.forged.payout) / arkToNumber(b.forged.reward);
  });
  /** What a validator earns a day in its present seat: one block per round, at its tier's reward. */
  const forgedPerDay = (d: Seated) => (86_400 / (chain.blocktime * chain.activeDelegates)) * arkToNumber(rewardOfRank(d.rank)) * payoutPart * d.forges;

  interface Item {
    s: Sharer;
    d: Seated;
    r: Reading;
    /** part of the forged amount voters get: the declared share × how much of it was paid */
    real: number;
    day: number | null;
  }
  const items = $derived.by((): Item[] => {
    void dir.version;
    void live.roster;
    const out: Item[] = [];
    for (const s of shares.list) {
      const d = seatOf(s.address);
      const r = d && reading(s, d.payouts, minute);
      if (!d || !r || !listed(r.terms)) continue;
      const real = (r.terms.bp / 10_000) * (r.paid ?? 1);
      const day = r.state === "none" || !slice ? null : (real * forgedPerDay(d) * slice) / (arkToNumber(d.votes) + slice);
      out.push({ s, d, r, real, day });
    }
    return out;
  });
  const rows = $derived.by(() => {
    const val = (x: Item): number => {
      switch (sort) {
        case "reward": return x.day ?? -1;
        case "share": return x.real;
        case "votes": return arkToNumber(x.d.votes);
        case "voters": return x.d.voters ?? 0;
        case "rank": return x.d.rank;
      }
    };
    return [...items].sort((a, b) => (desc ? val(b) - val(a) : val(a) - val(b)) || a.d.rank - b.d.rank);
  });

  const paying = $derived(items.filter((x) => x.r.state !== "none"));
  const short = $derived(items.filter((x) => x.r.paid !== null && !inFull(x.r.paid)));
  const pctOf = (bp: number) => (bp / 100).toLocaleString("en-US", { maximumFractionDigits: 2 });
  const medianShare = $derived.by(() => {
    const l = paying.map((x) => x.r.terms.bp).sort((a, b) => a - b);
    return l.length ? pctOf(l[Math.floor(l.length / 2)]) : null;
  });
  /** the best split of a vote: 5% on each of the (at most 20) validators that pay it most */
  const best = $derived([...paying].filter((x) => x.day).sort((a, b) => b.day! - a.day!).slice(0, MAX_PICKS));
  const bestDay = $derived(best.reduce((n, x) => n + x.day!, 0));

  const fmtRoot = (n: number) => (n >= 100 ? Math.round(n).toLocaleString("en-US") : n.toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 }));
  const compact = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e4 ? Math.round(n / 1e3) + "k" : n >= 1e3 && n % 1000 === 0 ? n / 1e3 + "k" : formatInt(Math.round(n)));
  const percent = (n: number) => (n >= 1000 ? Math.round(n).toLocaleString("en-US") : n.toFixed(1)) + "%";
  const schedule = (days: number) => (days === 1 ? "daily" : days === 7 ? "weekly" : `every ${days} days`);
  const span = (days: number) => (days === 1 ? "day" : days === 7 ? "week" : `${days} days`);
  const until = (ms: number) => (ms - now > 2 * 86_400_000 ? `${Math.floor((ms - now) / 86_400_000)} days` : countdown(Math.max(0, ms - now)));
  const hours = (ms: number) => (ms - now >= 3_600_000 && ms - now <= 2 * 86_400_000 ? `${Math.floor((ms - now) / 3_600_000)}h` : until(ms));
  /** when what is owed for the oldest unpaid interval must be in */
  const dueBy = (list: Interval[] | undefined) => {
    const i = (list ?? []).filter((v) => !v.closed && !inFull(paidShare(v))).at(-1);
    return i ? i.endMs + (i.endMs - i.startMs) : 0;
  };
  /** of everything forged in the intervals that are settled or paid, the part voters got (0..1) */
  const ofForged = (list: Interval[] | undefined) => {
    const l = (list ?? []).filter((i) => i.closed || inFull(paidShare(i)));
    const pool = l.reduce((n, i) => n + arkToNumber(i.pool), 0);
    return pool ? l.reduce((n, i) => n + arkToNumber(i.credited), 0) / pool : null;
  };
</script>

<div class="page">
  <div class="page-head">
    <div>
      <h1>Reward Sharing</h1>
      <p>What validators declare on the chain and really pay their voters</p>
    </div>
    <span class="pill" title="The indexer compares every payout with what each voter was owed">Measured by the network</span>
  </div>

  {#if !shares.loaded || !(dir.loaded || live.roster)}
    <div class="notice" class:error={!!list.state.error}>{list.state.error || "Loading share data…"}</div>
  {:else}
    <div class="stats">
      <div class="stat">
        <div class="label">Sharing validators</div>
        <div class="value">{paying.length}</div>
        <div class="sub">daily, {MIN_SHARE_BP / 100}% or more</div>
      </div>
      <div class="stat">
        <div class="label">Median share</div>
        <div class="value">{medianShare ?? "–"}%</div>
        <div class="sub">to voters, of all forged</div>
      </div>
      <div class="stat">
        <div class="label">Best vote for {compact(amount)}<Sym /></div>
        <div class="value">{#if bestDay}{fmtRoot(bestDay)}<Sym />{:else}–{/if}</div>
        <div class="sub">{best.length ? `a day, 5% on each of ${best.length}` : ""}</div>
      </div>
      <div class="stat">
        <div class="label">Underpaying</div>
        <div class="value" class:red={short.length > 0}>{short.length}</div>
        <div class="sub">in the last 30 days</div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <h2>If you hold <span class="faint thin">and give each 5% of your vote</span></h2>
        <div class="calc">
          <div class="seg" role="tablist" aria-label="Amount">
            {#each PRESETS as p}
              <button class:on={amount === p} onclick={() => (amountText = String(p))}>{compact(p)}<Sym /></button>
            {/each}
          </div>
          <label class="amount">
            <input class="text num" inputmode="decimal" bind:value={amountText} aria-label="Amount you hold (ROOT)" />
            <Sym />
          </label>
        </div>
      </div>
      <div class="table-wrap">
        <table class="dense">
          <thead>
            <tr>
              <th class="right sort" onclick={() => sortBy("rank")} title="Seat" aria-sort={sort === "rank" ? (desc ? "descending" : "ascending") : undefined}>#</th>
              <th>Validator</th>
              <th class="right sort" onclick={() => sortBy("share")} title="The share of everything forged that the validator declared for its voters">Share{sort === "share" ? (desc ? " ↓" : " ↑") : ""}</th>
              <th class="right sort" onclick={() => sortBy("reward")} title="Estimated reward for giving the validator 5% of the amount above, the most one validator can get">Per day{sort === "reward" ? (desc ? " ↓" : " ↑") : ""}</th>
              <th class="right hide-sm" title="Yearly return on the 5% given to this validator, not compounded">APR</th>
              <th class="right hide-md" title="Longest wait from voting to the first payout: a payout is due within one interval after the interval it is for">First payout</th>
              <th class="right sort hide-lg" onclick={() => sortBy("voters")}>Voters{sort === "voters" ? (desc ? " ↓" : " ↑") : ""}</th>
              <th class="right sort hide-lg" onclick={() => sortBy("votes")}>Votes{sort === "votes" ? (desc ? " ↓" : " ↑") : ""}</th>
            </tr>
          </thead>
          <tbody>
            {#each rows as x (x.s.address)}
              {@const { s, d, r } = x}
              <tr class="row" class:dark={r.state === "none"} class:sel={open === s.address} onclick={() => toggle(s.address)}>
                <td class="num faint right">{d.rank}</td>
                <td>
                  <span class="name">
                    <svg class="chev" class:open={open === s.address} viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2 L6.5 5 L3.5 8" /></svg>
                    <a class="trunc" href="#/wallet/{s.address}" onclick={(e) => e.stopPropagation()}>{d.username}</a>
                    {#if r.state === "none"}<span class="pill red" title="Nothing was paid for the {r.measured} day{r.measured > 1 ? 's' : ''} settled so far">Not paying</span>
                    {:else if r.starts}<span class="pill" title="The declared terms take effect {formatDate(effectiveMs(r.terms) / 1000)}">Starts in {hours(effectiveMs(r.terms))}</span>
                    {:else if r.state === "new"}<span class="pill" title="The time to pay for its first day has not run out yet: open the row to see what it paid so far">New</span>{/if}
                  </span>
                </td>
                <td class="right share" class:faint={r.state === "none"}>
                  {pctOf(r.terms.bp)}%{#if r.paid !== null && !inFull(r.paid)}<span class="eff" title="Effective: voters were paid {(r.paid * 100).toFixed(1)}% of what the declared share comes to over the last 30 days">{Math.floor(x.real * 100)}% eff.</span>{/if}
                </td>
                <td class="right">
                  {#if x.day === null}<span class="faint">–</span>
                  {:else}{fmtRoot(x.day)}<Sym />{/if}
                </td>
                <td class="right muted hide-sm">{x.day && slice ? percent(((x.day * 365) / slice) * 100) : "–"}</td>
                <td class="right muted hide-md">≤ {r.terms.days * 2 + (r.starts ? Math.ceil((effectiveMs(r.terms) - now) / 86_400_000) : 0)} d</td>
                <td class="right hide-lg">{d.voters === undefined ? "…" : formatInt(d.voters)}</td>
                <td class="right hide-lg">{compact(arkToNumber(d.votes))}<Sym /></td>
              </tr>
              {#if open === s.address}
                {@const more = shares.details[s.address]}
                {@const split = ofForged(more?.intervals)}
                {@const due = dueBy(more?.intervals)}
                <tr class="details">
                  <td colspan="8">
                    <div class="kv">
                      <div class="k">Share</div>
                      <div>
                        {pctOf(r.terms.bp)}% declared
                        {#if r.paid !== null}<span class="faint">· voters were paid <span class={inFull(r.paid) ? "green" : "warn"}>{(Math.floor(r.paid * 1000) / 10).toFixed(r.paid >= 1 ? 0 : 1)}%</span> of it over {r.measured} settled day{r.measured > 1 ? "s" : ""}</span>
                        {:else if !r.starts}<span class="faint">· nothing settled yet</span>{/if}
                      </div>
                      {#if split !== null}
                        <div class="k">Split of forged</div>
                        <div><span class="green">{(split * 100).toFixed(1)}% voters</span> · <span class="muted">{Math.max(0, 100 - split * 100).toFixed(1)}% kept</span></div>
                      {/if}
                      <div class="k">Forges</div>
                      <div>{fmtRoot(forgedPerDay(d))}<Sym /> a day <span class="faint">in its present seat, {fmtRoot(forgedPerDay(d) * x.real)} of it for voters</span></div>
                      <div class="k">Payouts</div>
                      <div>
                        {schedule(r.terms.days)}
                        <span class="faint">
                          {#if r.starts}· from {formatDate(effectiveMs(r.terms) / 1000)}
                          {:else}· this {span(r.terms.days)} ends in {until(intervalEnd(r.terms.days, now, chain.epochMs))} and is to be paid within a {span(r.terms.days)} after{/if}
                        </span>
                        {#if more?.error}<div class="faint">Its payouts could not be read: {more.error}</div>
                        {:else if !more?.intervals}<div class="faint">Reading its payouts…</div>
                        {:else if more.intervals.length}
                          <div class="runs">
                            {#each more.intervals.slice(0, 7) as i (i.startMs)}
                              {@const p = paidShare(i)}
                              <span
                                class="pill"
                                class:warn={i.closed && !inFull(p) && p > 0}
                                class:red={i.closed && p === 0}
                                title="{formatDate(i.startMs / 1000)} – {formatDate(i.endMs / 1000)}: owed {fmtRoot(arkToNumber(i.expected))}, paid {fmtRoot(arkToNumber(i.credited))}{i.closed ? '' : ', can still be paid'}"
                              >{#if !i.closed && p === 0}due{:else}<span>{fmtRoot(arkToNumber(i.credited))}<Sym /></span>{/if}</span>
                            {/each}
                          </div>
                        {/if}
                      </div>
                      {#if due && !r.starts}
                        <div class="k">Next payout</div>
                        <div>due by {formatDate(due / 1000)}</div>
                      {/if}
                      {#if r.next}
                        <div class="k">Changes to</div>
                        <div>
                          <span class={r.next.bp < r.terms.bp ? "warn" : "green"}>{pctOf(r.next.bp)}% {schedule(r.next.days)}</span>
                          <span class="faint">from {formatDate(effectiveMs(r.next) / 1000)}</span>
                        </div>
                      {/if}
                      <div class="k">Pays from</div>
                      <div><Addr address={r.terms.payout} full /></div>
                      <div class="k">Declared</div>
                      <div><a href="#/transaction/{r.terms.txId}">in block {formatInt(r.terms.height)}</a>{#if r.terms.declaredMs}{" "}<span class="faint">on {formatDate(r.terms.declaredMs / 1000)}</span>{/if}</div>
                    </div>
                  </td>
                </tr>
              {/if}
            {:else}
              <tr><td colspan="8" class="muted">{list.state.loading ? "Loading…" : "No sharing validators found."}</td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>
    <p class="foot faint">
      A vote is split over at least 20 validators, so one gets at most 5% of what you hold. Estimates assume the validator keeps its
      present seat, share and votes, and add your 5% to its votes. Listed are the seated validators that declared {MIN_SHARE_BP / 100}% or more,
      paid daily, on the chain. The network's indexer compares their payouts of the last 30 days with what each voter was owed; a day counts once its payout can no
      longer arrive, which is a day after it ends.
    </p>
  {/if}
</div>

<style>
  h2 {
    font-size: 15px;
    margin: 0;
  }
  .thin {
    font-weight: 400;
    font-size: 13px;
  }
  .calc {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .amount {
    display: inline-flex;
    align-items: center;
  }
  .amount input {
    width: 110px;
    text-align: right;
  }
  th.sort {
    cursor: pointer;
    user-select: none;
  }
  th.sort:hover {
    color: var(--muted);
  }
  tr.row {
    cursor: pointer;
  }
  tr.sel td {
    background: var(--accent-soft);
  }
  tr.dark td {
    opacity: 0.75;
  }
  .name {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 260px;
  }
  @media (max-width: 480px) {
    .name {
      max-width: 158px;
    }
    .name .pill {
      padding: 1px 6px;
      font-size: 11px;
    }
    .calc .seg {
      display: none;
    }
    .eff {
      display: none;
    }
    table.dense :global(th),
    table.dense :global(td) {
      padding-left: 6px;
      padding-right: 6px;
    }
  }
  /* expand arrow: right when closed, down when open (the ▸/▾ glyphs drew as dots in this font) */
  .chev {
    flex: none;
    width: 12px;
    height: 12px;
    fill: none;
    stroke: var(--muted);
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
    transition: transform 0.15s;
  }
  .chev.open {
    transform: rotate(90deg);
  }
  tr.row:hover .chev,
  .chev.open {
    stroke: var(--accent, #73bfff);
  }
  .share {
    font-weight: 600;
  }
  .eff {
    margin-left: 6px;
    font-weight: 400;
    font-size: 11px;
    color: var(--warn);
  }
  tr.details > td {
    padding: 0;
    background: var(--card);
    white-space: normal;
  }
  tr.details:hover > td {
    background: var(--card);
  }
  .runs {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 6px;
  }
  .foot {
    font-size: 12px;
    margin: 12px 4px 0;
    line-height: 1.5;
  }
</style>

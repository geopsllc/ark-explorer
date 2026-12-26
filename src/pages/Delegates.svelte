<script lang="ts">
  import Sym from "../components/Sym.svelte";
  import { SYMBOL } from "../lib/site";
  import { chain, lastCheckRoundOf, nextCheckRound, roundFirstSlot, slotMs, swapRound, swapRounds } from "../lib/chain";
  import { currentSlot, live, slotStartMs as turnStartMs } from "../lib/live.svelte";
  import { dir, forgingHealth, missed, missedCount } from "../lib/delegates.svelte";
  import { ago, agoShort, arkCompact, countdown, formatInt } from "../lib/format";
  import { untrack } from "svelte";
  import type { Delegate } from "../lib/types";
  import { forgerOf, roundSlots, validatorStatus, type TurnStatus } from "../lib/roundview";

  type Mode = "rank" | "order";
  type Tab = "active" | "standby" | "resigned";

  let mode = $state<Mode>("rank"); // always opens in Seat View
  let tab = $state<Tab>("active");
  let filter = $state("");
  let page = $state(1);
  const PAGE = 50;

  const n = $derived(chain.activeDelegates);
  /** seated: a resigned validator keeps its seat (and its turns) until an election check swaps it out */
  const active = $derived(dir.list.filter((d) => d.rank > 0 && d.rank <= n));
  const standby = $derived(dir.list.filter((d) => !d.isResigned && !(d.rank > 0 && d.rank <= n)));
  const resigned = $derived(dir.list.filter((d) => d.isResigned && !(d.rank > 0 && d.rank <= n)));
  const byPk = $derived(new Map(dir.list.map((d) => [d.publicKey, d])));

  // IceRoot rounds are 53 time slots, one per seated validator (see lib/roundview.ts)
  const blockMs = $derived(chain.blocktime * 1000);
  const curSlot = $derived(currentSlot(live.now));
  const tipSlot = $derived(live.tip ? live.tip.slot : -1);
  const slotStartMs = (s: number) => turnStartMs(s, live.now);

  // ----- round status (rules and edge cases in lib/roundview.ts) -----
  type RoundStatus = TurnStatus;
  /** Seat View: one status per validator */
  const roundStatus = $derived(live.round ? validatorStatus(live.round, curSlot, tipSlot, blockMs) : new Map<string, TurnStatus>());
  const roundStatusOf = (address: string) => roundStatus.get(address);
  /** Forging View: the round's 53 slots */
  const slotRows = $derived(live.round ? roundSlots(live.round, curSlot, tipSlot, blockMs) : []);
  /** the slot running now, and the one after it (the next round's first slot is drawn from the same seats) */
  const forgingNow = $derived(live.round ? byPk.get(forgerOf(live.round, curSlot) ?? "") : undefined);
  const nextSlot = $derived(Math.floor(curSlot) + 1);
  const nextIsNewRound = $derived(!!live.round && nextSlot >= live.round.firstSlot + live.round.order.length);
  const nextUp = $derived(live.round && !nextIsNewRound ? byPk.get(forgerOf(live.round, nextSlot) ?? "") : undefined);
  const slotLeft = $derived(slotStartMs(nextSlot) - live.now);
  /** no block for 2 minutes (15 empty slots in a row): the chain has stopped, countdowns mean nothing */
  const stalled = $derived(!live.catchingUp && !!live.head && live.now - live.head.ms > 120_000);

  // ----- forging health (from missed-slot history) -----
  const health = (d: Delegate) => forgingHealth(d);
  /** null until a status is known (the last known one is kept while the scan catches up) */
  const healthCounts = $derived.by(() => {
    void missed.lastMissed;
    void missed.current;
    const c = { forging: 0, missed: 0, "not-forging": 0 };
    let known = 0;
    for (const d of active) {
      const h = health(d);
      if (h !== "unknown") (c[h]++, known++);
    }
    return known ? c : null;
  });

  const totalActiveVotes = $derived(active.reduce((s, d) => s + BigInt(d.votes), 0n));

  // ----- rows -----
  const rows = $derived.by(() => {
    if (mode === "order") {
      return slotRows
        .map(({ slot, pk, st }, i) => ({ pos: i + 1, d: byPk.get(pk), key: `s${slot}`, st }))
        .filter((r) => r.d) as { pos: number; d: Delegate; key: string; st?: RoundStatus }[];
    }
    const src = tab === "active" ? active : tab === "standby" ? standby : resigned;
    const f = filter.trim().toLowerCase();
    const list = f ? src.filter((d) => d.username.toLowerCase().includes(f) || d.address.toLowerCase() === f) : src;
    return list.map((d) => ({ pos: d.rank, d, key: d.publicKey, st: undefined as RoundStatus | undefined }));
  });
  const pages = $derived(Math.max(1, Math.ceil(rows.length / PAGE)));
  const visible = $derived(mode === "order" || tab === "active" ? rows : rows.slice((page - 1) * PAGE, page * PAGE));

  $effect(() => {
    void tab;
    void filter;
    page = 1;
  });

  // A new round reorders every row. Browsers keep the row under your eye in view ("scroll
  // anchoring") and drag the page along with it, so in forging order anchoring is off for the table
  // and the page jumps back to the top instead, where the new round begins.
  let shownRound = 0;
  $effect(() => {
    const r = live.round?.number ?? 0;
    if (r && shownRound && r !== shownRound && untrack(() => mode) === "order" && window.scrollY > 0) {
      window.scrollTo(0, 0);
    }
    if (r) shownRound = r;
  });

  // ----- seat swaps: one per election check, whatever the votes say -----
  /** the next round that opens with an election check (the current one's has run once its first block is in) */
  const checkRound = $derived.by(() => {
    void dir.version; // the election rules are re-read every round (chain is not reactive)
    const r = live.round?.number ?? 0;
    if (!r) return 0;
    const c = nextCheckRound(r);
    return c === r && (live.round?.count ?? 0) > 0 && dir.checked >= r ? c + chain.electionCheckRounds : c;
  });
  /**
   * The seating queue: waiting validators that out-rank a seated one, best first, each paired with
   * the seated one it would replace (the k-th best waiting against the k-th worst seated, the
   * resigned being the worst). One seat
   * changes per election check, and no check picks while a recorded swap waits for finality. A swap
   * takes its seat at the first round start after its check is final (normally two rounds).
   */
  const queue = $derived.by(() => {
    const r = live.round?.number ?? 0;
    if (!r || !checkRound) return new Map<string, { ms: number; round: number; check: number; recorded: boolean }>();
    const seated = active.filter((d) => (d.voteRank || d.isResigned) && d.pending?.role !== "leaving").map((d) => (d.isResigned ? 1e9 : d.voteRank!)).sort((a, b) => b - a);
    const waiting = standby.filter((d) => d.voteRank && !d.isResigned && d.pending?.role !== "entering").sort((a, b) => a.voteRank! - b.voteRank!);
    const out = new Map<string, { ms: number; round: number; check: number; recorded: boolean }>();
    const at = (round: number) => slotMs(roundFirstSlot(round));
    const every = chain.electionCheckRounds;
    const wait = swapRounds();
    let check = checkRound;
    for (const d of standby.filter((d) => d.pending?.role === "entering")) {
      const from = d.pending!.check ?? lastCheckRoundOf(r);
      const apply = swapRound(from, d.pending!.height, live.round?.confirmed ? r + 1 : r);
      out.set(d.address, { ms: at(apply), round: apply, check: from, recorded: true });
      while (check < apply) check += every; // it applies before that round's own check
    }
    waiting.forEach((d, i) => {
      if (i < seated.length && d.voteRank! < seated[i]) {
        const picked = check + i * every * Math.ceil(wait / every);
        out.set(d.address, { ms: at(picked + wait), round: picked + wait, check: picked, recorded: false });
      }
    });
    return out;
  });
  /** share of the votes on the seated validators */
  const pct = (d: Delegate) => (totalActiveVotes > 0n ? `${(Number((BigInt(d.votes) * 1_000_000n) / totalActiveVotes) / 10_000).toFixed(2)}%` : "");
</script>

<div class="page">
  <div class="page-head head3">
    <div>
      <h1>Validators</h1>
      <p>Live Monitor</p>
    </div>
    {#if live.supply !== null}
      <span class="pill supply" title="Total supply, updated with every block">Supply <b class="num">{arkCompact(live.supply)}<Sym /></b></span>
    {/if}
    <div class="seg" role="tablist" aria-label="Order">
      <button class:on={mode === "rank"} onclick={() => (mode = "rank")}>Seat View</button>
      <button class:on={mode === "order"} onclick={() => (mode = "order")}>Forging View</button>
    </div>
  </div>

  <div class="stats">
    <div class="stat">
      <div class="label">Height</div>
      <div class="value">{live.head ? formatInt(live.head.height) : "…"}</div>
      <div class="sub">{live.head ? ago(live.head.ms / 1000, live.now) : "connecting"}</div>
    </div>
    <div class="stat">
      <div class="label">Round</div>
      <div class="value">{live.round ? formatInt(live.round.number) : "…"}</div>
      <div class="sub">{live.round ? `${live.round.count} / ${n} blocks` : ""}{#if live.round && !live.round.confirmed}<span class="faint" title="Order drawn from the last round's seats; the round's first block confirms it"> · drawn</span>{/if}</div>
      {#if live.round}<div class="bar" style="margin-top:6px"><div style="width:{(Math.min(n, Math.max(0, Math.floor(curSlot) - live.round.firstSlot + 1)) / n) * 100}%"></div></div>{/if}
    </div>
    <div class="stat">
      <div class="label">Forging now</div>
      <div class="value"><a href="#/wallet/{forgingNow?.address}">{forgingNow?.username ?? "…"}</a></div>
      {#if stalled}
        <div class="sub warn" title="The chain has made no block since {live.head ? ago(live.head.ms / 1000, live.now) : ''}">chain stalled</div>
      {:else}
        <div class="sub next" title={nextUp?.username}><span>next:</span><span class="nname">{nextUp?.username ?? (nextIsNewRound ? "new round" : "…")}</span><span>in {countdown(slotLeft)}</span></div>
      {/if}
    </div>
    <div class="stat">
      <div class="label">Forging status</div>
      <div class="health">
        <div title="Forging"><div class="value green">{healthCounts ? healthCounts.forging : "…"}</div><div class="sub">forging</div></div>
        <div title="Missed their last slot"><div class="value warn">{healthCounts ? healthCounts.missed : "…"}</div><div class="sub">missed</div></div>
        <div title="Missed their slots in two rounds or more in a row"><div class="value red">{healthCounts ? healthCounts["not-forging"] : "…"}</div><div class="sub">dead</div></div>
      </div>
    </div>
    <div class="stat">
      <div class="label">Missed blocks ({missed.windowHours} h)</div>
      <div class="value">{missed.progress > 0 ? formatInt(missed.total) : "…"}</div>
      <div class="sub">
        {#if missed.ready}{Object.keys(missed.counts).length} validators{:else}scanning {Math.round(missed.progress * 100)}%{/if}
      </div>
    </div>
    <div class="stat">
      <div class="label">Active votes</div>
      <div class="value">{arkCompact(totalActiveVotes)}<Sym /></div>
      <div class="sub" title="Votes on the top {n} validators as a share of the total supply">{live.supply ? `${(Number((totalActiveVotes * 10000n) / live.supply) / 100).toFixed(2)}% of supply` : "…"}</div>
    </div>
  </div>

  <div class="card">
    <div class="card-head" class:tight={mode === "rank"}>
      {#if mode === "rank"}
        <div class="seg">
          <button class:on={tab === "active"} onclick={() => (tab = "active")}>Active<span class="count faint">{active.length}</span></button>
          <button class:on={tab === "standby"} onclick={() => (tab = "standby")}>Standby<span class="count faint">{standby.length}</span></button>
          <button class:on={tab === "resigned"} onclick={() => (tab = "resigned")}>Resigned<span class="count faint">{resigned.length}</span></button>
        </div>
        <input class="text" placeholder="Filter by name" bind:value={filter} aria-label="Filter validators" />
      {:else}
        <h2>Round {live.round ? formatInt(live.round.number) : ""}</h2>
      {/if}
    </div>
    {#if !dir.loaded}
      <div class="notice" style="border:0">Loading validators…</div>
    {:else}
      <div class="table-wrap" class:no-anchor={mode === "order"}>
        <table class="dense" class:rank={mode === "rank"}>
          <thead>
            <tr>
              <th class="narrow" title={mode === "order" ? "Position in this round" : "Seat in this round (seats change one per election check)"}>{mode === "order" ? "#" : "Seat"}</th>
              {#if mode === "order"}<th class="narrow c-rank" title="Seat in this round">Seat</th>{/if}
              <th class="narrow c-vr" title="Rank by votes (at the round's start)">Rank</th>
              <th>Validator</th>
              <th class="c-round">Round</th>
              <th class="right c-votes" title="Votes ({SYMBOL})">Votes</th>
              <th class="right c-pct" title="Share of the votes on the {n} seated validators">%</th>
              <th class="right c-voters" title="Wallets voting for the validator">Voters</th>
              <th class="right c-blocks" title="Blocks produced in the last 30 days">Blocks</th>
              <th class="right c-missed" title="Missed slots in the last {missed.windowHours} hours">Missed</th>
              <th class="right c-last" title="Time since the last forged block">Last</th>
            </tr>
          </thead>
          <tbody>
            {#each visible as { pos, d, key, st: slotSt } (key)}
              {@const st = slotSt ?? roundStatusOf(d.publicKey)}
              {@const h = st ? health(d) : null}
              {@const out = d.isResigned && !!d.seated}
              {@const off = out || (!d.isResigned && !!d.voteRank && (d.seated ? d.voteRank > n : d.voteRank <= n))}
              <tr
                class:current={st?.kind === "forging"}
                class:flash={st?.kind === "forged" && st.height === live.head?.height}
                class:dim={mode === "order" && st?.kind === "forged"}
              >
                <td class="num faint narrow">{pos || "–"}</td>
                {#if mode === "order"}<td class="num muted narrow c-rank">{d.rank}</td>{/if}
                <td
                  class="num narrow c-vr"
                  class:muted={!off}
                  class:warn={off}
                  title={out ? "Resigned: keeps its seat until an election check swaps it out" : off ? (d.seated ? `Out-ranked: ${d.voteRank} by votes, still seated until an election check swaps it out` : `Ranks ${d.voteRank} by votes: waits for an election check to take a seat`) : "Rank by votes"}
                >{d.voteRank ?? "–"}</td>
                <td>
                  <span class="name">
                    {#if h}<span class="hdot {h}" title={h === "forging" ? "Forging" : h === "missed" ? "Missed its last slot" : h === "unknown" ? "Checking recent blocks…" : "Dead: missed its last slots in a row (two rounds or more without a block)"}></span>{/if}
                    <a class="trunc" href="#/wallet/{d.address}" title={d.username}>{d.username}</a>
                  </span>
                </td>
                <td class="c-round">
                  {#if !st && queue.has(d.address)}
                    {@const q = queue.get(d.address)!}
                    <span
                      class="pill rp"
                      class:green={q.recorded}
                      class:accent={!q.recorded}
                      title={q.recorded
                        ? `Recorded: takes its seat once block #${formatInt(d.pending?.height ?? 0)} is final, expected at round ${formatInt(q.round)}`
                        : `Seat expected at round ${formatInt(q.round)}, if the check of round ${formatInt(q.check)} still ranks it in`}
                      >{countdown(q.ms - live.now)}</span
                    >
                  {:else if !st}
                    <span class="faint">–</span>
                  {:else if st.kind === "forged"}
                    <a class="pill rp green" href="#/block/{st.height}" title={`Forged block #${formatInt(st.height)}`}>{formatInt(st.height)}</a>
                  {:else if st.kind === "forging"}
                    <span class="pill rp accent" title="Its slot is running now"><span class="dot"></span>Now</span>
                  {:else if st.kind === "late"}
                    <span class="pill rp warn" title="Its slot has ended, block not seen yet"><span class="dot"></span>Late</span>
                  {:else if st.kind === "missed"}
                    <span class="pill rp red" title="Its slot passed without a block">Missed</span>
                  {:else}
                    <span class="pill rp" class:accent={st.next} title={stalled ? "Waiting: the chain has stalled" : st.next ? "Forges next" : "Time until its slot starts (slots are fixed: 8 s each)"}>{stalled ? "Waiting" : countdown(slotStartMs(st.slot) - live.now)}</span>
                  {/if}
                </td>
                <td class="right c-votes">{arkCompact(d.votes)}<Sym /></td>
                <td class="right muted c-pct">{pct(d)}</td>
                <td class="right c-voters">{dir.voters[d.publicKey] !== undefined ? formatInt(dir.voters[d.publicKey]) : ""}{#if dir.voters[d.publicKey] === undefined}<span class="skeleton" style="width:30px"></span>{/if}</td>
                <td class="right c-blocks">{formatInt(d.blocks.produced)}</td>
                <td class="right c-missed" class:warn={missedCount(d.publicKey) > 0}>{missed.progress > 0 ? missedCount(d.publicKey) : ""}</td>
                <td class="right c-last">
                  {#if d.blocks.last}
                    <a href="#/block/{d.blocks.last.height}" title="#{formatInt(d.blocks.last.height)} · {ago(d.blocks.last.timestamp.unix, live.now)}">{agoShort(d.blocks.last.timestamp.unix, live.now)}</a>
                  {:else}<span class="faint">–</span>{/if}
                </td>
              </tr>
            {:else}
              <tr><td colspan="11" class="muted">{mode === "order" ? "Loading the round…" : "No validators match."}</td></tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if mode === "rank" && tab !== "active" && pages > 1}
        <div class="pager">
          <button class="btn" disabled={page <= 1} onclick={() => page--}>Prev</button>
          <span class="muted">Page {page} of {pages}</span>
          <button class="btn" disabled={page >= pages} onclick={() => page++}>Next</button>
        </div>
      {/if}
    {/if}
  </div>
</div>

<style>
  /* wide enough: three columns with equal sides, so the supply pill sits in the middle of the whole
     row (not of the space left between title and switch); narrower, the usual wrapping head */
  @media (min-width: 620px) {
    .head3 {
      display: grid;
      grid-template-columns: 1fr auto 1fr;
    }
    .head3 > :first-child {
      grid-column: 1;
    }
    .head3 > .supply {
      grid-column: 2;
    }
    .head3 > .seg {
      grid-column: 3;
      justify-self: end;
    }
  }
  .times {
    margin-left: 4px;
    opacity: 0.75;
    font-size: 11px;
  }
  /* one line whatever the name: a long name is cut, the countdown stays (a wrap would make the tile row jump) */
  .sub.next {
    display: flex;
    gap: 0.3em;
    white-space: nowrap;
  }
  .nname {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* the tabs and filter fit in the same 52 px as the Forging View title */
  .card-head.tight {
    padding-top: 6.5px;
    padding-bottom: 6.5px;
  }
  .supply {
    font-size: 13px;
  }
  .supply b {
    color: var(--text);
    font-weight: 600;
  }
  /* each count sits above its own label */
  /* Every round pill is as wide as a block height, so the column does not resize as countdowns
     turn into forged heights during the round. */
  .no-anchor {
    overflow-anchor: none;
  }
  .rp {
    justify-content: center;
    min-width: calc(10ch + 18px);
  }
  .health {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    column-gap: 10px;
  }
  .health .sub {
    line-height: 1.25;
    overflow: visible; /* fixed labels: never cut them */
  }
  /* narrow tiles: columns as wide as their labels, spread across the tile */
  @media (max-width: 420px) {
    .health {
      grid-template-columns: repeat(3, auto);
      justify-content: space-between;
      column-gap: 6px;
    }
  }
  /* #, Rank and Seat: as narrow as their heading or a 3-digit value, centred */
  table th.narrow,
  table td.narrow {
    width: 1%;
    min-width: 4ch;
    padding-left: 6px;
    padding-right: 6px;
    text-align: center;
    white-space: nowrap;
  }
  td.warn {
    color: var(--warn);
  }
  .name {
    display: inline-flex;
    align-items: center;
    vertical-align: top;
    gap: 8px;
  }
  /* columns drop out least-important first; breakpoints from the measured natural widths */
  @media (max-width: 950px) {
    .c-rank {
      display: none;
    }
  }
  @media (max-width: 420px) {
    .c-vr {
      display: none;
    }
  }
  @media (max-width: 885px) {
    .c-pct {
      display: none;
    }
  }
  @media (max-width: 815px) {
    .c-voters {
      display: none;
    }
  }
  @media (max-width: 735px) {
    .c-blocks {
      display: none;
    }
  }
  @media (max-width: 560px) {
    .c-last {
      display: none;
    }
  }
  /* the Round header sits over the middle of its pills */
  .c-round {
    text-align: center;
  }
  /* phones: Forging View keeps the round pills, Seat View keeps the votes instead */
  @media (max-width: 480px) {
    .c-votes {
      display: none;
    }
    table.rank .c-votes {
      display: table-cell;
    }
    table.rank .c-round {
      display: none;
    }
  }
  @media (max-width: 371px) {
    .c-missed {
      display: none;
    }
  }
  .name .trunc {
    --trunc: 170px;
    font-size: 15px;
    font-weight: 500;
    line-height: 20px;
  }
  @media (max-width: 659px) {
    .name .trunc {
      --trunc: 112px;
    }
  }
  @media (max-width: 400px) {
    .name .trunc {
      --trunc: 100px;
    }
  }
  .hdot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--green);
    flex: none;
  }
  .hdot.missed {
    background: var(--warn);
  }
  .hdot.not-forging {
    background: var(--red);
  }
  .hdot.unknown {
    background: var(--faint);
    opacity: 0.6;
  }
  a.pill:hover {
    text-decoration: none;
    filter: brightness(1.15);
  }
  .pager {
    display: flex;
    gap: 10px;
    align-items: center;
    justify-content: center;
    padding: 12px;
    border-top: 1px solid var(--border);
  }
  .card-head input {
    width: 220px;
  }
  @media (max-width: 700px) {
    .card-head {
      flex-wrap: wrap;
    }
    .card-head input {
      width: 100%;
    }
  }
</style>

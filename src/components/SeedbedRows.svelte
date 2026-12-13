<script lang="ts" module>
  /** Transaction kinds this component lays out (the rest keep the raw body). */
  export const SEEDBED_KINDS = new Set([
    "ASSET_CREATE", "ASSET_METADATA_UPDATE", "AUTHORITY_PROPOSE", "AUTHORITY_ACCEPT", "AUTHORITY_CANCEL",
    "AUTHORITY_RENOUNCE", "ASSET_EXIT", "BURN", "TIME_LOCK_TRANSFER", "TIME_LOCK_CLAIM", "HTLC_LOCK",
    "HTLC_CLAIM", "HTLC_REFUND", "SWAP",
  ]);
</script>

<script lang="ts">
  // A Seedbed transaction's body as rows of the transaction page's key/value card (Heartwood's
  // view form: crypto/src/transactions/json.rs body_value). Amounts are in each asset's decimals.
  import Addr from "./Addr.svelte";
  import Amount from "./Amount.svelte";
  import Copy from "./Copy.svelte";
  import { assetOf, isRootAsset, unitsText } from "../lib/assets.svelte";
  import { slotMs } from "../lib/chain";
  import { countdown, formatDate, formatInt } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import type { LockRow, Transaction } from "../lib/types";
  import { claimableNow, getLock } from "../lib/locks";

  let { t }: { t: Transaction } = $props();

  // the locks this transaction opened (each operation names its lock), with their state now
  const lockIds = $derived(t.ops.filter((o) => o.lockId && (o.type === "TIME_LOCK_TRANSFER" || o.type === "HTLC_LOCK")).map((o) => o.lockId!));
  let lockState = $state<Record<string, LockRow | null>>({});
  $effect(() => {
    const ids = lockIds.slice(0, 20);
    for (const id of ids) if (!(id in lockState)) getLock(id).then((x) => (lockState[id] = x), () => {});
  });
  const b = $derived(t.body ?? {});
  /** the asset the body names (a creation names none: its id comes from the operation) */
  const assetId = $derived<string>(
    b.asset_id ?? b.give_asset ?? t.ops.find((o) => o.type === "ASSET_CREATE")?.assetId ?? "",
  );
  function info(id: string) {
    if (isRootAsset(id)) return { symbol: "ROOT", name: "Root", decimals: 18 };
    const a = assetOf(id);
    if (a) return a;
    const op = t.ops.find((o) => o.assetId === id);
    return op ? { symbol: op.symbol ?? "?", name: "", decimals: Number(op.decimals ?? 0) } : t.typeName === "ASSET_CREATE" ? { symbol: b.symbol, name: b.name, decimals: Number(b.decimals ?? 0) } : undefined;
  }
  const roleText = (r: unknown) => (r === "asset" || r === 0 || r === undefined ? "control of the asset" : String(r));
  /** a block height in the future or past as a time: slots are 8 s; misses make it later */
  function heightTime(h: number): string {
    const tip = live.tip;
    if (!tip) return "";
    const ms = tip.timestamp.unix * 1000 + (h - tip.height) * 8000;
    return h <= tip.height ? "passed" : `~${formatDate(ms / 1000)} (in ~${countdown(ms - live.now)})`;
  }
</script>

{#snippet amountIn(value: string | bigint, id: string)}
  {#if isRootAsset(id)}<Amount value={value} decimals={18} />
  {:else}{@const x = info(id)}<span class="num">{unitsText(value, x?.decimals ?? 0)}</span> <span class="muted" title={id}>{x?.symbol ?? "units"}</span>{/if}
{/snippet}

{#snippet lockLink(id: string)}
  {@const x = lockState[id]}
  <a href="#/lock/{id}">lock</a>{#if x}:&nbsp;{#if x.state === "claimed"}claimed{:else if x.state === "refunded"}refunded{:else if claimableNow(x, live.now)}<span class="green">claimable now</span>{:else}open{/if}{/if}
{/snippet}

{#snippet assetRow(id: string)}
  {@const x = info(id)}
  <div class="k">Asset</div>
  <div>
    {#if isRootAsset(id)}<a href="#/asset/{id || "0".repeat(64)}">ROOT</a>{:else}<a href="#/asset/{id}"><b>{x?.symbol ?? "?"}</b></a>{#if x?.name && x.name !== x.symbol}<span class="muted">&nbsp;· {x.name}</span>{/if}
      <div class="mono faint break small">{id} <Copy text={id} /></div>{/if}
  </div>
{/snippet}

{#if t.typeName === "ASSET_CREATE"}
  {@render assetRow(assetId)}
  <div class="k">Supply</div>
  <div>{@render amountIn(b.supply ?? "0", assetId)} <span class="faint">· {b.decimals} decimals</span></div>
  <div class="k">Metadata</div>
  <div>{#if b.metadata?.uri}<a href={b.metadata.uri} target="_blank" rel="noopener noreferrer" class="break">{b.metadata.uri}</a>{:else}<span class="faint">none</span>{/if}</div>
  {#if b.distribution?.length}
    <div class="k">Issued to</div>
    <div>{#each b.distribution as d, i}{#if i}<br />{/if}<Addr address={d.recipient} full /> · {@render amountIn(d.amount, assetId)}{/each}</div>
  {:else}
    <div class="k">Issued to</div>
    <div><Addr address={t.sender} full /> <span class="faint">(the creator)</span></div>
  {/if}
{:else if t.typeName === "ASSET_METADATA_UPDATE"}
  {@render assetRow(assetId)}
  <div class="k">Metadata</div>
  <div>{#if b.metadata?.uri}<a href={b.metadata.uri} target="_blank" rel="noopener noreferrer" class="break">{b.metadata.uri}</a>{#if b.metadata.content_hash}<div class="mono faint break small">hash {b.metadata.content_hash}</div>{/if}{:else}<span class="faint">removed</span>{/if}</div>
{:else if t.typeName.startsWith("AUTHORITY_")}
  {@render assetRow(assetId)}
  <div class="k">Role</div>
  <div>{roleText(b.role)}</div>
  {#if b.holder}
    <div class="k">Proposed to</div>
    <div><Addr address={b.holder} full /></div>
  {/if}
{:else if t.typeName === "BURN" || t.typeName === "ASSET_EXIT"}
  {@render assetRow(assetId)}
  <div class="k">{t.typeName === "BURN" ? "Burned" : "Moved out"}</div>
  <div>{@render amountIn(b.amount ?? "0", assetId)}</div>
{:else if t.typeName === "TIME_LOCK_TRANSFER"}
  {@render assetRow(assetId)}
  <div class="k">Locked</div>
  <div>
    {#each b.entries ?? [] as e, i}
      {@const ms = slotMs(Number(e.unlock_slot))}
      {#if i}<div style="height:6px"></div>{/if}
      <div>{@render amountIn(e.amount, assetId)} for <Addr address={e.recipient} full /></div>
      <div class="faint small">unlocks {formatDate(ms / 1000)} (slot {formatInt(Number(e.unlock_slot))}){#if ms > live.now}&nbsp;· in {countdown(ms - live.now)}{/if}{#if lockIds[i]}&nbsp;· {@render lockLink(lockIds[i])}{/if}</div>
    {/each}
  </div>
{:else if t.typeName === "TIME_LOCK_CLAIM"}
  {@render assetRow(assetId)}
  <div class="k">Locks claimed</div>
  <div class="mono break small">{#each b.lock_ids ?? [] as id, i}{#if i}<br />{/if}<a href="#/lock/{id}">{id}</a>{/each}</div>
{:else if t.typeName === "HTLC_LOCK"}
  {@render assetRow(assetId)}
  <div class="k">Locked</div>
  <div>{@render amountIn(b.amount ?? "0", assetId)} for <Addr address={b.recipient} full />{#if lockIds[0]}<div class="faint small">{@render lockLink(lockIds[0])}</div>{/if}</div>
  <div class="k">Hash lock</div>
  <div class="mono break small">{b.hash_lock}</div>
  <div class="k">Expires</div>
  <div>block #{formatInt(Number(b.expiry_height))} <span class="faint">{heightTime(Number(b.expiry_height))}</span><div class="faint small">until then the recipient can claim it with the secret; after it the sender can take it back</div></div>
{:else if t.typeName === "HTLC_CLAIM" || t.typeName === "HTLC_REFUND"}
  {@render assetRow(assetId)}
  <div class="k">Lock</div>
  <div class="mono break small"><a href="#/lock/{b.lock_id}">{b.lock_id}</a></div>
  {#if b.secret}
    <div class="k">Secret</div>
    <div class="mono break small">{b.secret}</div>
  {/if}
{:else if t.typeName === "SWAP"}
  <div class="k">Offer by</div>
  <div><Addr address={b.maker} full /></div>
  <div class="k">Gives</div>
  <div>{@render amountIn(b.give_amount ?? "0", b.give_asset)}</div>
  <div class="k">Wants</div>
  <div>{@render amountIn(b.want_amount ?? "0", b.want_asset)}</div>
  <div class="k">Offer expires</div>
  <div>block #{formatInt(Number(b.expiry_height))} <span class="faint">{heightTime(Number(b.expiry_height))}</span></div>
  {#if b.offer_id}
    <div class="k">Offer ID</div>
    <div class="mono break small">{b.offer_id}</div>
  {/if}
{/if}

<style>
  .small {
    font-size: 0.85em;
  }
</style>

import { indexer, notFound, relay } from "./api";
import { delegateByName } from "./delegates.svelte";
import { knownByName } from "./known.svelte";
import { findAsset, loadAssets } from "./assets.svelte";
import { getLock } from "./locks";

/** IceRoot addresses: bech32m with the testnet prefix tice1 (63 characters). */
export const ADDRESS = /^tice1[02-9ac-hj-np-z]{58}$/;

/** Resolve a search string to a route, or null. */
export async function search(input: string): Promise<string | null> {
  const q = input.trim();
  if (!q) return null;
  if (q.toLowerCase() === "shares") return "#/shares";
  if (ADDRESS.test(q.toLowerCase())) return `#/wallet/${q.toLowerCase()}`;
  if (/^\d+$/.test(q)) return `#/block/${q}`;
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(q)) {
    const id = q.replace(/^0x/, "").toLowerCase();
    // an asset's id (the registry is one cached request)
    await loadAssets().catch(() => {});
    if (findAsset(id)) return `#/asset/${id}`;
    const t = await indexer("/search/transactions", { transaction_identifier: { hash: id }, limit: 1 });
    // a block's hash also finds its block-level transaction
    const hit = (t.transactions ?? [])[0];
    if (hit && hit.transaction?.metadata?.kind !== "block") return `#/transaction/${id}`;
    // a time lock's or hash lock's id (asked before blocks: the indexer calls a missing block
    // retriable, so that lookup is the slow one)
    if (await getLock(id)) return `#/lock/${id}`;
    try {
      await indexer("/block", { block_identifier: { hash: id } });
      return `#/block/${id}`;
    } catch (e) {
      if (!notFound(e)) throw e;
    }
    return null;
  }
  const d = delegateByName(q);
  if (d) return `#/wallet/${d.address}`;
  const k = knownByName(q);
  if (k) return `#/wallet/${k.address}`;
  // an asset's symbol, when only one asset has it
  if (/^[a-z0-9]{1,12}$/i.test(q)) {
    await loadAssets().catch(() => {});
    const a = findAsset(q);
    if (a) return `#/asset/${a.id}`;
  }
  // a name any account can hold
  if (/^[a-z0-9_.-]{1,32}$/i.test(q)) {
    try {
      const r = await relay("/name", { name: q.toLowerCase() });
      const holder = r.name?.holder ?? r.holder;
      return holder ? `#/wallet/${holder}` : null;
    } catch (e) {
      if (notFound(e) || (e as any)?.status === 400) return null;
      throw e;
    }
  }
  return null;
}

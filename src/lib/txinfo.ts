import { sameAddress } from "./ice";
import { isRootAsset } from "./assets.svelte";
import { revokedOrigin } from "./resigns.svelte";
import type { Block, Transaction } from "./types";

const NAMES: Record<string, string> = {
  BLOCK: "Block reward",
  TRANSFER: "Transfer",
  VOTE: "Vote",
  VALIDATOR_REGISTER: "Validator registration",
  VALIDATOR_RESIGN: "Validator resignation",
  VALIDATOR_UPDATE: "Validator update",
  SECOND_KEY_REGISTER: "Second key",
  KEY_ROTATE: "Key rotation",
  MULTISIG_REGISTER: "Multisignature",
  NAME_REGISTER: "Name registration",
  NAME_CLAIM: "Name claim",
  SHARE_DECLARE: "Sharing declaration",
  BURN: "Burn",
  EVIDENCE: "Evidence",
  GENESIS_ISSUE: "Genesis issue",
  ASSET_CREATE: "Asset creation",
  ASSET_EXIT: "Asset exit",
  ASSET_METADATA_UPDATE: "Asset update",
  TIME_LOCK_TRANSFER: "Time lock",
  TIME_LOCK_CLAIM: "Time lock claim",
  HTLC_LOCK: "Hash lock",
  HTLC_CLAIM: "Hash lock claim",
  HTLC_REFUND: "Hash lock refund",
  SWAP: "Swap",
  AUTHORITY_PROPOSE: "Asset handover proposed",
  AUTHORITY_ACCEPT: "Asset handover accepted",
  AUTHORITY_CANCEL: "Asset handover cancelled",
  AUTHORITY_RENOUNCE: "Asset control renounced",
};

/** Human name of a transaction's kind. */
export function txTypeName(t: Pick<Transaction, "typeName" | "body">): string {
  if (t.typeName === "TRANSFER" && (t.body?.outputs?.length ?? 0) > 1) return "Multipayment";
  if (t.typeName === "VOTE" && !(t.body?.votes?.length ?? t.body?.entries?.length ?? 1)) return "Unvote";
  // what these declare or register follows in green (txTypeDetail)
  if (t.typeName === "SHARE_DECLARE" && t.body?.share_basis_points !== undefined) return "Declared:";
  if (t.typeName === "NAME_REGISTER" && t.body?.name) return "Username:";
  if (t.typeName === "NAME_CLAIM" && t.body?.name) return "Username claim:";
  if (t.typeName === "VALIDATOR_RESIGN" && t.body?.kind) return t.body.kind === "revoke" ? "Revoked:" : "Self-resigned:";
  return NAMES[t.typeName] ?? t.typeName.toLowerCase().replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/** ROOT moved to others by a transaction (base units). */
export function txAmount(t: Transaction): bigint {
  return BigInt(t.amount ?? "0");
}

/** Signed ROOT change of `me` from a transaction (the fee included for the sender). */
export function txAmountFor(t: Transaction, me: string): bigint {
  let sum = 0n;
  for (const o of t.ops) if (o.amount && sameAddress(o.address, me) && (!o.assetId || /^0+$/.test(o.assetId))) sum += BigInt(o.amount);
  // the fee is shown in its own column
  if (sameAddress(t.sender, me)) sum += BigInt(t.fee || "0");
  return sum;
}

/** Kinds whose amount is what they create, burn, lock or release, not a payment to others. */
const OWN_AMOUNT = new Set([
  "BURN", "ASSET_CREATE", "ASSET_EXIT", "TIME_LOCK_TRANSFER", "TIME_LOCK_CLAIM",
  "HTLC_LOCK", "HTLC_CLAIM", "HTLC_REFUND", "SWAP",
]);

/** What a transaction moves: an amount in base units, and the asset (none = ROOT). */
export interface Move {
  amount: bigint;
  asset?: { id: string; symbol: string; decimals: number };
}

/**
 * The amount to show for a transaction, in the asset it moves (a native asset when one is moved,
 * else ROOT). With `me`: the signed change of that wallet (ROOT: the fee left out, it has its own
 * column). Without: transfers count what reached others; creations, burns, locks, claims and
 * swaps count what they made, destroyed, locked or released.
 */
export function txMove(t: Transaction, me = ""): Move {
  const other = t.ops.find((o) => o.amount && o.type !== "FEE" && BigInt(o.amount) !== 0n && !isRootAsset(o.assetId));
  const asset = other ? { id: other.assetId!, symbol: other.symbol ?? "?", decimals: Number(other.decimals ?? 0) } : undefined;
  if (!asset && t.typeName !== "BLOCK" && !OWN_AMOUNT.has(t.typeName)) return { amount: me ? txAmountFor(t, me) : txAmount(t) };
  if (!asset && t.typeName === "BLOCK") return { amount: me ? txAmountFor(t, me) : txAmount(t) };
  const ops = t.ops.filter((o) => o.amount && o.type !== "FEE" && (asset ? o.assetId === asset.id : isRootAsset(o.assetId)));
  if (me) {
    let sum = 0n;
    for (const o of ops) if (sameAddress(o.address, me)) sum += BigInt(o.amount!);
    return { amount: sum, asset };
  }
  let pos = 0n;
  let neg = 0n;
  for (const o of ops) {
    const v = BigInt(o.amount!);
    if (v > 0n && (OWN_AMOUNT.has(t.typeName) || !sameAddress(o.address, t.sender))) pos += v;
    if (v < 0n) neg -= v;
  }
  return { amount: pos || neg, asset };
}

/** The validators a vote names, with basis points (an empty list withdraws the vote). */
export function txVotes(t: Transaction): { validator: string; basisPoints: number }[] {
  const list: any[] = t.body?.votes ?? t.body?.entries ?? [];
  return list.map((v) => ({ validator: String(v.validator ?? v.name ?? ""), basisPoints: Number(v.basis_points ?? v.basisPoints ?? 0) }));
}

/** True when the transaction touches `address`. */
export function involves(t: Transaction, address: string): boolean {
  return sameAddress(t.sender, address) || t.ops.some((o) => sameAddress(o.address, address));
}

/** A transaction's time is its block's time. */
export function inBlock(txs: Transaction[], block: Block): Transaction[] {
  for (const t of txs) {
    t.height = block.height;
    t.timestamp ??= block.timestamp;
  }
  return txs;
}

/**
 * What a declaration, name registration or resignation says, shown after its type name: "95% daily",
 * "34.5% weekly", "demosnow", "temporary" (from the body; only a revoke is looked up).
 */
export function txTypeDetail(t: Transaction): string {
  const b = t.body ?? {};
  if (t.typeName === "SHARE_DECLARE" && b.share_basis_points !== undefined) {
    const pct = (Number(b.share_basis_points) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 });
    const days = Number(b.interval_days ?? 0);
    const every = days === 1 ? "daily" : days === 7 ? "weekly" : days > 0 ? `every ${days} days` : "";
    return `${pct}%${every ? " " + every : ""}`;
  }
  if ((t.typeName === "NAME_REGISTER" || t.typeName === "NAME_CLAIM") && b.name) return String(b.name);
  if (t.typeName === "VALIDATOR_RESIGN" && b.kind) {
    // every resignation transaction is the validator's own: the network resigns without one
    if (b.kind !== "revoke") return String(b.kind);
    const o = revokedOrigin(t);
    return o === undefined ? "…" : o === "auto" ? "auto-resignation" : o === "own" ? "own resignation" : "resignation";
  }
  return "";
}

/** Colour of that detail: green, but a resignation amber (temporary) or red (permanent). */
export function txTypeTone(t: Transaction): "green" | "warn" | "red" {
  if (t.typeName !== "VALIDATOR_RESIGN" || t.body?.kind === "revoke") return "green";
  return t.body?.kind === "permanent" ? "red" : "warn";
}

/** The same in a few more words, for the hover title. */
export function txTypeHint(t: Transaction): string | undefined {
  if (t.typeName !== "VALIDATOR_RESIGN") return undefined;
  if (t.body?.kind === "temporary") return "The validator resigned itself and can take it back";
  if (t.body?.kind === "permanent") return "The validator resigned itself for good";
  if (t.body?.kind !== "revoke") return undefined;
  const o = revokedOrigin(t);
  return o === "auto" ? "Took back the network's automatic resignation" : o === "own" ? "Took back its own temporary resignation" : "Took back a temporary resignation";
}

import { sameAddress } from "./ice";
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
  HTLC_LOCK: "HTLC lock",
  HTLC_CLAIM: "HTLC claim",
  HTLC_REFUND: "HTLC refund",
  SWAP: "Swap",
  AUTHORITY_PROPOSE: "Authority proposal",
  AUTHORITY_ACCEPT: "Authority accepted",
  AUTHORITY_CANCEL: "Authority cancelled",
  AUTHORITY_RENOUNCE: "Authority renounced",
};

/** Human name of a transaction's kind. */
export function txTypeName(t: Pick<Transaction, "typeName" | "body">): string {
  if (t.typeName === "TRANSFER" && (t.body?.outputs?.length ?? 0) > 1) return "Multipayment";
  if (t.typeName === "VOTE" && !(t.body?.votes?.length ?? t.body?.entries?.length ?? 1)) return "Unvote";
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

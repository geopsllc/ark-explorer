/**
 * IceRoot adapter: maps the relay's and the indexer's answers (Mesh style: blocks, transactions
 * made of operations, validators by name) onto the shapes the explorer's pages use.
 *
 * - amounts stay in base units (ROOT has 18 decimals, format.ts shows them);
 * - a transaction is a list of operations, each changing one account: FEE (a debit of the
 *   sender), TRANSFER (debits and credits), REWARD and DONATION (credits of a block's producer and
 *   the donation addresses, in the block-level transaction), and the kinds that move nothing
 *   (VOTE, VALIDATOR_REGISTER, …: the fee is the only change);
 * - validators are keyed by address (blocks and missed slots name the producer's address), so
 *   `Delegate.publicKey` holds the address too.
 */
import { chain, roundOfSlot, slotOf } from "./chain";
import type { Block, Delegate, Operation, Timestamp, Transaction, Wallet } from "./types";

export const ROOT_ASSET = "0".repeat(64);

export function timestamp(ms: number | string | undefined | null): Timestamp {
  const n = Number(ms ?? 0);
  return { epoch: 0, unix: n / 1000, human: n ? new Date(n).toISOString() : "" };
}

const big = (v: unknown) => {
  try {
    return BigInt(String(v ?? "0"));
  } catch {
    return 0n;
  }
};

/** Same address (IceRoot addresses are lower-case bech32m, so plain equality, null-safe). */
export const sameAddress = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

// ---------- blocks ----------

/** A block summary of /search/blocks. */
export function mapSummary(b: any, tip = 0): Block {
  const ms = Number(b.timestamp);
  const slot = slotOf(ms);
  const reward = String(b.reward ?? "0");
  const fee = String(b.total_fee ?? "0");
  const height = Number(b.block_identifier?.index);
  return {
    id: String(b.block_identifier?.hash ?? ""),
    height,
    previous: "",
    forged: { reward, fee, amount: "0", total: (big(reward) + big(fee)).toString(), payout: b.forger_payout },
    payload: { hash: "", length: Number(b.payload_length ?? 0) },
    generator: { address: String(b.producer ?? ""), publicKey: String(b.producer ?? "") },
    confirmations: tip ? Math.max(0, tip - height + 1) : 0,
    transactions: Number(b.number_of_transactions ?? 0),
    timestamp: timestamp(ms),
    round: Number(b.round ?? roundOfSlot(slot)),
    slot,
  };
}

/** A whole block of /block, and its transactions (the block-level one last). */
export function mapBlock(b: any): { block: Block; txs: Transaction[] } {
  const m = b.metadata ?? {};
  const ms = Number(b.timestamp);
  const reward = String(m.reward ?? "0");
  const fee = String(m.total_fee ?? "0");
  const height = Number(b.block_identifier?.index);
  const block: Block = {
    id: String(b.block_identifier?.hash ?? ""),
    height,
    previous: String(b.parent_block_identifier?.hash ?? m.previous_block ?? ""),
    forged: { reward, fee, amount: "0", total: (big(reward) + big(fee)).toString(), burned: m.burned_fees, payout: m.forger_payout },
    payload: { hash: String(m.payload_root ?? ""), length: Number(m.payload_length ?? 0) },
    generator: { address: String(m.producer ?? ""), publicKey: String(m.producer ?? "") },
    confirmations: Number(m.confirmations ?? 0),
    transactions: Number(m.number_of_transactions ?? 0),
    timestamp: timestamp(ms),
    round: Number(m.round ?? 0),
    slot: slotOf(ms),
    size: m.size,
    finalized: m.finalized,
    headerVersion: m.header_version,
    roots: { payload: m.payload_root ?? "", witness: m.witness_root ?? "", economics: m.economics_hash ?? "" },
  };
  // transfers to others count as the block's amount
  const txs = ((b.transactions ?? []) as any[]).map((t) => mapTx(t, block.id, height, block.timestamp, block.confirmations));
  block.forged.amount = txs.filter((t) => t.typeName !== "BLOCK").reduce((s, t) => s + big(t.amount), 0n).toString();
  return { block, txs };
}

// ---------- transactions ----------

function mapOp(o: any): Operation {
  const c = o.amount?.currency;
  return {
    type: String(o.type ?? ""),
    address: String(o.account?.address ?? ""),
    amount: o.amount ? String(o.amount.value) : undefined,
    symbol: c?.symbol,
    decimals: c?.decimals,
    assetId: c?.metadata?.asset_id,
    lockId: o.metadata?.lock_id,
    lockRecipient: o.metadata?.recipient,
  };
}

/**
 * One transaction (view form). `confirmations` defaults to the transaction's own (the answering
 * service's tip − height + 1).
 */
export function mapTx(t: any, blockId: string, height: number | undefined, ts?: Timestamp, confirmations?: number): Transaction {
  const m = t.metadata ?? {};
  const ops = ((t.operations ?? []) as any[]).map(mapOp);
  const isBlock = m.kind === "block";
  const sender = isBlock ? "" : String(m.sender ?? "");
  const credits = ops
    .filter((o) => o.amount && big(o.amount) > 0n && (o.assetId ?? ROOT_ASSET) === ROOT_ASSET)
    .map((o) => ({ address: o.address, amount: o.amount!, kind: o.type }));
  const toOthers = credits.filter((c) => !isBlock && c.kind !== "FEE" && c.address !== sender);
  const amount = isBlock ? credits.reduce((s, c) => s + big(c.amount), 0n) : toOthers.reduce((s, c) => s + big(c.amount), 0n);
  const recipients = [...new Set((isBlock ? credits : toOthers).map((c) => c.address))];
  // a native asset other than ROOT
  let asset: Transaction["asset"];
  const other = ops.find((o) => o.amount && o.type !== "FEE" && big(o.amount) !== 0n && o.assetId && o.assetId !== ROOT_ASSET);
  if (other) {
    const moved = ops.filter((o) => o.assetId === other.assetId && big(o.amount) > 0n && o.address !== sender).reduce((s, o) => s + big(o.amount), 0n);
    asset = { id: other.assetId!, symbol: other.symbol ?? "?", decimals: Number(other.decimals ?? 0), amount: moved.toString() };
    if (!recipients.length) recipients.push(...new Set(ops.filter((o) => o.assetId === other.assetId && big(o.amount) > 0n && o.address !== sender).map((o) => o.address)));
  }
  // a lock pays nobody yet: its recipients are in the lock operations (or the body)
  if (!recipients.length && !isBlock) {
    const b = m.body ?? {};
    const named = [
      ...ops.map((o) => o.lockRecipient),
      ...((b.entries ?? []) as any[]).map((e) => e?.recipient),
      m.type_name === "HTLC_LOCK" ? b.recipient : undefined,
    ].filter((a): a is string => typeof a === "string" && a !== "");
    recipients.push(...new Set(named));
  }
  return {
    id: String(t.transaction_identifier?.hash ?? ""),
    blockId,
    typeName: isBlock ? "BLOCK" : String(m.type_name ?? `TYPE_${m.type_group}_${m.type}`),
    typeGroup: Number(m.type_group ?? -1),
    type: Number(m.type ?? -1),
    amount: amount.toString(),
    fee: String(m.fee ?? "0"),
    sender,
    recipient: recipients.length === 1 ? recipients[0] : undefined,
    credits,
    vendorField: m.memo || undefined,
    body: m.body,
    ops,
    asset,
    confirmations: confirmations ?? Number(m.confirmations ?? 0),
    timestamp: ts,
    nonce: String(m.nonce ?? ""),
    height,
    size: m.size,
    position: m.position,
    witness: m.witness,
  };
}

// ---------- validators ----------

/** A validator record of the indexer's /validator/snapshot. */
export function mapSnapshotValidator(v: any): Delegate {
  const p = v.production ?? {};
  const assigned = Number(p.assigned ?? 0);
  const forged = Number(p.forged ?? 0);
  return {
    username: String(v.name ?? ""),
    address: String(v.address ?? ""),
    publicKey: String(v.address ?? ""),
    votes: String(v.vote_weight ?? "0"),
    // the snapshot's rank and `seated` are by vote weight; the real seats come from the round
    // (delegates.svelte.ts applySeats), these only stand in until it is known
    rank: v.status === "active" && v.seated ? Number(v.rank ?? 0) : 0,
    voteRank: v.status === "active" && v.rank ? Number(v.rank) : undefined,
    isResigned: v.status !== undefined && v.status !== "active",
    status: String(v.status ?? ""),
    blocks: { produced: forged },
    production: { approval: assigned ? (forged / assigned) * 100 : 0, forged, assigned },
    forged: { fees: "0", rewards: "0", total: "0" },
    voters: Number(v.voters ?? 0),
    registrationHeight: v.registration_height,
    seated: !!v.seated,
    selfFundedBp: v.self_funded_bp,
    payouts: v.payouts ? { intervals: Number(v.payouts.intervals ?? 0), expected: String(v.payouts.expected ?? "0"), credited: String(v.payouts.credited ?? "0") } : null,
  };
}

// ---------- accounts ----------

export function mapAccount(d: any, rootBalance: string): Wallet {
  const a = d.authentication ?? {};
  const balances: any[] = d.balances ?? [];
  const idOf = (b: any) => String(b.currency?.metadata?.asset_id ?? ROOT_ASSET);
  return {
    address: String(d.address ?? ""),
    balance: rootBalance,
    nonce: String(d.nonce ?? "0"),
    exists: d.exists !== false,
    name: d.name ?? undefined,
    votes: ((d.vote ?? []) as any[]).map((e) => ({ validator: String(e.validator), basisPoints: Number(e.basis_points) })),
    validator: d.validator ? { name: String(d.validator.name), status: String(d.validator.status) } : undefined,
    auth: String(a.state ?? "none"),
    multisig: a.state === "multisig" ? { threshold: Number(a.threshold ?? 0), members: (a.members ?? []).length } : undefined,
    assets: balances
      .filter((b) => idOf(b) !== ROOT_ASSET)
      .map((b) => ({ id: idOf(b), symbol: String(b.currency?.symbol ?? "?"), decimals: Number(b.currency?.decimals ?? 0), balance: String(b.value ?? "0") })),
    locks: d.locks ? { asRecipient: Number(d.locks.recipient_count ?? 0), asSender: Number(d.locks.sender_count ?? 0) } : undefined,
  };
}

/** The ROOT balance in a /account/details answer (or its /account/balance list). */
export function rootBalanceOf(list: any[] | undefined): string | undefined {
  const b = (list ?? []).find((x) => String(x.currency?.metadata?.asset_id ?? ROOT_ASSET) === ROOT_ASSET || x.currency?.symbol === "ROOT");
  return b ? String(b.value) : undefined;
}

export { chain };

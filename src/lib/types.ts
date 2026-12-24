/** unix in seconds (fractional allowed); epoch is unused on IceRoot */
export interface Timestamp {
  epoch: number;
  unix: number;
  human: string;
}

export interface Block {
  id: string;
  height: number;
  previous: string;
  /** amounts in base units (18 decimals): reward, fee, total (reward + fee), burned fees, the forger's payout */
  forged: { reward: string; fee: string; amount: string; total: string; burned?: string; payout?: string };
  payload: { hash: string; length: number };
  generator: { username?: string; address: string; publicKey: string };
  confirmations: number;
  transactions: number;
  timestamp: Timestamp;
  /** the block's round (rounds are 53 slots long) */
  round: number;
  /** the block's slot: whole block times since the network epoch */
  slot: number;
  /** extra header fields when the block was read whole (/block) */
  size?: number;
  finalized?: boolean;
  headerVersion?: number;
  roots?: { payload: string; witness: string; economics: string };
}

/** One balance change of a transaction (a Mesh operation). */
export interface Operation {
  type: string;
  address: string;
  /** signed change in base units; absent for operations that move nothing */
  amount?: string;
  symbol?: string;
  decimals?: number;
  assetId?: string;
  /** the lock a time lock or hash lock operation opened */
  lockId?: string;
  /** who a lock operation is for */
  lockRecipient?: string;
}

export interface Transaction {
  id: string;
  blockId: string;
  /** the operation's name, e.g. TRANSFER, VOTE (BLOCK for a block's rewards and donations) */
  typeName: string;
  typeGroup: number;
  type: number;
  /** ROOT moved to others (base units): transfers to other accounts */
  amount: string;
  fee: string;
  sender: string;
  /** the one recipient of a single transfer */
  recipient?: string;
  /** every credit of the transaction (transfers, rewards, donations) */
  credits: { address: string; amount: string; kind: string }[];
  vendorField?: string;
  /** the operation's body as the API shows it (view form) */
  body?: any;
  ops: Operation[];
  /** a non-ROOT asset moved by the transaction */
  asset?: { id: string; symbol: string; decimals: number; amount: string };
  confirmations: number;
  timestamp?: Timestamp;
  nonce: string;
  height?: number;
  size?: number;
  position?: number;
  /** witness entries (signers) */
  witness?: { member: number; scheme: number; signature_length: number; key_id?: string }[];
}

export interface Delegate {
  username: string;
  address: string;
  /** the key the explorer indexes validators by: the address (blocks and missed slots name it) */
  publicKey: string;
  /** vote weight in base units, at the latest round snapshot */
  votes: string;
  /** seat in the current round (1-53), 0 when not seated: seats change one per election check, not with every vote */
  rank: number;
  /** place by vote weight among all validators (the ranking the election checks use) */
  voteRank?: number;
  /** a seat swap recorded by an election check and not applied yet */
  pending?: { role: "entering" | "leaving"; height: number; check: number };
  isResigned: boolean;
  status: string;
  blocks: { produced: number; last?: { id: string; height: number; timestamp: Timestamp } };
  /** 30-day production (the indexer's): forged / assigned slots */
  production: { approval: number; forged?: number; assigned?: number };
  forged: { fees: string; rewards: string; total: string };
  voters?: number;
  registrationHeight?: number;
  seated?: boolean;
  /** share of its own vote weight the validator funds itself (basis points) */
  selfFundedBp?: number;
  /** what its voters were owed and paid over the closed intervals of the last 30 days; null when none closed */
  payouts?: { intervals: number; expected: string; credited: string } | null;
}

export interface Wallet {
  address: string;
  balance: string;
  nonce: string;
  exists: boolean;
  /** the name the account holds */
  name?: string;
  /** the account's vote: validators with basis points */
  votes: { validator: string; basisPoints: number }[];
  validator?: { name: string; status: string };
  /** none, key, key_and_second or multisig */
  auth: string;
  multisig?: { threshold: number; members: number };
  /** other assets held */
  assets: { id: string; symbol: string; decimals: number; balance: string }[];
  locks?: { asRecipient: number; asSender: number };
  /** the open locks, read only when there are any (relay /account/locks + /lock each) */
  lockList?: LockRow[];
}

export interface Paged<T> {
  data: T[];
  totalCount: number;
  pageCount: number;
}

/** A time lock or hash lock the wallet sent or can claim. */
export interface LockRow {
  id: string;
  kind: string;
  /** seen from a wallet: did it send the lock or can it claim it */
  role?: "sender" | "recipient";
  assetId: string;
  symbol: string;
  decimals: number;
  amount: string;
  sender: string;
  recipient: string;
  claimable: boolean;
  /** open, claimed, refunded */
  state?: string;
  unlockSlot?: number;
  expiryHeight?: number;
  hashLock?: string;
  secret?: string;
  createdTx?: string;
  createdHeight?: number;
  closedTx?: string;
  closedHeight?: number;
}

// Root Explorer: the IceRoot testnet, always through its public API (relay + indexer).

export const TITLE = "Root Explorer";
export const NETWORK = "IceRoot testnet";
/** The relay: live state (validators, the round, accounts, names). */
export const PRIMARY_API = "https://api-testnet.iceroot.com/api";
/** The indexer: history (blocks, transactions, votes, missed slots) and the block event stream. */
export const INDEXER_API = "https://api-testnet.iceroot.com/indexer/api";
/** Every request names the network (Mesh/Rosetta style). */
export const NETWORK_ID = { blockchain: "iceroot", network: "testnet" };
/** Currency name shown after amounts (the API's symbol). */
/** The currency sign: Ɍ for ROOT, TɌ for testnet ROOT. */
export const SYMBOL = "TɌ";
export const TOKEN = "ROOT";
/**
 * Requests per minute one browser may send. The edge limits each client over a 60 s window (its
 * number is not published) and the indexer serves at most 3 requests in flight per client, so the
 * explorer reads as little as it can: live blocks come pushed over the event stream, and round
 * orders and missed slots are worked out locally.
 */
export const REQUEST_BUDGET = 120;
/** Requests in flight at once (the indexer's per-client limit). */
export const MAX_IN_FLIGHT = 3;
/** How far back missed slots are counted. */
export const MISSED_WINDOW_HOURS = 24;
/** localStorage key prefix */
export const STORE = "root-explorer:testnet";
/** Genesis hash: cached data from another chain (a reset testnet) is dropped. */
export const GENESIS_HASH = "355df584875be7a1f2d5c581afc3e6cb161e70fc9ea114922336139c16a9f454";

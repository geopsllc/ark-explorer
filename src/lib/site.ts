// ARK mainnet only: live data from the Core v3 indexer, the rest from the official public API.

export const TITLE = "ARK Explorer";
export const PRIMARY_API = "https://api.ark.io/api";
/**
 * The Core v3 indexer: snapshot, live stream and the last 30 days (see gateway.ts). The public API is
 * used for everything else and whenever this one is not available. "" turns it off.
 */
export const GATEWAY: string = import.meta.env.VITE_GATEWAY ?? "https://arki.geops.net";
export const SYMBOL = "Ѧ";
export const TOKEN = "ARK";
/** Requests per minute one browser may send (api.ark.io allows 200 per IP per minute). */
export const REQUEST_BUDGET = 170;
/** How far back missed blocks are counted. */
export const MISSED_WINDOW_HOURS = 24;
/** localStorage key prefix */
export const STORE = "ark-explorer:mainnet";

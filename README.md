# Root Explorer (IceRoot testnet)

A fast, lightweight, self-hostable live block explorer for the **IceRoot testnet**. It is a static site: build it
once, copy the `dist/` folder to any webserver, done. There is no backend or database to run; every visitor's browser
reads the public IceRoot API (`api-testnet.iceroot.com`, relay and indexer) directly.

Live instance: **https://root.geops.net**

This is the `root` branch of [ARK Explorer](https://github.com/geopsllc/ark-explorer), the same explorer as
`ark-mainnet` (https://ark.geops.net) and `mainsail` (https://mainsail.geops.net), ported to IceRoot. Each network gets
its own branch.

> **Independent community project.** Not affiliated with, endorsed by or supported by the IceRoot project. "IceRoot"
> is used only to describe the network this tool reads. Data comes from the public testnet API and is shown as-is,
> without warranty (see the [MIT license](LICENSE)). Testnet tokens have no value.

## Features

- **Validators**: one live table combining a validator list and a validator monitor. Switch between **Seat View** (by
  seat) and **Forging View** (this round's 53 slots in time order). For each validator it shows:
  - this round's slot: forged (with the block number), forging now, late, a countdown to its slot, or missed
  - votes and their share of the seated validators' votes
  - voter count
  - blocks produced in the last 30 days
  - missed slots in the last 24 h
  - forging health: forging, missed (its last slot), or dead (missed slots in two rounds in a row, at least half a round
    apart, or 3+)
  - time since its last block

  Active (seated), standby and resigned validators are listed separately, and you can filter them by name.
- **Blocks**: a live list of the latest blocks (with the empty slots before each one), paging through the whole chain,
  and a detail page for each block: round and slot, who missed before it, fees and burned fees, reward, the forger's
  payout and donations, finality, size and the header's roots.
- **Transactions**: the latest user transactions and a detail page for each one: transfers and multi-output transfers
  (with a memo), votes (every validator with its share), validator registration / update / resignation, names, keys,
  multisignature, sharing declarations, native assets, locks and swaps, with the signers (ML-DSA-65 witnesses).
  Transactions still waiting in the pool update by themselves once they are confirmed.
- **Wallets**: every account with a balance, largest first, with its share of the supply. Each wallet page shows
  balance, name, vote (validators and basis points), how it signs, other assets, open locks, transaction history (all,
  sent or received), and for validators their production and a voters tab. A wallet page refreshes by itself when a
  new block touches that wallet.
- **Search**: by `tice1…` address, validator or account name (with suggestions as you type), transaction hash, block
  hash or block number.
- Works on phones; dark theme.

## Live, with the fewest requests

The explorer is built to load the API as little as possible while staying truly live:

| What | How |
|---|---|
| New blocks | **Pushed**, not polled: the indexer's server-sent event stream (`GET /indexer/api/events`) announces every block 1-3.5 s after its slot starts. |
| Who forged a block | Worked out locally: the producer of slot `s` is `order[s mod 53]` of its round, and the order is the protocol's SHA-256 shuffle of the round's seated validators (checked against the relay and the spec's test vectors). |
| The round's slots | Run on the clock: a round is a fixed window of 53 slots of 8 s, so slots turn forging → late → missed and the next round begins on time without any request. The next round's order is drawn ahead from the current seats; its first block confirms it with one `/round/validators` request (about one request per 7 minutes). |
| Missed slots | The last 24 h from `/search/missed-slots` once (cached), then locally: the slots between two consecutive blocks are missed, and the round's order says whose they were. |
| Seats | Seats change one at a time: every 24 rounds (~2 h 50 min) an election check swaps the best-ranked waiting validator for the lowest-ranked seated one, whatever the votes say. `#` is the seat in the round (from `/round/validators`, confirmed every round), **Rank** the place by votes; a swap a check recorded but has not applied is read from `/finality/validator` for each validator whose seat and vote rank disagree, and shown as *entering* / *leaving*, with the next check's countdown. |
| Validators | One `/validator/snapshot` request lists every validator with rank, votes, voters and 30-day production; between refreshes the round's seats update ranks and votes and live blocks update production. |
| Vote totals | The chain takes them at each round's start. Between those, the page adds what the round's transactions change (votes, and transfers, fees or locks that move a voter's balance), from the blocks it reads anyway. How an account votes is asked once per account (1 light request; a vote 2), only for moves large enough to show, and for at most 60 requests a round, the largest moves first, so a busy network costs no more. The official totals replace the estimate every round. |
| Transaction times | Exact without reading blocks: `time(h) = epoch + (h − 1 + empty slots before h) × 8 s`, from a cached, append-only index of the chain's missed slots that live blocks keep current. |
| Block details | Only a block **with** transactions is read whole (`/block`), for its fees and transactions. |

A first visit costs about 6 requests (blocks, round, validators, supply, configuration, missed slots), a returning one
3; after that the Validators and Blocks pages send no requests at all apart from one per round. The indexer allows each
client 3 requests in flight and one "heavy" read (searches without a key field, validator measurements) at a time; the
explorer queues them accordingly (`src/lib/api.ts`).

## Install

### Quick install: prebuilt download

Every release of this branch (tags `root-v…`, on the
[releases page](https://github.com/geopsllc/ark-explorer/releases)) includes the finished site as `root-explorer.zip`
and `root-explorer.tar.gz` (plus `SHA256SUMS`). The files sit at the archive root, so unpack them straight into a
folder your webserver serves:

```bash
mkdir -p /var/www/root-explorer
curl -L https://github.com/geopsllc/ark-explorer/releases/download/root-v0.1.12/root-explorer.tar.gz \
  | tar -xz -C /var/www/root-explorer
```

No Node.js needed. To update, replace the folder's contents with a newer release.

### Build

Needs [Node.js](https://nodejs.org) 20 or newer, plus npm (only to build, not to host).

```bash
git clone -b root https://github.com/geopsllc/ark-explorer.git root-explorer
cd root-explorer
npm ci
npm run build
```

The finished site is in `dist/`. Copy its **contents** to any folder your webserver serves (nginx, Apache, Caddy,
Cloudflare Pages, GitHub Pages, S3…). Links use hash routes (`/#/block/123`) and every path is relative, so no rewrite
rules are needed and it works at a domain root or in a sub-folder. Detail pages also answer to `/#/transactions/<hash>`,
`/#/addresses/<address>` and `/#/blocks/<hash or number>`, and, where the server answers unknown paths with
`index.html`, to the same paths without `#`.

Recommended: serve it over HTTPS, cache `static/` for a long time (if your server answers 404 for a missing file), but not `index.html`.

### Settings

This branch is built for the **IceRoot testnet only**. The few settings live in [`src/lib/site.ts`](src/lib/site.ts);
changing them needs a rebuild:

| Constant | Default | Meaning |
|---|---|---|
| `TITLE` | `Root Explorer` | Name shown in the header. The browser tab title is in `index.html`. |
| `PRIMARY_API` / `INDEXER_API` | `https://api-testnet.iceroot.com/api`, `…/indexer/api` | The relay and the indexer. |
| `SYMBOL` | `TɌ` | Currency sign shown after amounts (`Ɍ` for ROOT, `TɌ` for testnet ROOT). |
| `REQUEST_BUDGET` | `120` | Requests per minute one browser may send. |
| `MAX_IN_FLIGHT` | `3` | Requests in flight at once (the indexer's per-client limit). |
| `MISSED_WINDOW_HOURS` | `24` | How far back missed slots are counted. |

### Develop

```bash
npm install
npm run dev        # http://localhost:1450 with hot reload
npm run check      # type-check
npm run build      # production build into dist/
```

## Tech

[Svelte 5](https://svelte.dev) + TypeScript + [Vite](https://vite.dev). There are no runtime dependencies.

| File | What it does |
|---|---|
| `src/lib/api.ts` | POST requests to the relay and the indexer: queueing, heavy-read lane, budget, retries, 429 pauses |
| `src/lib/ice.ts` | IceRoot adapter: blocks, transactions (operations), validators and accounts |
| `src/lib/chain.ts` | Slots, rounds, the forging-order shuffle and reward tiers |
| `src/lib/live.svelte.ts` | The block event stream, live state and the round of the current slot |
| `src/lib/roundview.ts` | Slot status (forged, forging, late, missed, pending) and forging health (pure functions) |
| `src/lib/delegates.svelte.ts` | Validator directory and missed slots |
| `src/lib/blocktimes.ts` | Block times from heights and the missed-slot index |
| `src/pages/` | Validators (`Delegates.svelte`), Blocks, Block, Transactions, Transaction, Wallets and Wallet pages |

## License

[MIT](LICENSE) © 2026 geopsllc

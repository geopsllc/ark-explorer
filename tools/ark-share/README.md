# ark-share (Mainsail testnet)

Works out how much of their forged rewards Mainsail testnet validators really share with voters,
from on-chain payouts only (testnet.mainsailhq.com). It feeds the hidden `#/shares` page through
`public/shares.json`. This is the ark-mainnet analyzer ported to Mainsail; the method is the same.

```bash
python3 analyzer.py                       # the 53 active validators (~210 requests, ~1 min)
python3 analyzer.py --only geop5          # selected validators
python3 analyzer.py --json results.json   # full results
python3 analyzer.py --page ../../public/shares.json   # what the page reads
```

### What differs from mainnet

| | Mainnet (ark-mainnet branch) | Mainsail testnet (this branch) |
|---|---|---|
| Amounts, time | arktoshi (1e8), ARK-epoch seconds | wei (1e18), unix milliseconds |
| Votes | vote / unvote asset txs | `vote` / `unvote` calls to the consensus contract; a `vote` switches in one tx, so the validator left comes from the wallet's previous vote |
| Payouts | multipayment txs (type 6) | `pay(address[],uint256[])` calls to the multipayment contract; the memo after the arrays is read like a vendor field |
| Blocks per interval | `/delegates/{pk}/blocks` | `/validators/{address}/blocks` (`timestamp.from/to` in ms); every block is read and counts with its own reward and fee |
| Balance moves | transfers of 500+ ARK (one network-wide scan) | every tx (the testnet has a few a day), plus block rewards and fees for voters that are validators themselves |
| Validator's self-vote | rare | left out of the split interval by interval when that is clearly rounder: ark-tbw's default (`include_self = false`, `ineligible = "redistribute"`) gives the self-vote's weight to the other voters (method 15; geop5 read 81.9% instead of 80%) |
| Private pool | fewer than 20 voters, or paying more often than every 6 h | never by voter count; only paying more often than every hour |
| Sharing | 3+ voters paid | 1+ voter paid |

The full method is described in the `analyzer.py` docstring. In short:

| Step | What it does | Edge cases it handles |
|---|---|---|
| Payout runs | Groups multipayments sent close together. If payouts are ≥ 6 h apart, pieces up to a quarter of the pool's interval apart are merged (~6 h for daily pools) | Pools that batch 64-recipient multipayments hours apart (hash) |
| Multipayments first | Public pools pay voters with multipayments. Single transfers count as operator income | A wallet that pays voters with single transfers only is **private** (arkpool, quarkpool) |
| Forged | Each block's own reward and fee, added up per payout interval | Missed blocks; fees; a reward milestone inside the window |
| Per-voter ratio | paid ÷ (forged × voter weight ÷ total votes), measured between the voter's own payouts | Pools that pay a voter only once a minimum payout is reached |
| Votes over time | Pools pay by true block weight, so each interval uses the block-weighted average of 1 ÷ votes over the time it was forged (shifted by the payout delay), rebuilt from vote transactions and from transfers of 500+ ARK to or from voters (one network-wide scan); a voter whose balance moved is owed on its balance in each interval | Voters joining or leaving mid-window (a 411k joiner at cams, a 7k move from hash to goose); a voter's deposit with no vote transaction (40.6k ARK into a geops voter read geops at 50.75% and faked an operator-owned wallet) |
| Cycle | Own blocks between payouts tell a block-count pool (same count each time, kaos 211) from a timer pool (208–214) and a fixed-period pool (hash: pays 211-block chunks from a backlog at drifting times). Fixed-period pools are measured per 211 blocks, not per gap between payouts | hash read 76% instead of 75% |
| Own votes | A voter whose whole cut goes to the operator with the operator cut is the operator's own wallet. Measured again without those votes; kept only if that lands on a multiple of 5% and the first reading doesn't | geops leaves its own 5% out of the split (52.3% → 50%); brohan and goose count theirs |
| Share | The densest ratio band, scored by share of voters + share of vote weight; the band's total paid ÷ total due | One whale on a special deal can't override 100 voters (samuray) |
| Maximum weight | Top voters with equal payouts despite different balances | umbrella, dev51 (~100k ARK cap) |
| Minimum weight | Every unpaid voter is smaller than every paid one; reported as the roundest number between them. Caps snap to a round number within 10% | geops: unpaid below 8.2, paid from 18.3 → 10 ARK minimum |
| Fees | Shares are measured on rewards + fees; when fees reach 0.25% of forged, also on rewards only, kept if clearly rounder | Scripts that keep the fees (fees are ~0.04% of forged today) |
| Redirects | A recipient whose amount matches a voter's shortfall (alone, or plus the operator cut) | Voters paid to another address (geops, brohan, goose) |
| Operator | Large non-voters paid every run; the part of a voter's payout above the share | One or two operator addresses inside the multipayment (del, kaos) |
| Payout wallet | Follows the main forwarding address, or a sender paying the top voters | Delegates paying from a separate wallet |
| Delay | New voters (≥ 3 days, still voting): first payout ÷ accrual rate from later payouts | hash pays ~35 h behind forging; first payout ~52 h after voting |
| Page | Lists sharing, irregular and gone-dark delegates with a share of 50% or more that pay at least daily; never private ones | A clean table of real public pools |
| Status | sharing / private (transfers only, or pays more often than every hour) / stopped / irregular / not sharing | strake: last payout 223 days ago |

**Share** is what a paid voter receives as a percentage of their proportional cut of everything
forged, rounded down to a whole percent after allowing 0.3% of measurement noise
(`SHARE_TOLERANCE`). **Effective** is everything paid to voters ÷ everything forged. It is lower
when vote weight goes unpaid (caps, minimums, self-votes).

## API use

`ms_api.py` reads the testnet REST API:
- The REST API enforces no rate limit; it budgets 600 requests a minute anyway.
- A 429 pauses for `Retry-After` (or 10 s).
- 10 s timeout. A 500 is retried after 0.3 s and 1 s; a network error after 0.5 s and 1.5 s; a 502/503/504 for ~30 s.
  A validator that still fails is tried once more at the end, then named in a warning on the run.
- Timestamp filters are unix milliseconds. `/blocks?proposer=`, `value.from` and `balance.from`
  above 2^53 don't work, so blocks come from `/validators/{address}/blocks` and big moves from a scan.

## Limits

- A redirect can't be told apart from the operator's own voting wallet getting a token rate.
  Both are labelled "partial" when the voter also gets an amount at their own address.
- Shares are measured over the last 7 days (≥ 3 runs, ≤ 21). A rate change inside the window shows
  as low confidence until it ages out.
- Payout delay needs a voter who voted ≥ 3 days ago and still votes. Votes are rare (~1/day
  network-wide), so some delegates have no sample.

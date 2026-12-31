#!/usr/bin/env python3
"""Estimate how much of their forged rewards Mainsail validators really share with voters.

Mainsail testnet port of the ARK Core v3 mainnet analyzer (branch ark-mainnet): the method below
is the same, written for delegates; on Mainsail "delegate" means validator, ARK means TARK and
amounts are in wei. What differs is the data layer (Fetching) and a few testnet settings:
- payouts are MultiPayment.pay() calls (a memo may follow the arguments), votes are vote() /
  unvote() calls, a block reward goes to the validator's own wallet;
- every balance change of a voter counts (method 11), not only 500+ ARK transfers: on a network
  this small, compounding payouts and a self-voting validator's block rewards move votes by
  several % a week;
- a round is 53 validators (method 13), and a pool paying per own-block count is told apart from a
  fixed-period one by its block counts, since misses make its hours vary a lot;
- no voter-count or frequency rule for "private": testnet pools are a handful of test wallets.

Method (per delegate)
---------------------
1. Payout runs. Read the delegate's outgoing transfers and multipayments. Public pools pay voters
   with multipayments and use single transfers only for the operator's own earnings, so when the
   wallet sends multipayments, runs are built from those and every single transfer counts as
   operator income. A wallet that pays voters only with single transfers is marked private.
   Multipayments are grouped into "runs": transactions less than RUN_GAP apart belong to one payout. A pool with 2,000 voters
   sends about 30 multipayments in a minute or two. Some pools space their batches 20-60 min
   apart, so when payouts are at least 6 h apart, pieces less than 2 h apart are merged.
2. Window. Take the runs from the last WINDOW_DAYS, at least MIN_RUNS and at most MAX_RUNS of them,
   looking back at most LOOKBACK_DAYS. The run just before the window is the boundary. Daily
   payouts usually pay for blocks forged before the payout; that lag is the same each run, so
   the intervals still have the right length.
3. Forged. Read the delegate's blocks of the window and add up each one's own reward and fee per
   interval, so a reward milestone inside the window counts right.
4. Per-voter ratio, measured between the voter's own payouts:
       ratio = paid after their first payout / (forged between first and last payout * b / V)
   A voter holding b of the delegate's V votes would get F*b/V at a 100% share. In an honest
   proportional (TBW) pool every paid voter lands on the same ratio, and that ratio is the share.
   Measuring between a voter's own payouts also works for pools that only pay a voter once their
   pending balance crosses a threshold.
5. Whale cap. Some pools pay their largest voters the same capped amount. Two or more top voters
   with different balances but identical payouts are reported as a cap and left out of step 6.
6. Estimate. The densest +-0.75% bin of ratios, scored by its share of voters plus its share of
   vote weight (so one whale on a special deal can't outvote 100 voters), refined to the weighted
   aggregate (total paid / total due) of the voters inside +-2% of it, rounded down to a whole
   percent after allowing SHARE_TOLERANCE (0.3%) of measurement noise. Confidence is the share of vote
   weight that is explained (in the band, capped, or redirected), averaged with the same share
   counted in voters, so the result reflects the bulk of voters, not one whale.
   Minimum weight: when every unpaid voter is smaller than every paid one, it is reported as a
   minimum, not as unpaid voters. Maximum weight: see 5; a lone largest voter at a lower rate
   is reported as a possible cap.
7. Redirects. A voter can ask for their payout to go to another address. Those voters look unpaid
   (or underpaid), and the other address looks like an operator. A recipient whose amount matches a
   voter's shortfall at the estimated share (one voter, or two together) is credited to the voter.
   When an operator address also collects a redirect, the amount is the shortfall plus the usual
   operator cut (1 - share of everything forged). That combined case is matched too, at most once.
   Matches are tried for one voter, two voters, and all short-paid voters together. A voter that
   still gets a token rate at their own address is a "partial" redirect: it can't be told apart
   from the operator's own voting wallet getting a token rate, so it is labelled.
8. Breakdown. Voters (including redirects) / operator (a large non-voter paid in most runs, or the
   part of a voter's payout far above the band) / other (former voters, small non-voters) / kept.
9. Payout wallet. If the delegate wallet pays no voters, the payouts may come from another wallet.
   Candidates: (a) the address the delegate forwards most of its income to, (b) a sender that
   paid several of the delegate's top voters in the last week. A candidate is used only if it
   passes the same test on the delegate's voters.

10. Payout delay. Many pools pay for blocks forged a day or more before the payout. A fixed delay
   doesn't change the share (every interval keeps its length), but voters care about it, and it
   explains voters who haven't been paid yet. Measured from voters who voted for the delegate
   >= 3 days ago and still do (one network-wide scan of recent vote transactions covers all
   delegates): their later payouts give their accrual rate, the first payout / that rate gives the
   hours of forging it covered, so delay = first payout - (vote time + covered hours). With only
   one payout so far, the accrual rate comes from share * vote weight instead, so voters younger
   than 3 days count too once paid. A delay can drift (mainnet hash: 32-36 h late in Oct 2026, 24 h
   in Dec), so samples from inside the window are used when there are any. Voters who joined before
   the pool paid regularly are left out: they waited for the pool to start (goose read 99.5 h). With
   no usable joiner, each voter's part of the payouts tells which day's votes they were paid on
   (delay_from_weights). When a delay is found,
   the forging intervals are shifted by it and the delegate is analysed again.

11. Votes during the window. Payouts were paid on the votes as they stood during the window, not
   on today's. Pools pay by true block weight: each block pays b / (votes at that block), and a
   voter is paid only for the blocks forged while it was voting (cams paid a 411k voter who joined
   a third into a day a third of that day). So every interval (shifted by the payout delay) is
   measured against the block-weighted average of 1 / votes over it, rebuilt from the vote scan. Without this, a 7k ARK switch
   from one 1M delegate to another moves both shares by ~0.7%, and a 411k joiner moves cams by 3%.
   Votes also move with voters' balances, with no vote transaction: a voter that already voted
   for geops with an empty wallet got 40.6k ARK (5% of its votes) two days into a week, and every
   other voter then read 50.75% instead of 50%, while that voter read 36% and looked like the
   operator's own wallet (method 12). So transfers of 500+ ARK (network-wide, one scan) to or from
   a voter change the votes from then on, and such a voter is owed on its balance in each interval.

12. Operator-owned votes. When a recipient's amount is a voter's whole cut plus the operator cut
   (the combined case in 7), that voter is the operator's own wallet: its payout goes to the
   operator with the operator's income. Pools leave those votes out of the voters' split, so every
   other voter gets share / (1 - own votes). Other pools count those votes in the split and send
   their cut to the operator (brohan, goose); the amounts fit both readings, so the share is
   measured again without those votes and that reading is kept only when it lands on a multiple
   of 5% and the first one clearly doesn't (geops: 52.3% with them, 49.7% without; the real
   share is 50%). Their payout then counts as operator, and what the own wallets still get at
   their own address is added back to the share: it comes out of the voters' pool (geops 49.7 + 0.36).

13. Fixed periods. Some pools pay a fixed period per payout (24 h of rewards) at times that drift
   (hash: 08:56, 08:38, 07:40 ... 02:56). Measured between payout times, such a pool reads too
   high or too low by the drift (hash: 7 days paid in 164 h read 76% instead of 75%). A period is
   the delegate's own blocks, not hours: "daily" is 211 blocks (one per 51-slot round of 8 s, 23.9 h).
   The own-block count of every interval tells the cycles apart: a block-count pool (kaos) has the
   same count between payouts (211); a timer pool varies (208-214) with an even ARK per hour; a
   fixed-period pool varies more (hash: 191-209, it pays 211-block chunks from a backlog) with an
   even ARK per payout. Both readings are tried on the ordinary payouts and the one that makes them
   most even (by median spread, so one payout still being sent can't swing it) is used; when
   neither is clearly more even, the time since the last payout is used.

14. Fees. Some scripts share rewards + fees, others keep the fees and share block rewards only.
   Fees are ~0.04% of forged on mainnet today, too little to matter; once they reach 0.25%, the
   share is also measured on rewards only and that reading is kept when it is clearly rounder.

Two numbers come out:
- share: what a voter actually receives as a % of their proportional cut of everything forged.
  This is the number a voter cares about.
- effective: everything paid to voters / everything forged. Lower than `share` when vote weight
  isn't paid (operator self-vote, minimums, blacklists, caps, new voters).
"""
from __future__ import annotations

import argparse
import itertools
import math
import json
import statistics
import sys
import time
from collections import defaultdict

from ms_api import Client, ApiError

SATOSHI = 10 ** 18          # wei per TARK (the name stays from ARK Core's 10^8)
ROUND = 51                  # validators per round (main() reads roundValidators; 53 before rc.10)
BLOCK_TIME = 8              # seconds per block (more after missed proposals)
RUN_GAP = 20 * 60           # txs closer than this belong to the same payout run
MERGE_GAP = 2 * 3600        # ...or closer than this, when runs are >= MERGE_IF apart
MERGE_IF = 6 * 3600
WINDOW_DAYS = 7
MIN_RUNS = 3
MAX_RUNS = 21               # window cap: every interval gets its own block count
LOOKBACK_DAYS = 30
MIN_VOTER_BALANCE = SATOSHI  # voters below 1 TARK are ignored
MIN_PAID_VOTERS = 1         # mainnet: 3 paid voters before a payer counts as sharing; testnet
                            # validators have one or two voters
PRIVATE_MAX_VOTERS = 0      # mainnet: 19 (a pool with fewer than 20 voters is private); testnet
                            # pools are a handful of test wallets, so none is private by count
FREQUENT_H = 1              # mainnet: 6 (paying more often is private); testnet pools pay often
IN_PROGRESS = 5 * 60        # a run whose last tx is younger than this may still be sending
SHARE_TOLERANCE = 0.3       # % of noise allowed before rounding the share down to a whole percent
BAND = 0.02                 # +- around the estimate that counts as "on the share"
MATCH_TOL = 0.015           # redirect amount must match the shortfall within 1.5%
CUT_TOL = 0.005             # combined redirect+operator: remainder within 0.5% of forged
MOVES_DAYS = 14             # voters' balance changes are looked up this far back (method 11)
VOTE_LOOKBACK_DAYS = 180    # new voters to measure payout delay from (votes are ~1/day network-wide)
DELAY_MIN_DAYS = 3          # a voter needs this long for a first (partial) and a full payout
DELAY_SAMPLES = 3
DELAY_FIT_DAYS = 3          # delays tried when no new voter shows one (balance moves reach back 14 days)


# --------------------------------------------------------------------------------------------
# Fetching (Mainsail API). Everything is normalised to what the analysis below expects:
# timestamps in unix seconds, amounts in wei, addresses in lower case (CASE keeps the API's
# checksummed spelling for the page), a validator's "publicKey" is its address.
# --------------------------------------------------------------------------------------------

CONSENSUS = "0x535b3d7a252fa034ed71f0c53ec0c6f784cb64e1"
MULTIPAYMENT = "0x00efd0d4639191c49908a7bddbb9a11a994a8527"
USERNAMES = "0x2c1de3b4dbb4adebebb5dcecae825be2a9fc6eb6"
CONTRACTS = {CONSENSUS, MULTIPAYMENT, USERNAMES}
SEL_PAY, SEL_VOTE, SEL_UNVOTE = "084ce708", "6dd7d8ea", "3174b689"

CASE = {}                   # lower case address -> the API's EIP-55 spelling


def lc(a):
    """Lower-case an address, remembering how the API spelled it."""
    if not a:
        return ""
    low = a.lower()
    if a != low or low not in CASE:
        CASE[low] = a
    return low


def unix(ms):
    return int(ms) // 1000


def _word(d, i):
    return d[8 + i * 64: 8 + (i + 1) * 64]


def _at(d, byte):
    return d[8 + byte * 2: 8 + byte * 2 + 64]


def _array(d, i):
    off = int(_word(d, i) or "0", 16)
    n = int(_at(d, off) or "0", 16)
    return [_at(d, off + 32 + 32 * k) for k in range(min(n, 1000))], off + 32 + 32 * n


def memo_text(hexdata):
    """Printable UTF-8 text, or '' (a transfer's data, or the bytes after a multipayment's arguments)."""
    try:
        t = bytes.fromhex(hexdata).decode("utf-8")
    except (ValueError, UnicodeDecodeError):
        return ""
    return t if t and all(ch >= " " or ch in "\t\n\r" for ch in t) and "\x7f" not in t else ""


def tx_fee(t):
    r = t.get("receipt") or {}
    return int(r.get("gasUsed") or t.get("gas") or 0) * int(t.get("gasPrice") or 0)


def tx_ok(t):
    r = t.get("receipt")
    return not r or int(r.get("status", 1)) == 1


def norm_tx(t):
    """Transfer or multipayment -> {ts, id, sender, multi, vendor, payments:[(addr, amount)]}; else None.
    A multipayment is a MultiPayment.pay(address[], uint256[]) call; a memo may follow its arguments."""
    if not tx_ok(t):
        return None
    data = (t.get("data") or "").removeprefix("0x").lower()
    to = lc(t.get("to") or "")
    if to == MULTIPAYMENT and data[:8] == SEL_PAY:
        rec, end1 = _array(data, 0)
        amt, end2 = _array(data, 1)
        pays = [(lc("0x" + r[24:]), int(a, 16)) for r, a in zip(rec, amt)]
        vendor = memo_text(data[8 + max(64, end1, end2) * 2:])
        multi = True
    elif to and to not in CONTRACTS and int(t.get("value") or 0) > 0:
        pays = [(to, int(t["value"]))]
        vendor = memo_text(data)
        multi = False
    else:
        return None
    return {"ts": unix(t["timestamp"]), "id": t["hash"], "sender": lc(t["from"]), "multi": multi,
            "vendor": vendor, "payments": pays}


def fetch_sent(c: Client, address, now, window_days=WINDOW_DAYS, lookback_days=LOOKBACK_DAYS):
    """Outgoing payouts, newest first, until we have the window plus one run before it.
    -> (txs, newest payout ts even if older than the lookback, or None)"""
    window_start = now - window_days * 86400
    oldest_allowed = now - lookback_days * 86400
    out, newest = [], None
    for t in c.pages(f"/wallets/{address}/transactions/sent?orderBy=timestamp:desc", max_pages=40):
        ts = unix(t["timestamp"])
        n = norm_tx(t)
        if n and newest is None:
            newest = ts
        if ts < oldest_allowed:
            break
        if n:
            out.append(n)
        if ts < window_start - MERGE_GAP and len(out) % 25 == 0:
            runs = group_runs(out)
            if len(runs) > MIN_RUNS and runs[0]["ts"] < window_start:
                break
    return out, newest


def fetch_voters(c: Client, address):
    """{voter: balance} of voters with at least MIN_VOTER_BALANCE (the API's balance.from only takes
    numbers below 2^53 wei, so the minimum is applied here)."""
    voters = {}
    for v in c.pages(f"/validators/{address}/voters?orderBy=balance:desc", max_pages=60):
        b = int(v["balance"])
        if b < MIN_VOTER_BALANCE:
            break
        voters[lc(v["address"])] = b
    return voters


_network = None


def network_txs(c: Client, now, days):
    """Every transaction of the last `days` days, newest first (the testnet has a few a day), cached
    for the run and extended further back when asked for more days."""
    global _network
    if _network and _network[0] <= now - days * 86400:
        return [t for t in _network[1] if unix(t["timestamp"]) >= now - days * 86400]
    rows = []
    for t in c.pages("/transactions?orderBy=timestamp:desc", max_pages=200):
        if unix(t["timestamp"]) < now - days * 86400:
            break
        rows.append(t)
    _network = (now - days * 86400, rows)
    return rows


def fetch_recent_votes(c: Client, now, days=VOTE_LOOKBACK_DAYS):
    """Vote transactions -> {voter: [(ts, [votes]), ...]} oldest first, every one (a wallet that joined
    a validator and later switched away only shows the join in an older one), in ARK Core's form: "+v" for
    the validator voted, "-v" for the one left. vote(address) switches a vote in one transaction, and
    neither it nor its receipt names the validator left, so that comes from the wallet's previous vote
    (all vote transactions ever are read: a page or two on the testnet). Votes carried over from ARK
    Core in the snapshot have no transaction: switching away from one shows as "+new" only."""
    hist = defaultdict(list)
    for t in c.pages(f"/transactions?to={CONSENSUS}&orderBy=timestamp:asc", max_pages=100):
        data = (t.get("data") or "").removeprefix("0x").lower()
        if tx_ok(t) and data[:8] in (SEL_VOTE, SEL_UNVOTE):
            hist[lc(t["from"])].append((unix(t["timestamp"]), data[:8], lc("0x" + _word(data, 0)[24:])))
    out = {}
    for w, vs in hist.items():
        prev, rows = None, []
        for ts, sel, target in vs:
            if sel == SEL_VOTE:
                rows.append((ts, (["-" + prev] if prev and prev != target else []) + ["+" + target]))
                prev = target
            else:
                rows.append((ts, ["-" + prev] if prev else ["-"]))
                prev = None
        if rows and rows[-1][0] >= now - days * 86400:
            out[w] = rows
    return out


def vote_spans(hist, pk, is_voter):
    """[(start, end)] a wallet voted for pk; None = before the scan / still voting."""
    spans, start, voting = [], None, None        # voting None: unknown before the first tx naming pk
    for ts, vs in hist:
        if "-" + pk in vs:
            if voting is not False:
                spans.append((start if voting else None, ts))
            voting = False
        if "+" + pk in vs:
            start, voting = ts, True
    if voting:
        spans.append((start, None))
    elif voting is None and is_voter:
        spans.append((None, None))
    return spans


def latest_join(hist, pk):
    """Time of the wallet's latest vote for pk, or None."""
    return next((ts for ts, vs in reversed(hist) if "+" + pk in vs), None)


def balance_moves(c: Client, now, days=MOVES_DAYS):
    """{address: [(ts, change)]} for every balance change by a transaction in the last `days` days:
    the sender pays value + gas (gas only when the call failed), a transfer's recipient and every
    multipayment recipient get theirs. A voter's weight is its balance, so these change a
    validator's votes without any vote transaction (method 11). On a network this small payouts
    compound fast (a voter getting 80% of a validator's rewards grows by a few % a day), so all of
    them count, not just big ones. Validators' block rewards are added per voter (moves_of)."""
    moves = defaultdict(list)
    for t in network_txs(c, now, days):
        ts, fee, sender = unix(t["timestamp"]), tx_fee(t), lc(t["from"])
        if not tx_ok(t):
            moves[sender].append((ts, -fee))
            continue
        value = int(t.get("value") or 0)
        moves[sender].append((ts, -(value + fee)))
        n = norm_tx(t)
        if n:
            for a, amt in n["payments"]:
                moves[a].append((ts, amt))
    return moves


VALIDATORS = set()          # active and standby validators' addresses (main fills it)
_rewards = {}


def moves_of(c: Client, w, now, days=MOVES_DAYS):
    """A wallet's balance changes: transactions, plus its block rewards and fees if it is a validator
    (a validator voting for itself, like geop5, gains a reward with every block it produces)."""
    out = list(balance_moves(c, now, days).get(w, ()))
    if w in VALIDATORS:
        if w not in _rewards:
            since = (now - days * 86400) * 1000
            _rewards[w] = [(unix(b["timestamp"]), int(b["reward"]) + int(b.get("fee") or 0))
                           for b in c.pages(f"/validators/{w}/blocks?timestamp.from={since}", max_pages=100)]
        out += _rewards[w]
    return out


def fetch_first_payouts(c: Client, voter, payer, since, n=10):
    """[(ts, amount)] the payer sent to the voter after `since`, oldest first."""
    d = c.get(f"/wallets/{voter}/transactions/received?orderBy=timestamp:asc"
              f"&timestamp.from={since * 1000}&limit=50")
    out = []
    for t in d["data"]:
        n_ = norm_tx(t)
        if n_ and n_["sender"] == payer:
            out.append((n_["ts"], sum(a for r, a in n_["payments"] if r == voter)))
    return out[:n]


def fetch_forged(c: Client, pk, boundaries):
    """boundaries = [t0, t1, ..., tn] -> forged per interval (ti-1, ti] and in total (unix seconds).
    Every block is read and counts with its own reward and fee (the proposer gets all gas fees): the
    reward changes at milestones (0 before block 25,855,083), and rc.10 refuses fee and reward filters."""
    rows = [(unix(b["timestamp"]), int(b["reward"]), int(b.get("fee") or 0))
            for b in c.pages(f"/validators/{pk}/blocks?timestamp.from={boundaries[0] * 1000 + 1}"
                             f"&timestamp.to={boundaries[-1] * 1000}", max_pages=100)]
    per_run = []
    for a, b in zip(boundaries, boundaries[1:]):
        got = [r + f for ts, r, f in rows if a < ts <= b]
        per_run.append({"from": a, "to": b, "blocks": len(got), "forged": sum(got)})
    rewards, fees = sum(r for _, r, _ in rows), sum(f for _, _, f in rows)
    return {"blocks": len(rows), "rewards": rewards, "fees": fees, "forged": rewards + fees,
            "per_run": per_run}


# --------------------------------------------------------------------------------------------
# Pure analysis (no I/O): ports 1:1 to the web page
# --------------------------------------------------------------------------------------------

def _group(txs, gap):
    runs = []
    for t in txs:
        if runs and t["ts"] - runs[-1]["last"] < gap:
            runs[-1]["txs"].append(t)
            runs[-1]["last"] = t["ts"]
        else:
            runs.append({"ts": t["ts"], "last": t["ts"], "txs": [t]})
    return runs


def group_runs(txs):
    txs = sorted(txs, key=lambda t: t["ts"])
    runs = _group(txs, RUN_GAP)
    if len(runs) >= 3:
        gaps = [b["ts"] - a["ts"] for a, b in zip(runs, runs[1:])]
        if statistics.median(gaps) >= MERGE_IF:
            runs = _group(txs, MERGE_GAP)
            # Batches of one payout can be hours apart (hash: 2-4 h on some days). Merge pieces
            # within a quarter of the pool's own interval: ~6 h for daily pools, 2 h at 6-hourly.
            if len(runs) >= 3:
                gaps = [b["ts"] - a["ts"] for a, b in zip(runs, runs[1:])]
                wide = statistics.median(gaps) / 4
                if wide > MERGE_GAP:
                    runs = _group(txs, wide)
    for r in runs:
        pays = defaultdict(int)
        for t in r["txs"]:
            for a, amt in t["payments"]:
                pays[a] += amt
        r["pays"] = dict(pays)
    return runs


def pick_window(runs, now, window_days=WINDOW_DAYS, min_runs=MIN_RUNS):
    """-> (boundary run, [runs in window]) or None. Drops a run that may still be sending."""
    runs = [r for r in runs if now - r["last"] >= IN_PROGRESS]
    if len(runs) < 2:
        return None
    start = now - window_days * 86400
    idx = next((i for i, r in enumerate(runs) if r["ts"] >= start), len(runs))
    idx = min(idx, max(1, len(runs) - min_runs))      # at least min_runs if history allows
    idx = max(idx, 1, len(runs) - MAX_RUNS)           # a boundary run before the window; cap
    return runs[idx - 1], runs[idx:]


def weighted_median(pairs):
    pairs = sorted(pairs)
    total = sum(w for _, w in pairs)
    acc = 0
    for v, w in pairs:
        acc += w
        if acc >= total / 2:
            return v
    return pairs[-1][0] if pairs else None


def weighted_quantile(pairs, q):
    pairs = sorted(pairs)
    total = sum(w for _, w in pairs)
    acc = 0
    for v, w in pairs:
        acc += w
        if acc >= q * total:
            return v
    return pairs[-1][0] if pairs else None


def ratio_mode(pairs, half=0.0075):
    """Densest ratio bin [v, v + 2*half], scored by share of voters + share of vote weight."""
    vals = sorted(pairs)
    n, total = len(vals), sum(w for _, w in vals) or 1
    best, best_s = None, -1
    for v, _ in vals:
        inside = [wt for x, wt in vals if v <= x <= v + 2 * half]
        score = len(inside) / n + sum(inside) / total
        if score > best_s:
            best_s, best = score, v + half
    return best


def round_share(pct):
    """Whole percent, rounded down, allowing for SHARE_TOLERANCE of measurement noise
    (84.86 -> 85, 75.33 -> 75, 98.54 -> 98, 49.70 -> 50)."""
    return int(math.floor(round(pct + SHARE_TOLERANCE, 6)))


def off_round(est):
    """Distance in % from the nearest multiple of 5% (share settings almost always are one)."""
    p = 100 * est
    return abs(p - 5 * round(p / 5))


def _nice(levels):
    """round numbers, roundest first within each power of ten: 10, 50, 20, 25, then 1-9 x 10^k"""
    for m in levels:
        for k in range(-1, 8):
            yield m * 10 ** k


def roundest_between(lo, hi):
    """The roundest number in (lo, hi]: operators set minimums at round numbers (geops: 10 ARK,
    seen as 'unpaid below 8.2, paid from 18.3'). None if there is none."""
    for levels in ((1,), (5,), (2, 2.5), (3, 4, 6, 7, 8, 9), (1.5,)):
        found = [x for x in _nice(levels) if lo < x <= hi]
        if found:
            return max(found) if levels == (1,) else min(found)
    return None


def round_cap(x):
    """A measured cap snapped to the nearest round number within 10% (caps are set as 60k, 100k ...)."""
    if not x:
        return x
    best = min(_nice((1, 1.5, 2, 2.5, 3, 4, 5, 6, 7, 8, 9)), key=lambda n: abs(n - x))
    return best if abs(best - x) <= 0.1 * x else x


def nominal_interval(h):
    for n in (24, 12, 8, 6):
        if abs(h - n) <= n * 0.17:
            return n
    return None


def period_model(addr, boundary_run, runs_window, per_run):
    """Forged per payout if the pool pays a whole number of nominal periods per payout at
    drifting times (method 13). -> (per-run forged, period h), or None when the time since the
    last payout fits the pool's payouts better."""
    ts = [boundary_run["ts"]] + [r["ts"] for r in runs_window]
    nom = nominal_interval(statistics.median((b - a) / 3600 for a, b in zip(ts, ts[1:])))
    if not nom:
        return None
    k = [round((t - ts[0]) / (nom * 3600)) for t in ts]
    if k[-1] < MIN_RUNS or any(b < a for a, b in zip(k, k[1:])):
        return None
    # a period is a whole number of the validator's own blocks (one per 53-block round of 8 s
    # blocks: 203 for "daily"; fewer when proposals are missed)
    blocks = sum(p.get("blocks", 0) for p in per_run)
    if not blocks:
        return None
    per_block = sum(p["forged"] for p in per_run) / blocks
    period_blocks = int(nom * 3600 / (BLOCK_TIME * ROUND))
    # ordinary payouts only (one period after the previous one): if the pool pays the time since
    # the last payout, payout / hours is even; if it pays a fixed period, the payout itself is
    # a period paid in parts (mainnet hash split one 210-block chunk into 256 + 165 ARK, 9 h apart)
    # is one payout: the parts are added up, timed by the first
    out, hrs, blks = [], [], []
    j = 0
    while j < len(runs_window):
        amt = sum(a for x, a in runs_window[j]["pays"].items() if x != addr)
        nb, n = per_run[j].get("blocks", 0), 1
        while j + n < len(runs_window) and k[j + n + 1] == k[j + 1]:
            amt += sum(a for x, a in runs_window[j + n]["pays"].items() if x != addr)
            nb += per_run[j + n].get("blocks", 0)
            n += 1
        h = (ts[j + 1] - ts[j]) / 3600
        if k[j + 1] - k[j] == 1 and 0.75 * nom <= h <= 1.25 * nom:
            out.append(amt)
            hrs.append(h)
            blks.append(nb)
        j += n
    if len(out) < 4:
        return None
    # the period's own block count, read from what each payout sends out in all when that is
    # within a few blocks of the most the period holds (mainnet hash: 210, not 211)
    paid_blocks = statistics.median(out) / per_block
    if abs(paid_blocks - period_blocks) <= 3:
        period_blocks = round(paid_blocks)
    alt = [per_block * period_blocks * (b - a) for a, b in zip(k, k[1:])]

    def cv(xs):
        # median spread, not the standard deviation: one payout still being sent (hash: 317 of 420
        # ARK out, the operator's part not yet) must not make a fixed-period pool read as a timer
        m = statistics.median(xs)
        return statistics.median(abs(x - m) for x in xs) / m if m else None

    a, b = cv([o / h for o, h in zip(out, hrs)]), cv(out)
    if a is None or b is None or b >= 0.5 * a:
        return None
    # payouts that follow the validator's own block count (a block-count pool whose hours vary
    # with its misses: geop5 pays every 25 of its blocks) are not a fixed period of time
    if all(blks):
        per_block = cv([o / n for o, n in zip(out, blks)])
        if per_block is not None and per_block <= b + 0.01:
            return None
    return alt, nom


def voter_ratios(voters, V, addr, boundary_run, runs_window, per_run, v_runs=None, minus=0, o_runs=None):
    """-> {address: (ratio, due at 100%)} measured between each voter's own payouts (method 4).
    v_runs: votes at each payout ([boundary] + window), so interval j is owed on v_runs[j + 1]
    (method 11). minus: votes left out of the split (operator-owned, method 12; or the
    validator's self-vote, method 15), one amount or one per interval. o_runs: {voter: [its part
    of interval j's forged]} for voters who joined, left or moved funds in it: their weight over
    the votes at each moment they voted, not over the interval's average votes (mainnet: a 498k
    voter that left deadblock 2.5 h into a day was owed on the 1.65M votes of those hours, not on
    the day's 1.19M, and read 76% instead of 80%)."""
    o_runs = o_runs or {}

    def mj(j):        # minus may be one amount or one per interval (a self-vote whose balance moves)
        if isinstance(minus, (list, tuple)):
            return minus[j] if j is not None else sum(minus) / max(1, len(minus))
        return minus
    cum = [0]
    for p in per_run:
        cum.append(cum[-1] + p["forged"])
    hist = defaultdict(list)
    for i, r in enumerate([boundary_run] + runs_window):
        for a, amt in r["pays"].items():
            if a in voters and a != addr:
                hist[a].append((i, amt))
    out = {}
    for a, h in hist.items():
        first, last = h[0][0], h[-1][0]
        if last > first and voters[a] > 0:
            got = sum(amt for i, amt in h if i > first)
            if v_runs:
                o = o_runs.get(a)
                due = sum((o[j] * v_runs[j + 1] if o else voters[a]) * per_run[j]["forged"]
                          / (v_runs[j + 1] - mj(j)) for j in range(first, last))
            else:
                due = (cum[last] - cum[first]) * voters[a] / (V - mj(None))
            if due > 0:  # no weight in any of its runs: nothing to measure it against
                out[a] = (got / due, due)
    return out


def detect_cap(paid, voters, addr):
    """Top voters (by balance) paid identical amounts despite different balances -> cap.
    -> (cap amount over the window, [addresses]) or None"""
    top = sorted((a for a in paid if a in voters and a != addr), key=lambda a: -voters[a])
    if len(top) < 2:
        return None
    cap = paid[top[0]]
    group = [a for a in itertools.takewhile(lambda a: abs(paid[a] - cap) <= 0.002 * cap, top)]
    if len(group) >= 2 and voters[group[0]] > 1.03 * voters[group[-1]]:
        return cap, group
    return None


def match_redirects(est, F, V, voters, paid, seen, n_runs, addr, skip):
    """Recipients that carry a voter's payout (method 7).
    -> [{to, voters:[...], amount, operator_part}]"""
    floor = 0.003 * F
    deficits = {}
    for a, b in voters.items():
        if a == addr or a in skip:
            continue
        due = est * F * b / V
        d = due - paid.get(a, 0)
        if d >= floor and paid.get(a, 0) < 0.9 * due:
            deficits[a] = d
    if not deficits:
        return []
    # candidates: regular non-voter recipients, and the excess of voters paid far above the band
    cands = []
    for x, p in paid.items():
        if x == addr or seen[x] < max(1, 0.5 * n_runs):
            continue
        if x not in voters:
            cands.append((x, p))
        elif x not in skip:
            excess = p - est * F * voters[x] / V
            if excess >= floor and p > (est * 1.5 + 0.05) * F * voters[x] / V:
                cands.append((x, excess))
    cands.sort(key=lambda c: -c[1])
    found, used, combined_done = [], set(), False

    def subsets(free):
        """one voter, two voters, then all of them"""
        for v, d in free:
            yield [v], d
        for (v1, d1), (v2, d2) in itertools.combinations(free[:15], 2):
            yield [v1, v2], d1 + d2
        if len(free) > 2:
            yield [v for v, _ in free], sum(d for _, d in free)

    for x, m in cands:
        free = sorted(((v, d) for v, d in deficits.items() if v not in used), key=lambda vd: -vd[1])
        hit, op_part = next((vs for vs, d in subsets(free) if abs(m - d) <= MATCH_TOL * d), None), 0
        if not hit and not combined_done:
            for vs, d in subsets(free):
                r = m - d
                if r > 0 and abs(r / F - (1 - est)) <= CUT_TOL:
                    hit, op_part, combined_done = vs, r, True
                    break
        if hit:
            used.update(hit)
            found.append({"to": x, "voters": hit, "amount": m - op_part, "operator_part": op_part,
                          "partial": [v for v in hit if paid.get(v, 0) > 0]})
    return found


def window_votes(votes_at, events, t0, t1):
    """Time-averaged votes over the forging window (t0, t1] (method 11)."""
    cuts = [t0] + sorted(ts for ts, _ in events if t0 < ts < t1) + [t1]
    return int(sum(votes_at(a) * (b - a) for a, b in zip(cuts, cuts[1:])) / max(1, t1 - t0))


def estimate_delay(samples, est, rate_per_s, V, voters):
    """samples: [(vote ts, voter, [(payout ts, amount)])] -> per-sample delay (method 10)."""
    out = []
    for t_vote, v, pays in samples:
        if not pays:
            out.append({"voter": v, "voted": t_vote, "paid": False})
            continue
        t1, a1 = pays[0]
        if len(pays) >= 2 and pays[-1][0] > t1:
            accrual = sum(a for _, a in pays[1:]) / (pays[-1][0] - t1)
            how = "payouts"
        elif est:
            accrual = est * rate_per_s * voters[v] / V
            how = "share"
        else:
            continue
        covered = a1 / accrual if accrual else 0
        out.append({"voter": v, "voted": t_vote, "paid": True, "method": how,
                    "first_payout_h": round((t1 - t_vote) / 3600, 1),
                    "delay_h": round((t1 - t_vote - covered) / 3600, 1)})
    return out


def analyze(delegate, voters, runs_window, boundary_run, forged, now, payer=None,
            side=None, transfers_only=False, v_window=None, joined=None, v_runs=None, w_runs=None, o_runs=None, j_runs=None):
    """side: {address: amount} single transfers sent during the window by a multipayment payer
    (operator income). transfers_only: the payer pays everyone with single transfers."""
    side = side or {}
    joined = joined or set()          # voters who joined during/after the window: not owed for all of it
    addr = delegate["address"]
    V = v_window or int(delegate["votes"])      # votes during the window (method 11)
    F_actual = forged["forged"]
    fixed_period = period_model(addr, boundary_run, runs_window, forged["per_run"])
    if fixed_period:      # method 13: measure against whole periods, not the drifting payout times
        forged = dict(forged, forged=sum(fixed_period[0]),
                      per_run=[dict(p, forged=f) for p, f in zip(forged["per_run"], fixed_period[0])])
    F = forged["forged"]
    n_runs = len(runs_window)
    times = [boundary_run["ts"]] + [r["ts"] for r in runs_window]
    gaps_h = [(b - a) / 3600 for a, b in zip(times, times[1:])]
    med_gap = statistics.median(gaps_h)
    res = {
        "username": delegate["username"], "address": addr, "rank": delegate["rank"],
        "votes": int(delegate["votes"]) / SATOSHI, "votes_window": V / SATOSHI,
        "voters": len(voters), "payer": payer or addr,
        "window": {"from": times[0], "to": times[-1], "runs": n_runs,
                   "hours": round((times[-1] - times[0]) / 3600, 1)},
        "schedule": {
            "median_interval_h": round(med_gap, 2),
            "irregularity": round(statistics.pstdev(gaps_h) / med_gap, 2) if len(gaps_h) > 1 else None,
            "payouts_per_day": round(24 / med_gap, 1),
            "txs_per_run": round(sum(len(r["txs"]) for r in runs_window) / n_runs, 1),
            "last_payout_h_ago": round((now - runs_window[-1]["last"]) / 3600, 1),
        },
        "forged": {"blocks": forged["blocks"], "ark": F_actual / SATOSHI,
                   "fees_pct": round(100 * forged["fees"] / F_actual, 2) if F_actual else 0},
        "fixed_period_h": fixed_period[1] if fixed_period else None,
        "flags": [],
    }
    if F <= 0:
        res["status"] = "no blocks"
        return res

    paid, seen = defaultdict(int), defaultdict(int)
    for r in runs_window:
        for a, amt in r["pays"].items():
            paid[a] += amt
            seen[a] += 1
    total_out = sum(p for a, p in paid.items() if a != addr)
    due100 = {a: F * b / V for a, b in voters.items()}      # a voter's cut at 100%
    # a voter who joined in the window is owed only from then on (method 8): j_runs = its part of
    # each interval's forged
    for a, js in (j_runs or {}).items():
        due100[a] = sum(x * p["forged"] for x, p in zip(js, forged["per_run"]))

    basis = forged["per_run"]

    def measure(minus=0):
        ratios = voter_ratios(voters, V, addr, boundary_run, runs_window, basis, v_runs, minus, o_runs)
        cap = detect_cap(paid, voters, addr)
        capped = set(cap[1]) if cap else set()
        pool = [(r, voters[a], due) for a, (r, due) in ratios.items() if a not in capped]
        est = None
        if pool:
            mode = ratio_mode([(r, w) for r, w, _ in pool])
            band = [(r, due) for r, _, due in pool if abs(r - mode) <= BAND]
            # aggregate over the band: total paid / total due. Voters' deposits and withdrawals
            # during the window push single ratios up or down; the aggregate averages that out.
            est = sum(r * due for r, due in band) / sum(due for _, due in band)
        return ratios, cap, capped, est

    ratios, cap, capped, est = measure()
    # some scripts share rewards + fees, others keep the fees: with fees a real part of forged
    # (>= 0.25%), measure on rewards only too and keep it if it is clearly rounder (method 14)
    fee_basis = False
    if est is not None and forged.get("fees", 0) >= 0.0025 * F:
        keep = forged["rewards"] / (forged["rewards"] + forged["fees"])
        basis = [dict(p, forged=p["forged"] * keep) for p in forged["per_run"]]
        again = measure()
        if again[3] is not None and off_round(again[3]) + 0.2 < off_round(est):
            ratios, cap, capped, est = again
            fee_basis = True
        else:
            basis = forged["per_run"]
    # the validator's vote for itself: ark-tbw leaves the validator's own wallet out of the split
    # by default (include_self = false) and gives its weight to the other voters (ineligible =
    # "redistribute"), so they read share / (1 - self part). The self-vote's balance swings with
    # every block reward and payout, so it is left out interval by interval (method 15).
    self_out, self_minus = False, 0
    if est is not None and voters.get(addr, 0) > 0 and not paid.get(addr):
        sw = (w_runs or {}).get(addr)
        self_minus = list(sw) if sw else voters[addr]
        again = measure(self_minus)
        if again[3] is not None and off_round(again[3]) + 0.2 < off_round(est):
            ratios, cap, capped, est = again
            self_out = True
    redirects = match_redirects(est, F, V, voters, paid, seen, n_runs, addr, capped | joined) \
        if est is not None and not transfers_only else []
    # a voter's whole cut arriving with the operator cut: the operator's own votes, left out of
    # the voters' split (method 12). Measure the share again without them.
    own = [rd for rd in redirects if rd["operator_part"] > 0]
    own_voters = [v for rd in own for v in rd["voters"]]
    own_votes = sum(voters[v] for v in own_voters)
    if own_votes:
        again = measure(own_votes)
        if again[3] is not None:
            # whatever the own wallets still get at their own address comes out of the same pool
            again = again[:3] + (again[3] + sum(paid.get(v, 0) for v in own_voters) / F,)
        if again[3] is not None and off_round(again[3]) <= 0.5 and off_round(est) >= 1.0:
            ratios, cap, capped, est = again
            redirects = [rd for rd in redirects if rd["operator_part"] <= 0]
        else:                        # the pool counts those votes: a redirect + operator cut
            own, own_voters, own_votes = [], [], 0
    hi = est * 1.5 + 0.05 if est is not None else None
    redirected_to = defaultdict(int)          # recipient -> amount credited to voters
    redirect_voters = {}
    for rd in redirects:
        redirected_to[rd["to"]] += rd["amount"]
        for v in rd["voters"]:
            redirect_voters[v] = rd["to"]

    # split every recipient's amount into voter / operator / other
    to_voters = defaultdict(int)
    groups = {"voters": 0, "operator": 0, "other": 0}
    operators = defaultdict(int)
    for a, p in paid.items():
        if a == addr:
            continue
        v_part = 0
        if a in voters:
            # a voter with no weight in the window (emptied its wallet, or voted with an empty one)
            # has nothing to measure against: what it got counts as a voter payout (paid for time
            # before the window), never as operator income
            r = ratios[a][0] if a in ratios else (p / due100[a] if due100[a] > 0 else None)
            v_part = p if (r is None or hi is None or r <= hi or a in capped) else min(p, est * due100[a])
        v_part += min(redirected_to.get(a, 0), p - v_part)
        rest = p - v_part
        is_op = rest > 0 and (a in voters or (rest >= 0.01 * F and seen[a] >= max(1, 0.5 * n_runs))
                              or a in redirected_to)
        groups["voters"] += v_part
        to_voters[a] = v_part
        if is_op:
            groups["operator"] += rest
            operators[a] += rest
        else:
            groups["other"] += rest

    paid_voters = {a for a in paid if a in voters and a != addr} | set(redirect_voters)
    per_run_amounts = defaultdict(list)
    for r in runs_window:
        for a, amt in r["pays"].items():
            per_run_amounts[a].append(amt)
    fixed = {a for a, v in per_run_amounts.items() if a in voters and len(v) >= 3 and len(v) == n_runs
             and max(v) - min(v) <= 1 and v[0] % 1_000_000 == 0}       # identical, whole 0.01 ARK
    off = [(a, r) for a, (r, _) in ratios.items()
           if est is not None and abs(r - est) > BAND and r <= hi and a not in capped
           and a not in redirect_voters]
    tiers = []
    for a, r in sorted(off, key=lambda ar: ar[1]):
        if a in fixed:
            continue
        if tiers and abs(r - tiers[-1]["r"]) <= 0.01:
            tiers[-1]["n"] += 1
            tiers[-1]["w"] += voters[a]
        else:
            tiers.append({"r": r, "n": 1, "w": voters[a]})
    tiers = [{"rate": round(100 * t["r"], 1), "voters": t["n"], "pct_votes": round(100 * t["w"] / V, 1)}
             for t in tiers if t["n"] >= 3 or t["w"] >= 0.05 * V]
    unpaid = {a: b for a, b in voters.items() if a not in paid_voters and a != addr}
    measured = [(r, voters[a]) for a, (r, _) in ratios.items()]

    # voters paid far above the share: their excess is operator income (operator's own vote,
    # partner deal); they are left out of the confidence
    over = {a for a, (r, _) in ratios.items() if hi is not None and r > hi}

    # maximum weight with a single voter above it: the largest voter alone at a lower rate
    single_cap = False
    if not cap and est is not None:
        top = max((a for a in ratios if a not in redirect_voters and a not in over),
                  key=lambda a: voters[a], default=None)
        if top and ratios[top][0] < est - BAND:
            cap, capped, single_cap = (paid[top], [top]), {top}, True

    # minimum weight: every unpaid voter is smaller than every paid one
    minimum = None
    paid_bal = [voters[a] for a in paid_voters]
    if paid_bal and len(unpaid) >= 3:
        lo = min(paid_bal)
        below = [b for b in unpaid.values() if b < lo]
        if len(below) >= 0.9 * len(unpaid) and lo >= 2 * SATOSHI:
            minimum = {"between_ark": [round(max(below) / SATOSHI, 1), round(lo / SATOSHI, 1)],
                       "ark": roundest_between(max(below) / SATOSHI, lo / SATOSHI),
                       "voters": len(below), "pct_votes": round(100 * sum(below) / V, 1)}
    new_unpaid = {a: b for a, b in unpaid.items() if a in joined}
    excluded = {a: b for a, b in unpaid.items()
                if a not in joined and (minimum is None or b >= min(paid_bal))}

    # confidence, from the large sample: share of voters + share of vote weight that sit on the
    # share or are explained (capped, fixed, redirected)
    c_in = c_all = w_in = w_all = 0
    for a in set(ratios) | set(redirect_voters):
        if a in over:
            continue
        ok = a in capped or a in redirect_voters or abs(ratios[a][0] - est) <= BAND
        c_all += 1
        w_all += voters[a]
        c_in += ok
        w_in += voters[a] if ok else 0
    conf = (c_in / c_all + w_in / w_all) / 2 if c_all and w_all else None

    def run_voter_part(j, a, amt):
        """Voter part of one run's payment: a voter that also takes the operator cut gets its
        share of that run's blocks at that run's weight (its balance may have grown since)."""
        if a in operators and a in voters and v_runs and est is not None:
            o = (o_runs or {}).get(a)
            m = self_minus[j] if self_out and isinstance(self_minus, list) else \
                (self_minus if self_out else 0)
            due = (o[j] * v_runs[j + 1] if o else voters[a]) * basis[j]["forged"] / max(1, v_runs[j + 1] - m)
            return min(amt, est * due)
        return amt * to_voters[a] / paid[a]

    # voters' part of each payout / what it was owed for. A payout with nothing forged for it is
    # the rest of the previous one's period paid in parts (method 13: hash split a day 256 + 165
    # ARK), so it is added to that one instead of showing on its own.
    per_run_effective = []
    for j, (r, pr) in enumerate(zip(runs_window, forged["per_run"])):
        got = sum(run_voter_part(j, a, amt) for a, amt in r["pays"].items() if a != addr and paid[a])
        if pr["forged"]:
            per_run_effective.append([got, pr["forged"]])
        elif per_run_effective:
            per_run_effective[-1][0] += got
    per_run_effective = [round(100 * g / f, 1) for g, f in per_run_effective][-7:]

    res.update({
        "fees_kept": fee_basis,
        "share_pct": round_share(100 * est) if est is not None else None,
        "share_raw_pct": round(100 * est, 2) if est is not None else None,
        "confidence": round(conf, 2) if conf is not None else None,
        "effective_pct": round(100 * groups["voters"] / F, 1),
        "operator_pct": round(100 * groups["operator"] / F, 1),
        "other_pct": round(100 * groups["other"] / F, 1),
        "kept_pct": round(100 * (1 - total_out / F), 1),
        "separate_transfers_pct": round(100 * sum(side.values()) / F, 1),
        "operators": [{"address": a, "pct": round(100 * p / F, 2), "voter": a in voters}
                      for a, p in sorted(operators.items(), key=lambda kv: -kv[1])],
        "self_vote_out": self_out,
        "own_votes": {"voters": own_voters, "to": [rd["to"] for rd in own],
                      "pct_votes": round(100 * own_votes / V, 1)} if own_votes else None,
        "redirects": [{"to": rd["to"], "voters": rd["voters"],
                       "pct_votes": round(100 * sum(voters[v] for v in rd["voters"]) / V, 1),
                       "pct_forged": round(100 * rd["amount"] / F, 2),
                       "with_operator_cut_pct": round(100 * rd["operator_part"] / F, 2),
                       "partial": len(rd["partial"])}
                      for rd in redirects],
        "cap": {"ark_per_run": round(cap[0] / n_runs / SATOSHI, 2), "voters": len(cap[1]), "single": single_cap,
                "votes_ark": round_cap(round(cap[0] / (est * F / V) / SATOSHI)) if est else None}
               if cap else None,
        "voters_paid": len(paid_voters),
        "voters_measured": len(ratios),
        "paid_weight_pct": round(100 * sum(voters[a] for a in paid_voters) / V, 1),
        "minimum": minimum,
        "over_rate": [{"address": a, "pct_votes": round(100 * voters[a] / V, 1),
                       "rate": round(100 * ratios[a][0], 1),
                       "pct_forged": round(100 * paid[a] / F, 1),
                       "fixed_ark_per_run": per_run_amounts[a][0] / SATOSHI if a in fixed else None}
                      for a in sorted(over, key=lambda a: -voters[a]) if voters[a] >= 0.01 * V],
        "excluded": {"count": len(excluded), "pct_votes": round(100 * sum(excluded.values()) / V, 1)},
        "new_voters": {"count": len(new_unpaid), "ark": round(sum(new_unpaid.values()) / SATOSHI)},
        "unpaid": {"count": len(unpaid), "weight_pct": round(100 * sum(unpaid.values()) / V, 1),
                   "self_vote_pct": round(100 * voters.get(addr, 0) / V, 1),
                   "largest": [{"address": a, "pct": round(100 * b / V, 1)}
                               for a, b in sorted(unpaid.items(), key=lambda kv: -kv[1])[:3]]},
        "fixed": [{"address": a, "pct_votes": round(100 * voters[a] / V, 1),
                   "ark_per_run": per_run_amounts[a][0] / SATOSHI} for a in fixed
                  if a in dict(off) or a in capped],
        "tiers": [t for t in tiers if t["voters"] >= 3],
        "off_rate": [{"address": a, "pct_votes": round(100 * voters[a] / V, 1), "rate": round(100 * r, 1)}
                     for a, r in sorted(off, key=lambda ar: -voters[ar[0]])
                     if a not in fixed and voters[a] >= 0.01 * V
                     and not any(t["voters"] >= 3 and abs(100 * r - t["rate"]) <= 1 for t in tiers)][:5],
        "transfers_only": transfers_only,
        "ratio_p10_p90": [round(100 * weighted_quantile(measured, q), 1) for q in (0.1, 0.9)]
                         if measured else None,
        "per_run_effective_pct": per_run_effective,
        "vendor": runs_window[-1]["txs"][0]["vendor"][:80],
    })
    res["status"], res["flags"] = classify(res, med_gap)
    return res


def classify(res, med_gap):
    flags = []
    s = res["schedule"]
    private = res["voters"] <= PRIVATE_MAX_VOTERS or res["transfers_only"] or med_gap < FREQUENT_H
    if res["cap"]:
        who = "largest voter" if res["cap"]["single"] else f"top {res['cap']['voters']} voters"
        flags.append(f"maximum weight: {who} paid as if holding ~{res['cap']['votes_ark']:,} TARK"
                     + (" (or a lower rate for that voter)" if res["cap"]["single"] else ""))
    if res["minimum"]:
        m = res["minimum"]
        lo, hi = m["between_ark"]
        at = f" ~{m['ark']:g} TARK" if m.get("ark") else ""
        flags.append(f"minimum weight{at}: {m['voters']} voters with {lo:g} TARK or less are not paid "
                     f"({m['pct_votes']}% of votes); the smallest paid voter has {hi:g} TARK")
    for o in res["over_rate"]:
        fx = f", fixed {o['fixed_ark_per_run']:g} TARK/run" if o["fixed_ark_per_run"] else ""
        flags.append(f"voter {o['address']} ({o['pct_votes']}% of votes) gets {o['pct_forged']}% of forged{fx}: "
                     f"the part above its share counts as operator")
    if res.get("fees_kept"):
        flags.append("shares block rewards only (keeps the fees)")
    if res.get("own_votes"):
        ov = res["own_votes"]
        flags.append(f"operator's own votes: {len(ov['voters'])} voter(s) with {ov['pct_votes']}% of votes, "
                     f"paid to {ov['to'][0]} with the operator cut and left out of the voters' split")
    for rd in res["redirects"]:
        extra = f" + {rd['with_operator_cut_pct']}% operator cut" if rd["with_operator_cut_pct"] else ""
        part = (f" ({rd['partial']} also get a token amount at their own address: redirect or "
                f"operator-owned votes)") if rd["partial"] else ""
        flags.append(f"redirect: {len(rd['voters'])} voter(s) with {rd['pct_votes']}% of votes "
                     f"paid to {rd['to']}{extra}{part}")
    for t in [t for t in res["tiers"] if t["pct_votes"] >= 0.5]:
        flags.append(f"tier: {t['voters']} voters ({t['pct_votes']}% of votes) get {t['rate']}%")
    for fx in res["fixed"]:
        flags.append(f"fixed: voter {fx['address']} ({fx['pct_votes']}% of votes) "
                     f"gets {fx['ark_per_run']:g} TARK per run")
    for o in res["off_rate"]:
        flags.append(f"voter {o['address']} ({o['pct_votes']}% of votes) gets {o['rate']}%")
    if res["excluded"]["pct_votes"] >= 2:
        flags.append(f"{res['excluded']['count']} voters ({res['excluded']['pct_votes']}% of votes) "
                     f"unpaid: self-vote, blacklist or new")
    if s["irregularity"] and s["irregularity"] > 0.5:
        flags.append("irregular schedule")
    if med_gap < FREQUENT_H:
        flags.append(f"pays every {med_gap:.1f} h: public pools pay daily or a few times a day")
    if res["transfers_only"]:
        flags.append("pays voters with single transfers, not multipayments: not a public pool")
    if 0 < PRIVATE_MAX_VOTERS >= res["voters"]:
        flags.append(f"fewer than {PRIVATE_MAX_VOTERS + 1} voters: a private pool (closed group "
                     f"or the operator's own wallets)")

    if res["voters_paid"] == 0 or not res["voters_measured"] or \
            (res["voters_paid"] < MIN_PAID_VOTERS and not private):
        return "not sharing", flags
    if private:                         # never shown, not even as gone dark
        return "private", flags
    stale_after = max(48, 3 * med_gap)
    if s["last_payout_h_ago"] > stale_after:
        return "stopped", flags
    if res["confidence"] is not None and res["confidence"] < 0.5:
        return "irregular", flags
    return "sharing", flags


# --------------------------------------------------------------------------------------------
# Orchestration
# --------------------------------------------------------------------------------------------

SHARING = ("sharing", "stopped", "irregular", "private")


def split_payouts(txs, voters):
    """Multipayment payers: runs come from multipayments; single transfers are operator income.
    -> (txs to build runs from, single transfers set aside, transfers_only)"""
    mps = [t for t in txs if t["multi"]]
    if mps:
        return mps, [t for t in txs if t not in mps], False
    return txs, [], True


def drop_partial(addr, brun, win):
    """The newest payout when it is still being sent: pools that pay in parts hours apart (hash:
    voters first, the operator's part later) would read it as a low payout. It is left out when it
    is below the others both in ARK and in ARK per hour (a pool paying the time since the last
    payout sends less after a short gap, but not less per hour)."""
    if len(win) <= MIN_RUNS:
        return win
    ts = [brun["ts"]] + [r["ts"] for r in win]
    out = [sum(a for x, a in r["pays"].items() if x != addr) for r in win]
    hrs = [max((b - a) / 3600, 0.1) for a, b in zip(ts, ts[1:])]
    m_out = statistics.median(out[:-1])
    m_rate = statistics.median(o / h for o, h in zip(out[:-1], hrs[:-1]))
    if out[-1] < 0.9 * m_out and out[-1] / hrs[-1] < 0.9 * m_rate:
        return win[:-1]
    return win


def evaluate_payer(c, delegate, voters, payer, txs, now, reward, shift=0, votes=None):
    run_txs, singles, transfers_only = split_payouts(txs, voters)
    picked = pick_window(group_runs(run_txs), now)
    if not picked:
        return None
    brun, win = picked
    win = drop_partial(delegate["address"], brun, win)
    side = defaultdict(int)
    for t in singles:
        if brun["ts"] < t["ts"] <= win[-1]["last"]:
            for a, amt in t["payments"]:
                if a != delegate["address"]:
                    side[a] += amt
    forged = fetch_forged(c, delegate["publicKey"],
                          [brun["ts"] - shift] + [r["ts"] - shift for r in win])
    pk, t0, t1 = delegate["publicKey"], brun["ts"] - shift, win[-1]["ts"] - shift
    votes = votes or {}
    # every wallet's spans of voting for this validator (method 11). Former voters (left during or
    # after the window) were owed for their time; their balance then is today's, minus later moves.
    spans = {w: vote_spans(h, pk, w in voters) for w, h in votes.items()
             if w in voters or any(pk in x for _, vs in h for x in vs)}
    former = [w for w, sp in spans.items() if w not in voters and any(e and e > t0 for _, e in sp)]
    base = dict(voters)
    for w in former:
        try:
            base[w] = int(c.get(f"/wallets/{w}")["data"]["balance"])
        except ApiError:
            pass
    former = [w for w in former if w in base]
    mv = {w: moves_of(c, w, now) for w in list(voters) + former}

    def bal_at(w, t):
        return base[w] - sum(d for ts, d in mv[w] if ts > t)

    def voting(w, t):
        return any((s_ is None or s_ < t) and (e is None or t <= e) for s_, e in spans.get(w, [(None, None)]))

    # (ts, change in votes from then on): joins, leaves, and voters' balance moves while voting
    events, changes = [], []
    for w in mv:
        for s_, e in spans.get(w, [(None, None)]):
            if s_ is not None:
                events.append((s_, bal_at(w, s_)))
                if s_ > t0:
                    changes.append({"voter": w, "joined": s_, "ark": bal_at(w, s_) / SATOSHI})
            if e is not None:
                events.append((e, -bal_at(w, e)))
                if e > t0:
                    changes.append({"voter": w, "left": e, "ark": bal_at(w, e) / SATOSHI})
        events += [(ts, d) for ts, d in mv[w] if voting(w, ts)]
    events.sort()

    def votes_at(t):
        return int(delegate["votes"]) - sum(d for ts, d in events if ts > t)

    v_win = window_votes(votes_at, events, t0, t1)
    # votes while each interval was forged (shifted by the payout delay). Pools pay by true block
    # weight: each block pays b / (votes at that block), so an interval in which the votes changed
    # is owed on the block-weighted average of 1 / votes, not 1 / the average of votes (cams: a 411k
    # joiner a third into a day read that day at 100.9% instead of 98.5%). v_runs[j + 1] is owed
    # for interval j.
    run_ts = [brun["ts"]] + [r["ts"] for r in win]
    v_runs = [int(delegate["votes"])]
    for a, b in zip(run_ts, run_ts[1:]):
        a, b = a - shift, b - shift
        cuts = [a] + [ts for ts, _ in events if a < ts < b] + [b]
        inv = sum((y - x) / max(votes_at(x), 1) for x, y in zip(cuts, cuts[1:])) / max(1, b - a)
        v_runs.append(max(int(1 / inv), 1) if inv > 0 else int(delegate["votes"]))
    # voters whose balance moved, and former voters paid in the window: their weight in each
    # interval (0 while not voting), and over the window (time-weighted)
    paid_in_win = {x for r in win for x in r["pays"]}
    start = brun["ts"] - shift
    moved = {w: [(ts, d) for ts, d in mv[w] if ts > start and voting(w, ts)] for w in voters}
    moved = {w: ms for w, ms in moved.items() if ms}
    w_runs, o_runs, w_voters = {}, {}, dict(voters)
    ev_ts = sorted({ts for ts, _ in events})
    for w in list(moved) + [w for w in former if w in paid_in_win]:
        is_former = w not in voters
        pts = sorted({ts for ts, _ in mv[w]} | {x for sp in spans.get(w, []) for x in sp if x} | set(ev_ts))
        ws, os_ = [], []
        for a, b in zip(run_ts, run_ts[1:]):
            a, b = a - shift, b - shift
            cuts = [a] + [t for t in pts if a < t < b] + [b]
            # the balance and the votes through (x, y] are the ones after x; voting is the same all
            # through it. o: its part of each block, b / votes at that block (true block weight)
            bal = [(bal_at(w, x) if not is_former or voting(w, y) else 0, x, y) for x, y in zip(cuts, cuts[1:])]
            ws.append(sum(v * (y - x) for v, x, y in bal) / max(1, b - a))
            os_.append(sum(v / max(votes_at(x), 1) * (y - x) for v, x, y in bal) / max(1, b - a))
        w_runs[w] = ws
        o_runs[w] = os_
        w_voters[w] = max(0, int(sum(ws) / len(ws))) if ws else base[w]
    # current voters who (re)joined during or after the window are not owed for all of it; former
    # voters are left out of redirect matching the same way
    joined = {w for w in voters if (latest_join(votes.get(w, []), pk) or 0) > t0} | set(former)
    # what those joiners were owed, from when they joined (hash: the wallet collecting the operator's
    # 25% started voting a day before the window's end and was credited for all of it: 79% to voters)
    j_runs = {}
    for w in joined & set(voters):
        ws = []
        for a, b in zip(run_ts, run_ts[1:]):
            a, b = a - shift, b - shift
            cuts = [a] + sorted({t for t in ev_ts + [ts for ts, _ in mv.get(w, ())] if a < t < b}) + [b]
            ws.append(sum((bal_at(w, x) if voting(w, y) else 0) / max(votes_at(x), 1) * (y - x)
                          for x, y in zip(cuts, cuts[1:])) / max(1, b - a))
        j_runs[w] = ws
    res = analyze(delegate, w_voters, win, brun, forged, now, payer=payer, side=dict(side),
                  transfers_only=transfers_only, v_window=v_win,
                  joined=joined, v_runs=v_runs, w_runs=w_runs, o_runs=o_runs, j_runs=j_runs)
    # former voters the last payout left out: the pool pays only wallets still voting at payout
    # time, so the time since their last payout is kept (itsanametoo: a 432k voter that left 7 h
    # before the daily payout got nothing for its last 17 h)
    for w in [w for w in w_runs if w not in voters]:
        ends = [e for _, e in spans.get(w, []) if e and t0 < e <= t1]
        if not ends:
            continue
        e = max(ends)
        j = next((j for j in range(len(win)) if run_ts[j] - shift < e <= run_ts[j + 1] - shift), None)
        if j is not None and w_runs[w][j] > 0 and not win[j]["pays"].get(w):
            h = (e - (run_ts[j] - shift)) / 3600
            res["flags"].append(f"pays only current voters: {w} ({base[w] / SATOSHI:,.0f} TARK) left "
                                f"and got nothing for its last {h:.0f} h of voting")
    for w, ms in moved.items():
        net = sum(d for _, d in ms) / SATOSHI
        changes.append({"voter": w, "moved": round(net, 2), "ark": voters[w] / SATOSHI})
    # paid out more than forged: income from elsewhere that the operator took out along with its own
    # part (geop5 votes for goose and goose's payouts read as a 55% operator cut) is not from this pool
    income = sum(d for ts, d in balance_moves(c, now).get(payer, ()) if d > 0 and brun["ts"] < ts <= win[-1]["last"])
    extra = round(min(-(res.get("kept_pct") or 0), 100 * income / forged["forged"], res.get("operator_pct") or 0), 1) if forged["forged"] else 0
    if extra > 0:
        res["operator_pct"] = round(res["operator_pct"] - extra, 1)
        res["kept_pct"] = round(res["kept_pct"] + extra, 1)
        if res.get("operators"):
            top = max(res["operators"], key=lambda o: o["pct"])
            top["pct"] = round(max(0, top["pct"] - extra), 2)
        res["flags"].append(f"the operator also withdrew income from other wallets (~{extra:g}% of forged, not counted)")
    res["vote_changes"] = changes
    res["votes_window"] = v_win / SATOSHI
    return res


def payout_wallet_candidates(c, delegate, voters, own_txs, now):
    addr = delegate["address"]
    cands = []
    totals = defaultdict(int)
    for t in own_txs:
        for a, amt in t["payments"]:
            if a != addr:
                totals[a] += amt
    if totals:
        a, amt = max(totals.items(), key=lambda kv: kv[1])
        if amt >= 0.5 * sum(totals.values()):
            cands.append(("forwarded", a))
    senders = defaultdict(set)
    for v in [a for a in sorted(voters, key=lambda a: -voters[a]) if a != addr][:3]:
        try:
            d = c.get(f"/wallets/{v}/transactions/received?orderBy=timestamp:desc&limit=50")
        except ApiError:
            continue
        for t in d["data"]:
            n_ = norm_tx(t)
            if n_ and n_["ts"] >= now - 7 * 86400 and n_["sender"] not in (addr, v):
                senders[n_["sender"]].add(v)
    for s, vs in sorted(senders.items(), key=lambda kv: -len(kv[1])):
        if len(vs) >= 2 and s not in [x for _, x in cands]:
            cands.append(("pays voters", s))
    return cands[:2]


def was_paying(run_ts, t_vote, t_paid, now):
    """Whether the pool was already paying regularly when the voter joined (method 10). A voter that
    joined before the pool started, or during a break, waited for the pool, not for its delay."""
    if t_vote < now - LOOKBACK_DAYS * 86400:     # payouts that old were not read
        return True
    ts = sorted(run_ts)
    if len(ts) < 3 or t_vote < ts[0]:
        return False
    longest = 2 * statistics.median(b - a for a, b in zip(ts, ts[1:]))
    return all(b - a <= longest for a, b in zip(ts, ts[1:]) if b > t_vote and a < t_paid)


def delay_from_weights(c, delegate, voters, txs, now, votes):
    """The payout delay without any new voter (method 10): votes change all the time, so each voter's
    part of a payout shows which period's votes it was paid on. Whole days are tried; None unless one
    fits clearly better than the others. No extra requests."""
    picked = pick_window(group_runs(split_payouts(txs, voters)[0]), now)
    if not picked or len(voters) < 2:
        return None
    pk = delegate["publicKey"]
    mv = {w: moves_of(c, w, now) for w in voters}
    spans = {w: vote_spans(votes[w], pk, True) if w in votes else [(None, None)] for w in voters}

    def weight(w, t):
        if not any((s is None or s < t) and (e is None or t <= e) for s, e in spans[w]):
            return 0
        return voters[w] - sum(d for ts, d in mv[w] if ts > t)

    runs = [picked[0]] + picked[1]
    errors = {}
    for days in range(DELAY_FIT_DAYS + 1):
        off = []
        for a, b in zip(runs, runs[1:]):
            got = {w: b["pays"].get(w, 0) for w in voters}
            total = sum(got.values())
            want, n = defaultdict(float), 24
            for i in range(n):
                t = a["ts"] + (b["ts"] - a["ts"]) * (i + 0.5) / n - days * 86400
                ws = {w: weight(w, t) for w in voters if got[w]}
                for w, x in ws.items():
                    want[w] += x / max(sum(ws.values()), 1) / n
            if total:
                off.append(sum(abs(got[w] / total - want[w]) for w in voters))
        errors[days] = statistics.mean(off) if off else 1.0
    best, second = sorted(errors, key=errors.get)[:2]
    if errors[best] <= 0.02 and errors[best] <= errors[second] / 2:
        return best * 24.0
    return None


def with_delay(c, delegate, voters, payer, txs, now, reward, res, votes):
    """Measure the payout delay from new voters; re-analyse with intervals shifted by it."""
    pk = "+" + delegate["publicKey"]
    ops = {o["address"] for o in res.get("operators", ())}
    joins = sorted(((latest_join(h, delegate["publicKey"]), v) for v, h in votes.items()
                    if v in voters and v != delegate["address"] and v not in ops), key=lambda x: -(x[0] or 0))
    # prefer voters big enough to clear a minimum
    lo = res["minimum"]["between_ark"][1] * SATOSHI if res.get("minimum") else 0
    joins = [(ts, v) for ts, v in joins if ts and voters[v] >= lo]
    old = [(ts, v) for ts, v in joins if now - ts >= DELAY_MIN_DAYS * 86400][:DELAY_SAMPLES]
    # joiners younger than that count too once paid (accrual from the share): a delay can drift,
    # and the newest voters show today's (mainnet hash: 32-36 h late in Oct 2026, 24 h in Dec)
    young = [(ts, v) for ts, v in joins if now - ts < DELAY_MIN_DAYS * 86400][:DELAY_SAMPLES - 1]
    samples = [(ts, v, fetch_first_payouts(c, v, payer, ts)) for ts, v in old + young]
    hours = res["window"]["hours"] or 1
    rate = res["forged"]["ark"] * SATOSHI / (hours * 3600)
    est = res["share_raw_pct"] / 100 if res.get("share_raw_pct") else None
    found = estimate_delay(samples, est, rate, int(delegate["votes"]), voters)
    found = [f for f in found if f["paid"] or now - f["voted"] >= DELAY_MIN_DAYS * 86400]
    run_ts = [r["ts"] for r in group_runs(split_payouts(txs, voters)[0])]
    # waiting for the pool to start only adds to the delay: a short one is right either way
    found = [f for f in found if not f["paid"] or f["delay_h"] < 12
             or was_paying(run_ts, f["voted"], f["voted"] + f["first_payout_h"] * 3600, now)]
    paid = [f for f in found if f["paid"]]
    use = [f for f in paid if now - f["voted"] <= WINDOW_DAYS * 86400] or paid
    delay = {"samples": found, "new_voters_checked": len(found),
             "delay_h": round(statistics.median(f["delay_h"] for f in use), 1) if use else None,
             "first_payout_h": round(statistics.median(f["first_payout_h"] for f in use), 1) if use else None}
    if delay["delay_h"] is None:
        delay["delay_h"] = delay_from_weights(c, delegate, voters, txs, now, votes)
    if delay["delay_h"] is not None and delay["delay_h"] < 0:     # paid before it could accrue: noise
        delay["delay_h"] = 0.0
    if delay["delay_h"] and delay["delay_h"] >= 1:
        again = evaluate_payer(c, delegate, voters, payer, txs, now, reward,
                               shift=int(delay["delay_h"] * 3600), votes=votes)
        # kept only if it fits the payouts at least as well: a delay of an hour or two measured
        # from new voters can be noise (cams: 1.2 h, but a voter that left was paid exactly up to
        # its leaving; shifted it read 95.9% instead of 98%)
        if again and again["status"] in SHARING and (again.get("confidence") or 0) >= (res.get("confidence") or 0):
            again["flags"] += [f for f in res["flags"] if f.startswith("pays from a separate wallet")]
            res = again
    res["delay"] = delay
    if delay["first_payout_h"] is not None:
        res["flags"].append(f"payout delay ~{delay['delay_h']:g} h; new voters' first payout after "
                            f"~{delay['first_payout_h']:g} h ({len(paid)} new voter(s))")
    elif found:
        res["flags"].append(f"{len(found)} new voter(s) since {DELAY_MIN_DAYS}+ days not paid yet")
    return res


def analyze_delegate(c, delegate, now, reward, votes=None):
    addr = delegate["address"]
    voters = fetch_voters(c, addr)
    txs, newest = fetch_sent(c, addr, now)
    votes = votes or {}
    res = evaluate_payer(c, delegate, voters, addr, txs, now, reward, votes=votes)
    if res and res["status"] in SHARING:
        return with_delay(c, delegate, voters, addr, txs, now, reward, res, votes or {})
    for how, cand in payout_wallet_candidates(c, delegate, voters, txs, now):
        ctxs, _ = fetch_sent(c, cand, now)
        alt = evaluate_payer(c, delegate, voters, cand, ctxs, now, reward, votes=votes)
        if alt and alt["status"] in SHARING:
            alt["flags"].append(f"pays from a separate wallet {cand} ({how})")
            return with_delay(c, delegate, voters, cand, ctxs, now, reward, alt, votes or {})
    if res:
        return res
    if newest is None:
        d = c.get(f"/wallets/{addr}/transactions/sent?orderBy=timestamp:desc&limit=100")
        for t in d["data"]:
            if norm_tx(t):
                newest = unix(t["timestamp"])
                break
    days = (now - newest) / 86400 if newest else None
    return {"username": delegate["username"], "address": addr, "rank": delegate["rank"],
            "votes": int(delegate["votes"]) / SATOSHI, "voters": len(voters),
            "status": "not sharing", "share_pct": None,
            "flags": [f"last payout {days:.0f} days ago" if days else "never paid out"]
            + ([f"fewer than {PRIVATE_MAX_VOTERS + 1} voters"] if 0 < PRIVATE_MAX_VOTERS >= len(voters) else []),
            "schedule": {"last_payout_h_ago": round(days * 24, 1) if days else None}}


def main():
    global ROUND
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--limit", type=int, help="how many active validators (by rank; default: a round)")
    ap.add_argument("--only", help="comma-separated usernames")
    ap.add_argument("--json", help="write full results here")
    ap.add_argument("--page", help="write the explorer page's compact JSON here")
    ap.add_argument("--min-sharing", type=int, default=1,
                    help="exit 2 without writing --page if validators failed and fewer "
                         "sharing ones are found (an API outage must not replace good data with an empty list)")
    args = ap.parse_args()

    c = Client(verbose=True)
    now = int(time.time())
    constants = c.get("/node/configuration")["data"]["constants"]
    reward = int(constants["reward"])
    ROUND = int(constants.get("roundValidators") or ROUND)
    if not args.limit:
        args.limit = ROUND
    if reward == 0:
        # no block rewards yet (the rc.10 testnet pays none until 25,855,083): nothing to share, and
        # an empty page replaces data left from an older chain
        print("block reward is 0: writing an empty share list", file=sys.stderr)
        if args.page:
            with open(args.page, "w") as f:
                json.dump({"generated": now, "rewardPerBlock": 0, "delegates": []}, f)
        return 0
    delegates = []
    for v in c.pages("/validators", max_pages=5):
        a = v.get("attributes") or {}
        VALIDATORS.add(lc(v["address"]))
        if a.get("validatorResigned") or not a.get("validatorRank") or a["validatorRank"] > args.limit:
            continue
        addr = lc(v["address"])
        delegates.append({"username": a.get("username") or v["address"], "address": addr, "publicKey": addr,
                          "rank": a["validatorRank"], "votes": a.get("validatorVoteBalance", "0")})
    delegates.sort(key=lambda d: d["rank"])
    if args.only:
        names = set(args.only.split(","))
        delegates = [d for d in delegates if d["username"] in names]

    votes = fetch_recent_votes(c, now)
    def measure(d):
        t0 = time.time()
        try:
            r = analyze_delegate(c, d, now, reward, votes)
        except ApiError as e:
            r = {"username": d["username"], "rank": d["rank"], "status": "error", "flags": [str(e)]}
        print(fmt(r), f"({time.time() - t0:.1f}s)", flush=True)
        return r

    results = [measure(d) for d in delegates]
    # a validator with an API error would drop off the page until the next crawl: try it once more
    results = [measure(d) if r["status"] == "error" else r for d, r in zip(delegates, results)]
    errors = [r for r in results if r["status"] == "error"]
    for r in errors:      # GitHub shows this on the run
        print(f"::warning::{r['username']} could not be measured: {r['flags'][0]}", file=sys.stderr)
    print(f"\n{c.requests} requests", file=sys.stderr)
    if args.json:
        with open(args.json, "w") as f:
            json.dump({"generated": now, "results": results}, f, indent=1)
    if args.page:
        page = page_json(results, now, reward)
        n = sum(1 for d in page["delegates"] if d["status"] == "sharing")
        # without errors an empty list is the truth (rewards just started, nobody shares yet)
        if n < args.min_sharing and errors:
            print(f"only {n} sharing delegates found; not writing {args.page}", file=sys.stderr)
            sys.exit(2)
        with open(args.page, "w") as f:
            json.dump(page, f, separators=(",", ":"))
        print(f"wrote {args.page}: {len(page['delegates'])} delegates", file=sys.stderr)


PAGE_STATUSES = ("sharing", "irregular", "stopped")
PAGE_MIN_SHARE = 50         # the page lists public pools that share at least this much (rounded share)
PAGE_MAX_INTERVAL_H = 26    # ...and pay at least daily (24 h plus some slack for timing drift)


def page_json(results, now, reward):
    """What the explorer's shares page needs: public sharing delegates that share at least
    PAGE_MIN_SHARE and pay at least daily, plus such delegates that stopped paying within the
    lookback (gone dark).
    Private, low-share and never-sharing delegates are left out."""
    out = []
    for r in results:
        if r.get("status") not in PAGE_STATUSES or (r.get("share_pct") or 0) < PAGE_MIN_SHARE:
            continue
        if r["schedule"]["median_interval_h"] > PAGE_MAX_INTERVAL_H:
            continue
        s, w = r["schedule"], r["window"]
        hours = w["hours"] or 1
        delay = r.get("delay") or {}
        out.append({
            "rank": r["rank"], "username": r["username"], "address": r["address"],
            "payer": r["payer"] if r["payer"] != r["address"] else None,
            "status": r["status"],
            "share": r["share_pct"], "shareRaw": r["share_raw_pct"], "confidence": r["confidence"],
            "effective": r["effective_pct"], "operator": r["operator_pct"], "kept": r["kept_pct"],
            "votes": r["votes"], "votesWindow": r.get("votes_window"), "voters": r["voters"], "votersPaid": r["voters_paid"],
            "forgedPerDay": round(r["forged"]["ark"] / hours * 24, 2),
            "intervalH": s["median_interval_h"], "payoutsPerDay": s["payouts_per_day"],
            "lastPayout": now - int(s["last_payout_h_ago"] * 3600),
            "delayH": delay.get("delay_h"), "firstPayoutH": delay.get("first_payout_h"),
            "capArk": r["cap"]["votes_ark"] if r.get("cap") else None,
            "minArk": (r["minimum"].get("ark") or r["minimum"]["between_ark"][1]) if r.get("minimum") else None,
            "perRun": r.get("per_run_effective_pct", []),
            "window": {"from": w["from"], "to": w["to"], "runs": w["runs"]},
            "operators": r.get("operators", [])[:3],
            "flags": r.get("flags", []),
            "vendor": r.get("vendor", ""),
        })
    for d in out:     # the API's EIP-55 spelling of every address on the page
        d["address"] = CASE.get(d["address"], d["address"])
        if d["payer"]:
            d["payer"] = CASE.get(d["payer"], d["payer"])
        for o in d["operators"]:
            o["address"] = CASE.get(o["address"], o["address"])
    return {"generated": now, "rewardPerBlock": reward / SATOSHI, "delegates": out}


def fmt(r):
    s = r.get("schedule", {})
    share = f"{r['share_pct']:3d}% ({r['share_raw_pct']:5.2f})" if r.get("share_pct") is not None else "  -          "
    return (f"{r['rank']:>2} {r['username'][:16]:16} {r['status']:11} share={share} "
            f"conf={r.get('confidence', '-')!s:4} eff={r.get('effective_pct', '-')!s:5} "
            f"op={r.get('operator_pct', '-')!s:5} oth={r.get('other_pct', '-')!s:4} "
            f"kept={r.get('kept_pct', '-')!s:5} voters={r.get('voters_paid', '-')}/{r.get('voters', '-')} "
            f"every={s.get('median_interval_h', '-')}h last={s.get('last_payout_h_ago', '-')}h | "
            f"{'; '.join(r.get('flags', []))}")


if __name__ == "__main__":
    main()

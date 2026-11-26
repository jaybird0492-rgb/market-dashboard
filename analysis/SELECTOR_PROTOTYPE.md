# Strategy-selector prototype — local, paper-only

Status: **local prototype, not approved, not wired into any bot**. Branch
`strategy-selector-prototype`. No push, merge, deploy, workflow trigger, or
change to live/paper state or the website.

This note answers one question: on the same BTC/ETH 4H history and the same
risk/cost model as the deployed 4H layer, does a selector that chooses between
the current Donchian layer and a failed-breakout reversal add value?

## 1. Frozen rules

### Baseline A — current 4H Donchian layer
- Donchian 20-bar entry / 10-bar exit on closed 4H bars.
- Dual daily gate (G5, `dailyGateFactory`): long allowed when the last
  completed daily close is above daily SMA50; short allowed when it is below
  daily SMA200; between the two averages both sides are open.
- Native 4H SMA200 filter: longs only above it, shorts only below it.
- Disaster stop 2.5×ATR(14), signal at bar close, fill at next bar open.
- Portfolio: shared $10k, 0.75% risk/trade, max 2 open positions, 1.5% total
  risk cap, 60% notional cap, max hold 360 4H bars.
- Futures costs: fee 0.05%/side, slippage 0.02%/side, funding 0.03%/day.

### B — failed-breakout reversal (research candidate)
- A completed 4H bar closes outside the prior 20-bar Donchian range (breakout).
- One of the next **three** completed 4H bars closes back inside that
  **frozen original** range (never recalculated after the breakout).
- The reversal signal is the opposite direction, fired at the resolution close,
  filled at the next bar open.
- Exit when a close crosses back beyond the frozen failed-breakout level in the
  reversal direction. Engine stop 2.5×ATR and max hold 360 still apply.
- A breakout already acted on cannot re-fire (`fired` set), even after a stop.
- Same daily gate and native 4H SMA200 filter, same costs and sizing as A.

### C — selector
The selector runs **before** signal generation on each closed 4H bar and picks
exactly one strategy:

1. fresh 4H Donchian breakout → `DONCHIAN_4H`;
2. otherwise a failed breakout resolved within the last 3 completed bars →
   `FAILED_BREAKOUT_REVERSAL`;
3. otherwise `NO_TRADE`.

`NO_SIGNAL` (blocked breakout / blocked reversal / no setup) **does not fall
back** to the other strategy on that bar. If a position is open, it keeps the
exit rules of the strategy that opened it. The selector is a deterministic pure
function of the snapshot (`selectStrategy(snapshot)`); a future AI version must
implement the same snapshot → decision interface, not a new one.

### Snapshot
`buildSnapshot` only uses bars whose close time is at or before the evaluation
time (close time = open time + interval). It exposes UTC day/hour, closed-bar
counts, staleness flags, the last closed 4H bar, the daily regime, the gate, and
the fresh/failed breakout facts. No future bar, no forward-filled substitute.
If closed 4H or daily data is missing or stale, the decision is `NO_TRADE`
with `INSUFFICIENT_CLOSED_DATA`.

## 2. Frozen split

`analysis/V2_VALIDATION.md` documents the split: **in-sample ≤ 2022 vs
out-of-sample 2023+ by ENTRY date**. That split was chosen on 2026-10-29, before
this selector prototype existed. It is used here unchanged; nothing was retuned
on the holdout.

Trade metrics below use ENTRY date. Period net return and max drawdown use the
shared-account equity curve over the period's calendar window, so a trade
entered in the development period and exited in the holdout still contributes
its realised P&L to the holdout curve. Per-coin return is an **attributed
contribution** (that coin's trade P&L ÷ the period-start shared equity), not a
standalone account.

## 3. Results

Split used: **development = entries before 2023-01-01; holdout = entries from
2023-01-01**. This is the split documented in `analysis/V2_VALIDATION.md`
(in-sample ≤ 2022 vs out-of-sample 2023+ by entry date), chosen 2026-10-29 and
not changed or retuned here.

### Pooled (shared $10k account)

| Variant | Period | Trades | Win | Avg R | Avg R ex-top-3 | PF | Net return | Max DD |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| A Donchian | Dev | 330 | 37.0% | 0.49 | 0.32 | 1.73 | +204.5% | −15.0% |
| A Donchian | Holdout | 276 | 31.5% | 0.39 | 0.19 | 1.58 | +100.8% | −13.1% |
| B Reversal | Dev | 109 | 7.3% | 0.30 | −0.30 | 1.52 | +19.0% | −15.2% |
| B Reversal | Holdout | 110 | 10.0% | 0.18 | −0.10 | 1.44 | +15.6% | −19.8% |
| C Selector | Dev | 340 | 29.4% | 0.48 | 0.25 | 1.74 | +189.8% | −20.0% |
| C Selector | Holdout | 296 | 24.0% | 0.36 | 0.18 | 1.62 | +103.1% | −21.7% |

### Per coin

| Variant | Period | Coin | Trades | Win | Avg R | Avg R ex-top-3 | Attributed return | Attributed DD |
|---|---|---|---:|---:|---:|---:|---:|---:|
| A | Dev | BTC | 159 | 35.8% | 0.51 | 0.24 | +105.1% | −10.5% |
| A | Dev | ETH | 171 | 38.0% | 0.48 | 0.21 | +97.8% | −11.6% |
| A | Holdout | BTC | 136 | 31.6% | 0.43 | 0.06 | +50.8% | −7.1% |
| A | Holdout | ETH | 140 | 31.4% | 0.35 | 0.05 | +51.0% | −7.3% |
| B | Dev | BTC | 48 | 6.3% | 0.48 | −0.50 | +15.3% | −10.7% |
| B | Dev | ETH | 61 | 8.2% | 0.15 | −0.35 | +3.7% | −7.4% |
| B | Holdout | BTC | 65 | 6.2% | −0.14 | −0.41 | −6.8% | −11.7% |
| B | Holdout | ETH | 45 | 15.6% | 0.64 | −0.02 | +21.1% | −7.9% |
| C | Dev | BTC | 165 | 27.9% | 0.48 | 0.09 | +100.3% | −11.4% |
| C | Dev | ETH | 175 | 30.9% | 0.48 | 0.16 | +88.0% | −14.0% |
| C | Holdout | BTC | 164 | 23.8% | 0.31 | 0.01 | +43.0% | −9.4% |
| C | Holdout | ETH | 132 | 24.2% | 0.41 | 0.13 | +58.2% | −12.6% |

Per-coin return is that coin's trade P&L divided by the period-start shared
equity (an attributed contribution, not a standalone account). Per-coin DD is
the drawdown of that additive P&L contribution.

### C trades by opening strategy

| Period | Opener | Trades | Win | Avg R | Avg R ex-top-3 | Attributed return |
|---|---|---:|---:|---:|---:|---:|
| Dev | DONCHIAN_4H | 234 | 39.3% | 0.54 | 0.30 | +127.4% |
| Dev | FAILED_BREAKOUT_REVERSAL | 106 | 7.5% | 0.34 | −0.28 | +60.9% |
| Holdout | DONCHIAN_4H | 186 | 32.3% | 0.48 | 0.20 | +81.8% |
| Holdout | FAILED_BREAKOUT_REVERSAL | 110 | 10.0% | 0.14 | −0.14 | +19.4% |

### C selector tally

| Period | DONCHIAN_4H | FAILED_BREAKOUT_REVERSAL | NO_TRADE | Bars evaluated |
|---|---:|---:|---:|---:|
| Dev | 2,178 | 1,099 | 19,843 | 23,120 |
| Holdout | 1,449 | 779 | 14,546 | 16,774 |

Reason codes (SIGNAL vs blocked):

| Period | DONCHIAN_BREAKOUT | BREAKOUT_BLOCKED | FAILED_BREAKOUT | FAILED_BREAKOUT_BLOCKED | NO_BREAKOUT | INSUFFICIENT |
|---|---:|---:|---:|---:|---:|---:|
| Dev | 1,279 | 899 | 244 | 855 | 19,843 | 0 |
| Holdout | 921 | 528 | 219 | 560 | 14,546 | 0 |

These are selector decisions on every evaluated closed bar (warmup included
from bar 200), not trade counts. A `SIGNAL` decision can still produce no trade
when the selected strategy is already in a position, the portfolio caps bind, or
the same failed breakout has already fired once.



## 4. Plain answers

**Did C beat A in the holdout on both return and drawdown?**
No. In the holdout, C returned +103.1% versus A's +100.8% (a +2.3 pp
difference, effectively a tie), but C's max drawdown was −21.7% versus A's
−13.1% — 8.6 pp worse. C therefore failed the drawdown half of the test. The
percentage comparison also flatters C: after a weaker development period it
entered the holdout with $28,978 versus A's $30,450, so its absolute holdout
gain was $29,867 versus A's $30,704 — lower in dollars. On the development
period C lost on both: +189.8% vs +204.5% return and −20.0% vs −15.0%
drawdown.

**Did reversal trades in C add value or dilute it?**
They diluted risk-adjusted value. In the holdout the reversal sleeve produced
+19.4% attributed return with average R 0.14 and ex-top-3 −0.14, while
Donchian-opened trades in C produced +81.8% with average R 0.48 and ex-top-3
0.20. A alone produced +100.8% from 276 trades. The reversal sleeve's occupancy
and the shared portfolio caps cut the Donchian sleeve from A's 276 trades to
186 and from +100.8% to +81.8%; the reversal sleeve added +19.4% back, so the
net return barely changed while drawdown rose sharply. In development the
reversal sleeve was also weaker (avg R 0.34 vs 0.54, ex-top-3 −0.28) and C lost
on both return and drawdown. The reversal sleeve is tail-dependent (negative
after removing its 3 best trades in both periods) and does not add value here.

**Conclusion: the selector does not yet justify replacing Donchian.** Keep A
(the current 4H layer) as the deployed strategy. Treat C as a rejected
prototype unless a future selector is materially different (for example,
conditioning the reversal on a specific regime) and passes a genuine forward
test. Nothing here is evidence for live trading.


## 5. Limitations

- The holdout is a single 2023+ window on one asset pair, not a live
  out-of-sample test. G5 itself was chosen with hindsight on 2026-11-04
  (`analysis/V2_VALIDATION.md`); the paper period is its real forward check.
- Trade counts are small relative to the number of possible setups, so
  expectancy remains tail-sensitive. Average R after removing the 3 largest
  wins is reported for that reason.
- The reversal sleeve has a low win rate by construction; a small number of
  large winners can dominate its expectancy.
- Costs are modelled (fee/slippage/funding), not measured fills. Funding is an
  average, not the realised funding path.
- The selector is deterministic and rule-based. It is replaceable by an AI
  implementation only through the same snapshot/decision interface; no model
  API is used here.
- No live/paper bot, state file, website, or workflow was changed.

## 6. Decision-log examples

Full local log: `analysis/selector_decision_log.jsonl` (regenerated by the
command below; not committed because it is large). A representative sample is
committed as `analysis/selector_decision_log.sample.jsonl`.

Real rows (fields abbreviated; the committed sample has the full JSON):

| at (UTC, eval close) | sym | close | reason_code | strategy | outcome |
|---|---|---:|---|---|---|
| 2017-09-19T16:00:00Z | BTC | 3965.01 | NO_BREAKOUT | NO_TRADE | NO_SIGNAL |
| 2018-03-05T04:00:00Z | BTC | 11568.03 | DONCHIAN_BREAKOUT | DONCHIAN_4H | SIGNAL |
| 2017-09-21T16:00:00Z | BTC | 3727.44 | BREAKOUT_BLOCKED | DONCHIAN_4H | NO_SIGNAL |
| 2018-03-07T12:00:00Z | BTC | 10635.03 | FAILED_BREAKOUT | FAILED_BREAKOUT_REVERSAL | SIGNAL |
| 2017-09-22T04:00:00Z | BTC | 3697.51 | FAILED_BREAKOUT_BLOCKED | FAILED_BREAKOUT_REVERSAL | NO_SIGNAL |

Each row also carries `utcDay`, `utcHour`, `regime`, `priorHigh`, `priorLow`,
`sma200_4h`, the daily gate (`long`/`short`/`at`), and a human-readable reason.


## 7. Reproduce

```bash
# Baseline A (documented reproduction)
node scripts/v2_portfolio4h.js

# A/B/C replay, period tables, decision log, compact JSON
node scripts/v2_selector_replay.js --log --json analysis/selector_periods.json

# Tests
node test/v2_selector.test.mjs
```

Files:
- `scripts/v2_selector.js` — snapshot, selector, selected-strategy wrapper
- `scripts/v2_failedbreakout.js` — failed-breakout rules and strategy
- `scripts/v2_selector_replay.js` — A/B/C replay, period tables, decision log
- `test/v2_selector.test.mjs` — 9 tests (no lookahead, stale data, valid /
  failed breakout, no fallback, duplicate guard, selected-only entries,
  opener-preserved exits)
- `analysis/selector_periods.json` — compact period summary
- `analysis/selector_decision_log.sample.jsonl` — representative real rows

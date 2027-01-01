# v4-runner-up forward paper comparison — live status

Status: **OK**
Label: PROSPECTIVE FORWARD PAPER COMPARISON - v3 frozen vs v4-runner-up experiment - NOT LIVE TRADING
Generated: 2027-01-01T17:00:59.776Z
Pre-registration: `analysis/STRATEGY_CHOOSER_V4_RUNNER_UP.md`
First eligible prospective decision close: **2026-12-21T00:00:00.000Z** (bar open 2026-12-20T20:00:00.000Z)
Matched accounts: frozen v3 shadow comparison (not production) vs v4 runner-up experimental paper; both flat $10000.
Review checkpoints: 6 months **2027-06-21T00:00:00.000Z**; final 12 months **2027-12-21T00:00:00.000Z**.

> Paper only. Historical warmup bars only initialize indicators; historical trades are not forward results. Do not judge from the first extra signal or first few trades.

## Side-by-side

| Metric | Frozen v3 shadow | v4-runner-up paper |
|---|---:|---:|
| Account status | OK | OK |
| First eligible decision close | 2026-12-21T00:00:00.000Z | 2026-12-21T00:00:00.000Z |
| Start equity | $10000 | $10000 |
| Full UTC days analysed | 11 | 11 |
| Days with ≥1 signal (BTC/ETH) | 2 (18.18%) | 2 (18.18%) |
| BTC signal days | 1 (9.09%) | 1 (9.09%) |
| ETH signal days | 2 (18.18%) | 2 (18.18%) |
| Both symbols same day | 1 (9.09%) | 1 (9.09%) |
| Signals total (first-choice / runner-up) | 3 (3 / 0) | 3 (3 / 0) |
| Fills total (first-choice / runner-up) | 3 (3 / 0) | 3 (3 / 0) |
| Closed trades / open / pending | 3 / 0 / 0 | 3 / 0 / 0 |
| Longest dry spell (full days) | 5 days | 5 days |
| 5-day dry windows | 1/7 (14.29%) | 1/7 (14.29%) |
| 10-day dry windows | 0/2 (0%) | 0/2 (0%) |
| Net realized P&L after costs | -$231.98 (-2.32%) | -$231.98 (-2.32%) |
| Net MTM P&L after costs | -$231.98 (-2.32%) | -$231.98 (-2.32%) |
| Max drawdown | -2.32% | -2.32% |
| Observed: signals / evaluated NO_SIGNAL / NO_TRADE / held / NO_DATA | 3 / 105 / 0 / 34 / 0 | 3 / 105 / 0 / 34 / 0 |
| Stale/missed-data run events | 0 | 0 |
| Failed run events | 0 | 0 |
| Incomplete expected UTC days | 0 | 0 |

## Paired full-day comparison

- Common full UTC days: **11** (v3 full 11, v4 full 11).
- Signal in both: **2**; v3-only: **0**; v4-only: **0**; neither: **9**.
- Paired full UTC days where both accounts have all six OK 4H closes for BTC and ETH. Days and windows overlap and are dependent; descriptive only, not an independent-sample test.

## Data quality / missed data vs genuine no-signal

- Run status counts: `{"OK":1070}`
- Stale/missed-data run events: **0**; failed runs: **0**; combined non-market runs: **0**.
- Last stale/missed-data run: none; last failed run: none.
- v3 incomplete expected full UTC days: none
- v4 incomplete expected full UTC days: none
- Stale/missed-data runs and failed runs are tracked separately from genuine NO_SIGNAL / NO_TRADE observations and are not counted as signal days. Day-rate, paired-day and dry-spell metrics use only common full UTC days with OK data for both symbols and both versions.

## v4 strategy breakdown (closed trades)

| Strategy | Closed | W/L | Win % | Total R | Exp. R | Net P&L $ | First-choice / runner-up closed |
|---|---:|---:|---:|---:|---:|---:|---:|
| DONCHIAN_4H | 2 | 0/2 | 0% | -2.07 | -1.03 | -$154.39 | 2 / 0 |
| PULLBACK_TREND | 0 | 0/0 | — | 0 | — | +$0.00 | 0 / 0 |
| FAILED_BREAKOUT_REVERSAL | 0 | 0/0 | — | 0 | — | +$0.00 | 0 / 0 |
| SQUEEZE_BREAKOUT | 1 | 0/1 | 0% | -1.04 | -1.04 | -$77.59 | 1 / 0 |
| RANGE_FADE | 0 | 0/0 | — | 0 | — | +$0.00 | 0 / 0 |

## v3 shadow strategy breakdown (closed trades)

| Strategy | Closed | W/L | Win % | Total R | Exp. R | Net P&L $ |
|---|---:|---:|---:|---:|---:|---:|
| DONCHIAN_4H | 2 | 0/2 | 0% | -2.07 | -1.03 | -$154.39 |
| PULLBACK_TREND | 0 | 0/0 | — | 0 | — | +$0.00 |
| FAILED_BREAKOUT_REVERSAL | 0 | 0/0 | — | 0 | — | +$0.00 |
| SQUEEZE_BREAKOUT | 1 | 0/1 | 0% | -1.04 | -1.04 | -$77.59 |
| RANGE_FADE | 0 | 0/0 | — | 0 | — | +$0.00 |

## Forward fallback entries and displacement

- v4 runner-up signals: **0**; runner-up fills: **0**; first-choice signals: **3**.
- Fallback trades that displaced later v3 entries inside their holding windows: **0**; displaced v3 entries: **0** (v3 R 0, $0).

## Files

- Comparison JSON: `data/v4/forward/comparison.json`
- v3 shadow state / trade log / run log: `data/v4/forward/accounts/v3/state.json`, `data/v4/forward/accounts/v3/trades.jsonl`, `data/v4/forward/accounts/v3/runs.jsonl`
- v4 paper state / trade log / run log: `data/v4/forward/accounts/v4/state.json`, `data/v4/forward/accounts/v4/trades.jsonl`, `data/v4/forward/accounts/v4/runs.jsonl`
- Start registration: `data/v4/forward/start.json`
- View/advance: `node scripts/v4_forward_compare.js --summary` or `node scripts/v4_forward_compare.js`.

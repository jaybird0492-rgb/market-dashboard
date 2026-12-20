# v4-runner-up forward paper comparison — live status

Status: **WAITING_FOR_START**
Label: PROSPECTIVE FORWARD PAPER COMPARISON - v3 frozen vs v4-runner-up experiment - NOT LIVE TRADING
Generated: 2026-12-20T15:43:27.672Z
Pre-registration: `analysis/STRATEGY_CHOOSER_V4_RUNNER_UP.md`
First eligible prospective decision close: **2026-12-21T00:00:00.000Z** (bar open 2026-12-20T20:00:00.000Z)
Matched accounts: frozen v3 shadow comparison (not production) vs v4 runner-up experimental paper; both flat $10000.
Review checkpoints: 6 months **2027-06-21T00:00:00.000Z**; final 12 months **2027-12-21T00:00:00.000Z**.

> Paper only. Historical warmup bars only initialize indicators; historical trades are not forward results. Do not judge from the first extra signal or first few trades.

## Side-by-side

| Metric | Frozen v3 shadow | v4-runner-up paper |
|---|---:|---:|
| Account status | WAITING_FOR_START | WAITING_FOR_START |
| First eligible decision close | 2026-12-21T00:00:00.000Z | 2026-12-21T00:00:00.000Z |
| Start equity | $10000 | $10000 |
| Full UTC days analysed | 0 | 0 |
| Days with ≥1 signal (BTC/ETH) | 0 (—) | 0 (—) |
| BTC signal days | 0 (—) | 0 (—) |
| ETH signal days | 0 (—) | 0 (—) |
| Both symbols same day | 0 (—) | 0 (—) |
| Signals total (first-choice / runner-up) | 0 (0 / 0) | 0 (0 / 0) |
| Fills total (first-choice / runner-up) | 0 (0 / 0) | 0 (0 / 0) |
| Closed trades / open / pending | 0 / 0 / 0 | 0 / 0 / 0 |
| Longest dry spell (full days) | 0 days | 0 days |
| 5-day dry windows | 0/0 (—) | 0/0 (—) |
| 10-day dry windows | 0/0 (—) | 0/0 (—) |
| Net realized P&L after costs | +$0.00 (0%) | +$0.00 (0%) |
| Net MTM P&L after costs | +$0.00 (0%) | +$0.00 (0%) |
| Max drawdown | 0% | 0% |
| Observed: signals / evaluated NO_SIGNAL / NO_TRADE / held / NO_DATA | 0 / 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 / 0 |
| Stale/missed-data run events | 0 | 0 |
| Failed run events | 0 | 0 |
| Incomplete expected UTC days | 0 | 0 |

## Paired full-day comparison

- Common full UTC days: **0** (v3 full 0, v4 full 0).
- Signal in both: **0**; v3-only: **0**; v4-only: **0**; neither: **0**.
- Paired full UTC days where both accounts have all six OK 4H closes for BTC and ETH. Days and windows overlap and are dependent; descriptive only, not an independent-sample test.

## Data quality / missed data vs genuine no-signal

- Run status counts: `{}`
- Stale/missed-data run events: **0**; failed runs: **0**; combined non-market runs: **0**.
- Last stale/missed-data run: none; last failed run: none.
- v3 incomplete expected full UTC days: none
- v4 incomplete expected full UTC days: none
- Stale/missed-data runs and failed runs are tracked separately from genuine NO_SIGNAL / NO_TRADE observations and are not counted as signal days. Day-rate, paired-day and dry-spell metrics use only common full UTC days with OK data for both symbols and both versions.

## v4 strategy breakdown (closed trades)

| Strategy | Closed | W/L | Win % | Total R | Exp. R | Net P&L $ | First-choice / runner-up closed |
|---|---:|---:|---:|---:|---:|---:|---:|
| DONCHIAN_4H | 0 | 0/0 | — | 0 | — | +$0.00 | 0 / 0 |
| PULLBACK_TREND | 0 | 0/0 | — | 0 | — | +$0.00 | 0 / 0 |
| FAILED_BREAKOUT_REVERSAL | 0 | 0/0 | — | 0 | — | +$0.00 | 0 / 0 |
| SQUEEZE_BREAKOUT | 0 | 0/0 | — | 0 | — | +$0.00 | 0 / 0 |
| RANGE_FADE | 0 | 0/0 | — | 0 | — | +$0.00 | 0 / 0 |

## v3 shadow strategy breakdown (closed trades)

| Strategy | Closed | W/L | Win % | Total R | Exp. R | Net P&L $ |
|---|---:|---:|---:|---:|---:|---:|
| DONCHIAN_4H | 0 | 0/0 | — | 0 | — | +$0.00 |
| PULLBACK_TREND | 0 | 0/0 | — | 0 | — | +$0.00 |
| FAILED_BREAKOUT_REVERSAL | 0 | 0/0 | — | 0 | — | +$0.00 |
| SQUEEZE_BREAKOUT | 0 | 0/0 | — | 0 | — | +$0.00 |
| RANGE_FADE | 0 | 0/0 | — | 0 | — | +$0.00 |

## Forward fallback entries and displacement

- v4 runner-up signals: **0**; runner-up fills: **0**; first-choice signals: **0**.
- Fallback trades that displaced later v3 entries inside their holding windows: **0**; displaced v3 entries: **0** (v3 R 0, $0).

## Files

- Comparison JSON: `data/v4/forward/comparison.json`
- v3 shadow state / trade log / run log: `data/v4/forward/accounts/v3/state.json`, `data/v4/forward/accounts/v3/trades.jsonl`, `data/v4/forward/accounts/v3/runs.jsonl`
- v4 paper state / trade log / run log: `data/v4/forward/accounts/v4/state.json`, `data/v4/forward/accounts/v4/trades.jsonl`, `data/v4/forward/accounts/v4/runs.jsonl`
- Start registration: `data/v4/forward/start.json`
- View/advance: `node scripts/v4_forward_compare.js --summary` or `node scripts/v4_forward_compare.js`.

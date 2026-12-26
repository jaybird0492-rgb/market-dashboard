# Strategy Lab — five independent paper sleeve accounts (diagnostic only)

Status: **WAITING_FOR_START**
Label: STRATEGY LAB - FIVE INDEPENDENT PAPER SLEEVE ACCOUNTS - DIAGNOSTIC ONLY - NOT LIVE TRADING
Generated: 2026-12-26T09:46:08.665Z
Pre-registration: `analysis/STRATEGY_LAB.md`
First eligible prospective decision close: **2027-01-04T00:00:00.000Z** (bar open 2027-01-03T20:00:00.000Z)
Five separate accounts start flat at $10000.
Review checkpoints — observation: **2027-04-04T00:00:00.000Z**; primary: **2027-07-04T00:00:00.000Z**; final: **2028-01-04T00:00:00.000Z**.

> Paper only, diagnostic only, not live trading. The five accounts are separate; do not sum them as one portfolio and do not read simultaneous signals as an allocation recommendation. No automatic promotion or retuning.

## Per-sleeve accounts

| Sleeve | Status | Fired signals (exec/blocked) | Closed/Open/Pending | Win % | Exp. R | Net realized P&L | Max DD | Sample |
|---|---|---:|---:|---:|---:|---:|---:|---|
| DONCHIAN_4H | WAITING_FOR_START | 0 (0/0) | 0/0/0 | — | — | +$0.00 | 0% | insufficient |
| PULLBACK_TREND | WAITING_FOR_START | 0 (0/0) | 0/0/0 | — | — | +$0.00 | 0% | insufficient |
| FAILED_BREAKOUT_REVERSAL | WAITING_FOR_START | 0 (0/0) | 0/0/0 | — | — | +$0.00 | 0% | insufficient |
| SQUEEZE_BREAKOUT | WAITING_FOR_START | 0 (0/0) | 0/0/0 | — | — | +$0.00 | 0% | insufficient |
| RANGE_FADE | WAITING_FOR_START | 0 (0/0) | 0/0/0 | — | — | +$0.00 | 0% | insufficient |

## Blocked eligible setups — hypothetical outcomes only

| Sleeve | Blocked | Closed hyp. | Open/pending exit hyp. | Win % | Exp. R | Total R | P&L $ |
|---|---:|---:|---:|---:|---:|---:|---:|
| DONCHIAN_4H | 0 | 0 | 0 | — | — | 0 | +$0.00 |
| PULLBACK_TREND | 0 | 0 | 0 | — | — | 0 | +$0.00 |
| FAILED_BREAKOUT_REVERSAL | 0 | 0 | 0 | — | — | 0 | +$0.00 |
| SQUEEZE_BREAKOUT | 0 | 0 | 0 | — | — | 0 | +$0.00 |
| RANGE_FADE | 0 | 0 | 0 | — | — | 0 | +$0.00 |

Blocked outcomes use the same frozen entry/exit/cost rules from the next open but are never executed and are excluded from account fills, trades and P&L.

## Signal coverage (diagnostic)

- Common full UTC days: **0**; days with any fired signal: **0** (—); executable-only: **0** (—).
- Sleeves with any signal: none; with closed trades: none.
- Diagnostic union across independent sleeve accounts only; not a combined portfolio, allocation recommendation, or claim that all five sleeves should trade simultaneously.

## Per-sleeve day coverage and samples

| Sleeve | Full UTC days | Fired day rate | Executable day rate | Exec signals | Blocked signals | Closed trades | Exp. R | Total R |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| DONCHIAN_4H | 0 | — | — | 0 | 0 | 0 | — | 0 |
| PULLBACK_TREND | 0 | — | — | 0 | 0 | 0 | — | 0 |
| FAILED_BREAKOUT_REVERSAL | 0 | — | — | 0 | 0 | 0 | — | 0 |
| SQUEEZE_BREAKOUT | 0 | — | — | 0 | 0 | 0 | — | 0 |
| RANGE_FADE | 0 | — | — | 0 | 0 | 0 | — | 0 |

## Data quality

- Run status counts: `{}`
- Stale/missed-data run events: **0**; failed runs: **0**; combined non-market runs: **0**.
- Last stale/missed-data run: none; last failed run: none.
- Incomplete expected full UTC days are tracked per sleeve in `data/strategy_lab/lab.json`; missing/NO_DATA observations are never counted as market NO_SIGNAL.

## Files

- Global summary: `data/strategy_lab/lab.json`; start registration: `data/strategy_lab/start.json`; run log: `data/strategy_lab/runs.jsonl`.
- DONCHIAN_4H: `data/strategy_lab/accounts/donchian_4h/state.json`, `data/strategy_lab/accounts/donchian_4h/signals.jsonl`, `data/strategy_lab/accounts/donchian_4h/blocked_setups.jsonl`, `data/strategy_lab/accounts/donchian_4h/fills.jsonl`, `data/strategy_lab/accounts/donchian_4h/trades.jsonl`, `data/strategy_lab/accounts/donchian_4h/runs.jsonl`.
- PULLBACK_TREND: `data/strategy_lab/accounts/pullback_trend/state.json`, `data/strategy_lab/accounts/pullback_trend/signals.jsonl`, `data/strategy_lab/accounts/pullback_trend/blocked_setups.jsonl`, `data/strategy_lab/accounts/pullback_trend/fills.jsonl`, `data/strategy_lab/accounts/pullback_trend/trades.jsonl`, `data/strategy_lab/accounts/pullback_trend/runs.jsonl`.
- FAILED_BREAKOUT_REVERSAL: `data/strategy_lab/accounts/failed_breakout_reversal/state.json`, `data/strategy_lab/accounts/failed_breakout_reversal/signals.jsonl`, `data/strategy_lab/accounts/failed_breakout_reversal/blocked_setups.jsonl`, `data/strategy_lab/accounts/failed_breakout_reversal/fills.jsonl`, `data/strategy_lab/accounts/failed_breakout_reversal/trades.jsonl`, `data/strategy_lab/accounts/failed_breakout_reversal/runs.jsonl`.
- SQUEEZE_BREAKOUT: `data/strategy_lab/accounts/squeeze_breakout/state.json`, `data/strategy_lab/accounts/squeeze_breakout/signals.jsonl`, `data/strategy_lab/accounts/squeeze_breakout/blocked_setups.jsonl`, `data/strategy_lab/accounts/squeeze_breakout/fills.jsonl`, `data/strategy_lab/accounts/squeeze_breakout/trades.jsonl`, `data/strategy_lab/accounts/squeeze_breakout/runs.jsonl`.
- RANGE_FADE: `data/strategy_lab/accounts/range_fade/state.json`, `data/strategy_lab/accounts/range_fade/signals.jsonl`, `data/strategy_lab/accounts/range_fade/blocked_setups.jsonl`, `data/strategy_lab/accounts/range_fade/fills.jsonl`, `data/strategy_lab/accounts/range_fade/trades.jsonl`, `data/strategy_lab/accounts/range_fade/runs.jsonl`.
- View/advance: `node scripts/strategy_lab.js --summary`, `node scripts/strategy_lab.js`, `node scripts/strategy_lab.js --verify`.

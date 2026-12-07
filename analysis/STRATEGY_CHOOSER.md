# Experimental Strategy Chooser — paper only, unvalidated

Status: **local implementation, not approved, not deployed, not a claim of an
edge.** Branch `strategy-selector-prototype`. The chooser runs in its own
isolated paper account and its own scheduled job. It does not change the
existing daily/4H Donchian bots, their schedule, accounting, rules, start time,
or review criteria.

Chooser version: **`chooser@2026-11-29-v1`** (v1 binary rules, archived)
Scored chooser: **`chooser@2026-12-07-v2`** — see
`analysis/STRATEGY_CHOOSER_V2.md` for the 0–100 scoring layer and
`PULLBACK_TREND`.
Current: **`chooser@2026-12-07-v3`** — see
`analysis/STRATEGY_CHOOSER_V3.md` for the v3 scoring components that add
`SQUEEZE_BREAKOUT` and `RANGE_FADE`.
Pre-registered: **2026-11-29**, before the first forward chooser decision.
Scoring pre-registered: **2026-12-07**, before the first v2 forward decision.
Code: `scripts/v2_chooser.js` (pure context + choice),
`scripts/v2_chooser_strat.js` (strategy wiring),
`scripts/v2_chooser_paper.js` (paper runner + exporter).

## 1. What this is

A rules-based chooser that, on every closed 4H candle, picks exactly one of:

- `DONCHIAN_4H` — the existing 4H Donchian 20/10 trend strategy;
- `FAILED_BREAKOUT_REVERSAL` — the research reversal candidate;
- `NO_TRADE` — wait.

It is **market-first**: it builds a snapshot from closed candles only, with no
breakout flag, no failed-breakout flag, no entry direction, and no gate/filter
result. It records the choice and reason **before** the chosen strategy's entry
detector runs. Only the chosen strategy is called. If it returns no entry, the
record is `NO_SIGNAL`; the other strategy is **never** tried as a fallback. An
open position keeps the exit rules of the strategy that opened it.

This is not an AI agent and makes no model/API calls. It is a small frozen rule
set that a future AI implementation could replace behind the same
snapshot → choice interface.

## 2. Why a new rule set

`scripts/v2_market_context.js` contains an earlier market-first rule set, frozen
2026-11-27 and scored in `analysis/MARKET_FIRST_SELECTOR.md`. It was **rejected**:
it mostly selected Donchian or `NO_TRADE`, barely activated the reversal sleeve,
and underperformed Donchian alone. Its rules are not reused here.

The chooser is a new, separately versioned rule set. Its thresholds were written
from first principles and checked only for **non-degeneracy** (does each branch
occur often enough to be a real option?) on the historical *context measures*,
never against strategy P&L. They are frozen before any chooser forward result.

## 3. Frozen chooser rules (v1)

### Context (closed candles only)

For symbol `S` at decision time `t` (the close of a 4H bar):

- 4H close, 4H SMA200, and the SMA200 change over the last 24 bars
  (`sma200Slope24Pct`).
- 4H ATR14 as a fraction of price (`atrPct`) and its percentile rank over the
  last 100 ATR values (`atrRank100`).
- Prior 20-bar range as a fraction of price (`range20Pct`) and
  `directionality20 = |20-bar return| / range20Pct`.
- Daily close vs daily SMA200 (`dailyCloseOverSma200Pct`) and daily SMA50 vs
  SMA200 (`dailySma50OverSma200Pct`), using only daily bars that had closed by
  `t`.
- Freshness: closed bar counts, last closed timestamps, ages, stale flags.
- Sufficiency: at least 225 closed 4H bars and 200 closed daily bars, and
  neither series stale.

No setup facts enter the snapshot. A source scan test pins that
`scripts/v2_chooser.js` imports only indicator helpers from `v2_backtest.js`.

### Choice

Let the four trend signs be: daily close vs SMA200, daily SMA50 vs SMA200, 4H
SMA200 slope, and 4H close vs SMA200. They are **aligned** when all four are
non-zero and equal.

| Condition | Choice | Reason code |
|---|---|---|
| context insufficient | `NO_TRADE` | `INSUFFICIENT_CONTEXT` |
| context stale | `NO_TRADE` (runner publishes `STALE_DATA`) | `STALE_CONTEXT` |
| aligned **and** `|slope| ≥ 0.15%` **and** `|daily distance| ≥ 2%` **and** `directionality20 ≥ 0.35` **and** `0.15 ≤ atrRank100` **and** `0.6% ≤ atrPct ≤ 6%` | `DONCHIAN_4H` | `TREND_ALIGNED` |
| not aligned **and** `|slope| < 1.0%` **and** `directionality20 ≤ 0.45` **and** `|4H close vs SMA200| ≤ 6%` **and** `0.05 ≤ atrRank100 ≤ 0.85` **and** `0.8% ≤ atrPct ≤ 6%` | `FAILED_BREAKOUT_REVERSAL` | `RANGE_CHOP` |
| anything else | `NO_TRADE` | `MIXED_CONTEXT` |

The selected strategy's own filters still run afterwards: the Donchian
20/10 breakout, the failed-breakout reversal pattern, the dual daily gate
(long allowed above daily SMA50, short allowed below daily SMA200, both sides in
the band), and the native 4H SMA200 filter. The chooser selects a regime; it
does not replace those entry rules and does not pick direction.

The daily gate is built from the same closed live daily candles the chooser
sees, not from `data/history` (which can lag the live feed).

### Why the range branch is not another daily-trend veto

The reversal strategy already has a daily gate. The chooser's range branch
therefore only decides that the **4H path is range-bound** (flat slope, low
directional efficiency, price near its 4H mean) and leaves daily direction to
the strategy. This is deliberate: duplicating the daily veto made the earlier
rule set select the reversal almost never.

## 4. Paper account and costs

- One shared BTC+ETH paper account, **$10,000** start.
- 0.75% risk per trade, max 2 open positions, 1.5% total open risk cap, 60%
  notional cap, max hold 360 4H bars.
- Futures costs: fee 0.05%/side, slippage 0.02%/side, funding drag 0.03%/day.
- Next-open fills; intrabar disaster stop at the worse of open/stop.
- Paper start: **2026-11-29T00:00:00Z** (the first 4H bar evaluated; its
  decision is made at the 04:00Z close).
- Kill rule: halt if drawdown from peak > 25% or 15 consecutive losers.
- Review checkpoint: 30 closed trades. This is a checkpoint, not proof of an
  edge; the reversal candidate's historical result was tail-dependent, so also
  report ex-top-3.

The chooser account is separate from the existing daily and 4H Donchian paper
accounts. It writes only `data/v2/chooser_state.json`,
`data/v2/chooser_runs.jsonl`, and `web/data/chooser.json`.

## 5. Data, freshness, and catch-up

- Only **closed** 4H and daily candles are used. The forming 4H bar is dropped.
- The runner checks the expected latest closed bar, gaps in the last 50 4H / 30
  daily bars, duplicate timestamps, and the candle file's mtime. If any check
  fails it publishes `STALE_DATA` and makes **no decision**. `STALE_DATA` is
  not `NO_TRADE`.
- On each run the chooser replays every closed 4H bar from the paper start in
  time order. Each decision is built from the bars that had closed by that
  bar's close, so a missed close is processed with only the data available at
  that close.
- Decisions are keyed by **symbol + close timestamp** (`BTC@2026-11-29T08:00Z`).
  A rerun cannot duplicate a decision; a replay that disagrees with a stored
  choice is flagged as a conflict instead of silently rewriting history.
- A fill whose entry is older than the latest completed 4H close is marked
  `catchUpSimulation: true` / `catch-up`. It was reconstructed from closed
  candles after its close, not filled live.

## 6. Dashboard

`web/index.html` has a clearly labelled section, **Experimental Strategy
Chooser — Paper Only**, rendered from `web/data/chooser.json`:

- per BTC/ETH: last completed 4H candle, close, freshness ages;
- context summary: ATR%, ATR rank, directionality, slope, daily distance, daily
  MA spread;
- selected strategy, reason code, and reason text;
- the 0–100 score for every selectable strategy, the chosen score, the minimum
  threshold, and any near-tie runner-up;
- result: `WAIT` / `NO_SIGNAL` / `PENDING` / `FILLED` / `BLOCKED`, with signal
  direction;
- the separate paper position or pending fill;
- recent decision history with close timestamp, strategy, reason, entry result,
  state, and catch-up flag;
- a red `STALE_DATA` banner when the job has no fresh candles, with the last
  good snapshot marked read-only.

The section never shows a fixture or replay as a current signal. The demo
harness writes only `data/v2/chooser_demo_report.json`, never `web/data`.

## 7. Isolated scheduled job

`.github/workflows/chooser.yml` is a separate workflow from
`.github/workflows/update.yml`. It:

1. refreshes live 4H + daily candles;
2. runs `node scripts/v2_chooser_paper.js`;
3. runs `node scripts/v2_chooser_paper.js --verify`;
4. commits only chooser files (`data/v2/chooser_*`, `web/data/chooser.json`);
5. does not run, restart, or reconfigure the existing daily/4H bots.

The existing Pages workflow publishes `web/`, so the committed
`web/data/chooser.json` appears on the site on its next deploy. The chooser job
does not deploy Pages itself, which avoids racing the existing deploy.

**Known interaction (needs a decision at approval time).** The existing
`update.yml` stages `data/v2` and `web/data` wholesale, so once this branch is
merged it will also commit the chooser state files and deploy
`web/data/chooser.json` on its own 15-minute cycle. That is harmless to the
existing bots (their verifier lists its inputs explicitly and ignores
`chooser.json`), and it means the chooser view goes live without the chooser
job deploying anything. The only cost is extra commit churn and a possible
lost `update.yml` push when the two jobs overlap (its `git push || true` is
silent). If strict isolation is preferred, exclude
`data/v2/chooser_*` and `web/data/chooser.json` from `update.yml`'s `git add`
with approval; this branch leaves `update.yml` untouched.

**This workflow is not enabled until the branch is pushed/merged with
approval.** Creating the file locally does not schedule anything. No push,
merge, deploy, remote automation, model call, or live order is part of this
work.

## 8. Verification and demos

Required behaviours are demonstrated through the same runner/export/view code
paths with labelled fixtures:

```bash
node scripts/v2_chooser_demo.js
node --test test/v2_chooser.test.mjs
node scripts/v2_chooser_paper.js --check
node scripts/v2_chooser_paper.js --no-write
node scripts/v2_chooser_paper.js
node scripts/v2_chooser_paper.js --verify
```

The demo covers: Donchian selected + LONG signal → simulated fill; reversal
selected + SHORT signal → simulated fill; selected strategy `NO_SIGNAL` with the
unchosen strategy never called; `NO_TRADE` with neither detector called;
`STALE_DATA` distinct from `NO_TRADE`; and a rerun that adds zero duplicate
decisions. The output is labelled `DEMO FIXTURES — NOT CURRENT SIGNALS — NOT
FORWARD RESULTS`.

### Local verification results (2026-11-29, before any push)

- `node --test test/v2_chooser.test.mjs` — **18/18 pass**.
- Existing suites unchanged: `v2_market_selector`, `v2_rev_paper`, `v2_selector`
  — **29/29 pass**.
- `node scripts/v2_chooser_demo.js` — **all six cases pass**:
  Donchian → LONG fill, reversal → SHORT fill, selected `NO_SIGNAL` with zero
  reversal calls, `NO_TRADE` with zero detector calls, stale distinct from
  no-trade, rerun `added=0`.
- Real closed-data run at `2026-11-29T11:00Z`:
  `CHOOSER_PAPER OK`, 4 decisions (`BTC/ETH` at the 04:00Z and 08:00Z closes),
  both `NO_TRADE / MIXED_CONTEXT`, equity $10,000, 0 open / 0 closed.
- Rerun with `--no-write`: `decisions=4`, `addedThisRun=0`, unique keys.
- `--verify`: `web/data/chooser.json` passes (OK, 4 decisions).
- Dashboard rendered in the in-app browser from a local static server with no
  console errors; the section showed both symbols, freshness, context, choice,
  reason, `WAIT`, flat position, and the decision table with catch-up tags.
  A simulated `STALE_DATA` render showed the red banner and the
  "not no-trade" wording; the published file was restored afterwards.

## 9. Review criteria (pre-registered)

At 30 closed chooser trades, report:

- net R and average R;
- ex-top-3 average R and top-3 contribution (the reversal candidate is
  tail-sensitive);
- max drawdown, win rate, profit factor;
- how often each strategy was selected and how often a selected strategy
  produced `NO_SIGNAL`;
- the `NO_TRADE` share, so a chooser that simply refuses to trade is visible;
- any conflict or stale-data runs.

Continue only if net R > 0 and ex-top-3 average R > 0. Halt on the kill rule.
Do not retune these thresholds on forward results; a changed rule set needs a
new version and a new pre-registration.

## 10. Limitations

- No forward result exists yet. The only chooser numbers are the initial
  `NO_TRADE` decisions.
- The rules are hand-written and small. Non-degeneracy on historical context
  measures is not evidence of an edge.
- The closed-bar replay fills at the next bar's open only once that bar is
  present in the closed feed. A signal on the newest closed bar can therefore
  show `PENDING` for up to one 4H interval even though its next open is known.
  This is conservative: it never uses a forming bar.
- Costs are modelled, not measured fills.
- The chooser account shares the repo and Pages site with the existing bots,
  but not their state, schedule, or accounting.
- The demo uses synthetic candles and labelled stub entry detectors. It proves
  plumbing and contract behaviour, not strategy performance.

## 11. Files

- `scripts/v2_chooser.js` — pure closed-candle context + versioned choice.
- `scripts/v2_chooser_strat.js` — decision-before-entry wiring + live daily gate.
- `scripts/v2_chooser_paper.js` — isolated paper runner, persistence, exporter,
  verifier.
- `scripts/v2_chooser_demo.js` — labelled fixture demos.
- `test/v2_chooser.test.mjs` — chooser, wrapper, runner, dedupe, stale, export
  tests.
- `data/v2/chooser_state.json` — durable chooser state and decision log.
- `data/v2/chooser_runs.jsonl` — one summary line per run.
- `web/data/chooser.json` — published dashboard view.
- `.github/workflows/chooser.yml` — isolated scheduled job (not enabled until
  approval/push).

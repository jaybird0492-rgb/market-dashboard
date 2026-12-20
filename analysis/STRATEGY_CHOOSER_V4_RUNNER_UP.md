# Strategy Chooser v4-runner-up — paper-only experiment and handover

Status: **paper only, experimental, unvalidated, not deployed.** Production v3
state, workflows, website data, and published v3 documents are untouched. No
live orders were placed and no production workflow was dispatched.

- Branch: `experiment/v4-runner-up` (from `main` at `16c98aac`), left uncommitted.
- Chooser version: **`chooser@2026-12-20-v4-runner-up`**
- Runner-up rule version: **`v4-runner-up@2026-12-20-v1`**
- Base chooser: **`chooser@2026-12-07-v3`** (frozen; unchanged)
- Scoring: **`chooser-scoring@2026-12-07-v2`** (frozen; unchanged)
- Registration/handover written: **2026-12-20**, before any prospective v4
  paper decision existed. Do not retune these rules after prospective results
  arrive.

Code and artifacts:

- `scripts/v4_runner_up_strat.js` — v4 runner-up strategy wrapper. Reuses the
  frozen v3 context, scoring, hard gates, five entry/exit detectors, daily
  gate, and decision-before-entry ordering. No `v2_*` file was edited.
- `scripts/v4_runner_up_replay.js` — full v3 vs v4 replay and fallback /
  displacement measurement. Writes only `data/v4/replay_v3_vs_v4.json`.
- `test/v4_runner_up.test.mjs` — 11 behavior tests for the rule change.
- `data/v4/replay_v3_vs_v4.json` — generated replay record.
- `analysis/STRATEGY_CHOOSER_V4_RUNNER_UP.md` — this document.

## 1. The one rule change over frozen v3

Everything in frozen v3 is preserved: closed 4H and completed daily data, five
strategies, scoring, hard regime gates, `MIN_SCORE = 65`, deterministic
tie-break priority, detectors, sizing, costs, next-open fills, stops, exits,
and position limits.

The only change: **when flat, if v3's first scored choice is eligible and its
detector returns `NO_SIGNAL`, check the next eligible strategy in the same v3
ranking order, stopping at the first detector that fires.**

1. **First choice is always the v3 scored choice** (same strategy, same score,
   same published decision).
2. **Eligible means**: enabled **and** score >= threshold (`65`) **and** passes
   the existing regime hard gate before any detector runs. Hard gates:
   - `DONCHIAN_4H`, `PULLBACK_TREND`: aligned trend direction (agreement >= 3);
   - `FAILED_BREAKOUT_REVERSAL`, `RANGE_FADE`: non-aligned regime (agreement < 3);
   - `SQUEEZE_BREAKOUT`: `atrRank100` finite and <= 0.75.
   Hard-gated or below-cutoff strategies are never checked and are not counted
   as missed trades.
3. **Ranking**: score descending, then frozen priority:
   `DONCHIAN_4H` → `PULLBACK_TREND` → `FAILED_BREAKOUT_REVERSAL` →
   `SQUEEZE_BREAKOUT` → `RANGE_FADE`.
4. **Stop at first fired entry**. At most one entry is queued per symbol per
   bar. If the first fired entry is rejected by the portfolio, fallback still
   ends for that bar; no later candidate is tried.
5. **Held or pending positions block all runner-up checks**; no eligible
   candidate detector runs.
6. **Ownership**: the strategy whose detector fired owns and manages the trade,
   including its stop/exit rules, even when it was a runner-up.
7. **Audit logging** records the top choice, eligible candidates, checked order
   and per-check result/reason, `fallbackUsed`, `ownerStrategy`, `tradeOwner`,
   and `entryStrategy` before/after the detector step.
8. **`fallback: false`** disables the rule change and must reproduce frozen v3
   decisions, trades, and equity exactly. (Verify below.)

## 2. Pre-registered prospective paper test (frozen 2026-12-20)

This section is the prospective protocol for the paper-only forward test. The
historical replay in sections 3–7 is **not** part of this prospective sample
and must not be used to justify retuning the rules.

### 2.1 Setup

- Run **two isolated shadow paper accounts**, frozen v3 and v4-runner-up, on
  the same live closed-bar feed and same UTC clock. Each account starts flat at
  **$10,000** at the first closed 4H decision bar at or after
  **2026-12-21T00:00:00Z** (record the exact first bar in both logs).
- Identical inputs and accounting for both: closed 4H bars plus completed UTC
  daily bars only; same five strategies, scoring, hard gates, `MIN_SCORE = 65`,
  tie-break priority, detectors, sizing, position limits, FUT costs
  (fee 0.05%/side, slippage 0.02%/side, funding 0.03%/day), next-bar-open fills,
  stops, exits, and `maxHoldBars = 360`.
- Each version carries only its own positions forward. No v3 trade, position,
  or equity is injected into v4, and vice versa.
- Production v3 (`data/v2/`, website JSON, production workflows) stays
  untouched and continues separately. Prospective v4 state/logs must live only
  under `data/v4/`.
- Paper only. No broker/live order integration and no deployment.

### 2.2 Fixed horizons and stopping rule

- Primary checkpoint: **6 months** after the first common decision bar
  (approximately 2027-06-21), reporting every metric below.
- Final checkpoint: **12 months** after the first common decision bar
  (approximately 2027-12-21).
- No interim stop based on P&L, win rate, drawdown, or signal frequency. No
  peeking-based extension or shortening. Missing market history for a bar is
  handled by the existing data-status rules and logged; full-day analysis uses
  only full UTC days available to both versions identically.

### 2.3 Pre-registered metrics

Report for both versions and for the paired difference (v4 minus v3):

- **Primary**: `% of full UTC days with >= 1 new signal` across BTC/ETH
  combined, plus per-symbol rates (BTC, ETH) and days where both symbols signal.
- Total signals, evaluated signals, fills, closed trades, open positions, and
  pending entries.
- Longest consecutive full-day dry spell (days), and 5-day / 10-day dry-window
  counts and rates.
- Net result after all costs: realized equity/P&L and marked-to-market
  equity/P&L, total closed R, expectancy R, and maximum drawdown.
- Per-strategy closed-trade breakdown: trades, wins/losses, win rate, total R,
  expectancy R, net P&L, profit factor.
- Fallback signals/fills, fallback by owner and by top choice, and later trades
  displaced by fallback holdings.
- Paired day-level comparison: days with signal in both, v3-only, and v4-only.
  Report descriptive Wilson 95% intervals and treat overlapping days/windows as
  dependent; do not claim independent-day significance.

### 2.4 Decision rule

No rule, threshold, parameter, gate, ranking, or metric definition may change
during the prospective test. At the 12-month final checkpoint, present the
complete pre-registered table and a recommendation only, with sample-size and
concentration caveats. Any promotion beyond paper requires separate explicit
approval; nothing is promoted automatically by this experiment.

### 2.5 Forward runner implementation and registration status (operational only)

Registered before the first eligible close; this subsection records the
operational implementation and does not change any rule or metric above.

- **Registered at:** `2026-12-20T15:34:32.330Z` (before the first eligible
  close `2026-12-21T00:00:00.000Z`; decision bar open
  `2026-12-20T20:00:00.000Z`).
- **Runner:** `scripts/v4_forward_compare.js` runs both isolated shadow paper
  accounts from the same closed BTC/ETH 4H + completed daily feed, starting
  each flat at `$10,000` at the first eligible close. Historical bars only
  warm indicators; only decisions/trades at/after `2026-12-21T00:00:00.000Z`
  count.
- **State/outputs:** `data/v4/forward/start.json`,
  `data/v4/forward/comparison.json`, `data/v4/forward/report.md`, and isolated
  accounts under `data/v4/forward/accounts/{v3,v4}/` (`state.json`,
  `trades.jsonl`, `runs.jsonl`). Production `data/v2/`, `web/data/`, and
  workflows are not written by this runner.
- **Commands:** `node scripts/v4_forward_compare.js --summary` (view),
  `node scripts/v4_forward_compare.js` (advance both accounts),
  `node scripts/v4_forward_compare.js --verify` (state/log/paired-close
  verification). Exit code 2 means `STALE_DATA` (no decisions/state advanced);
  exit code 1 means a failed run.
- **Current status:** `WAITING_FOR_START` with empty states at registration;
  no prospective decisions exist yet.
- **Review checkpoints:** primary 6 months `2027-06-21T00:00:00.000Z`; final
  12 months `2027-12-21T00:00:00.000Z`.
- **Unattended operation:** not enabled. The proposed but unapplied workflow
  change and required approval are documented in
  `analysis/V4_FORWARD_UNATTENDED_WORKFLOW_PROPOSAL.md`.

## 3. Historical replay design (exploratory, in-sample)

- Window: `START_MS = 2018-03-05T00:00:00Z`; analysis covers 19,188
  observations per symbol (38,376 total) and **3,191 full UTC days**
  (`2018-03-06` through `2026-12-06`).
- Data: same closed BTC/ETH history CSVs
  (`data/history/{BTC,ETH}_{4h,1d}_binance.csv`) for both versions.
- Same parameters: `START_EQUITY = 10000`, `maxHoldBars = 360`,
  `allowShort = true`, FUT costs, `MIN_SCORE = 65`, tie band 5, all five
  strategies enabled.
- No lookahead: decisions at completed 4H close using closed 4H + completed
  daily bars; fills at next bar open. No hypothetical v3/v4 entries are
  injected into the other version; each carries its own positions and trades.
- **Fallback-disabled identity check**: replaying v4 with `fallback: false`
  gives `{ sameTrades: true, sameEquity: true, sameObservationsCount: true,
  decisionFieldMismatches: 0, identical: true }`.
- Label: **EXPLORATORY IN-SAMPLE HISTORICAL REPLAY — NOT INDEPENDENT
  VALIDATION.**

## 4. Side-by-side replay results

| Metric | Frozen v3 | v4-runner-up | Difference (v4 − v3) |
|---|---:|---:|---:|
| Full UTC days | 3,191 | 3,191 | — |
| **Days with ≥1 signal (BTC/ETH)** | **480 (15.04%)** | **569 (17.83%)** | **+89 days (+2.79 pp)** |
| Wilson 95% interval for day rate | 13.84%–16.32% | 16.54%–19.20% | descriptive only |
| BTC signal days | 273 (8.56%) | 329 (10.31%) | +56 days (+1.75 pp) |
| ETH signal days | 293 (9.18%) | 334 (10.47%) | +41 days (+1.29 pp) |
| Both symbols same day | 86 (2.70%) | 94 (2.95%) | +8 days (+0.25 pp) |
| Total signal events | 570 | 671 | +101 |
| Full-day signal events | 567 | 669 | +102 |
| Fills (closed / open / pending) | 570 (570 / 0 / 0) | 671 (670 / 1 / 0) | +101 fills |
| Fallback signals / fills | 0 / 0 | 188 / 188 | +188 |
| Closed trades (W / L) | 570 (193 / 377) | 670 (209 / 461) | +100 closed |
| Closed win rate | 33.86% | 31.19% | −2.67 pp |
| Longest dry spell (days) | 30 | 22 | −8 days |
| 5-day dry windows | 1,298 / 3,187 (40.73%) | 1,115 / 3,187 (34.99%) | −183 windows (−5.74 pp) |
| 10-day dry windows | 457 / 3,182 (14.36%) | 350 / 3,182 (11.00%) | −107 windows (−3.36 pp) |
| Net realized P&L after costs | +$31,653.76 (+316.54%) | +$33,172.99 (+331.73%) | +$1,519.23 (+15.19 pp) |
| Net marked-to-market P&L after costs | +$31,653.76 (+316.54%) | +$36,603.97 (+366.04%) | +$4,950.21 (+49.50 pp)* |
| Final realized / MTM equity | $41,653.76 / $41,653.76 | $43,172.99 / $46,603.97 | +$1,519.23 / +$4,950.21 |
| Total closed R / expectancy R | 210.48 / 0.37 | 222.47 / 0.33 | +12.0R / −0.04R |
| **Max drawdown** | **−19.16%** | **−25.51%** | **worse by 6.35 pp** |
| Open unrealized P&L included in MTM | $0 | +$3,430.99 | +$3,430.99 |

\* MTM difference includes the $3,430.99 unrealized gain on one open v4
position. Rounded components can differ by $0.01.

**Direct answer:** Yes — in this exploratory in-sample replay, v4 produced
signals on **more full UTC days: 569 vs 480, +89 days (+2.79 percentage
points, 17.83% vs 15.04%)**, with BTC +56 days and ETH +41 days. It also cut
the longest dry spell from 30 to 22 days and reduced 5-day and 10-day dry
windows. The cost was **deeper drawdown: max DD worsened from −19.16% to
−25.51%, a 6.35 pp increase**, while closed-trade expectancy slipped from 0.37R
to 0.33R. Net results after costs were higher in dollar terms (+$1,519.23
realized; +$4,950.21 marked-to-market), but the MTM improvement depends on one
still-open ETH position (+$3,430.99 unrealized), and these are in-sample
results, not independent validation.

Max-drawdown paths (recorded during replay): v3 peaked at $40,164.77 on
2024-03-05T12Z and troughed at $32,467.80 on 2025-04-24T04Z; v4 peaked at
$42,797.00 on 2024-03-05T12Z and troughed at $31,878.37 on 2025-04-21T16Z.

## 5. Closed-trade strategy breakdown

All P&L figures are after costs. `FAILED_BREAKOUT_REVERSAL` in v4 also has the
one open position described below.

| Strategy | Version | Closed trades | W / L | Win % | Total R | Exp. R | Net P&L $ | Profit factor |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| DONCHIAN_4H | v3 | 404 | 139 / 265 | 34.41% | 173.27 | 0.43 | $27,752.32 | 1.64 |
| DONCHIAN_4H | v4 | 391 | 133 / 258 | 34.02% | 187.73 | 0.48 | $32,097.52 | 1.71 |
| PULLBACK_TREND | v3 | 48 | 15 / 33 | 31.25% | 5.42 | 0.11 | $1,570.72 | 1.32 |
| PULLBACK_TREND | v4 | 103 | 29 / 74 | 28.16% | −0.12 | 0.00 | −$394.77 | 0.96 |
| FAILED_BREAKOUT_REVERSAL | v3 | 6 | 1 / 5 | 16.67% | 1.81 | 0.30 | $172.22 | 1.22 |
| FAILED_BREAKOUT_REVERSAL | v4 | 16 (+1 open) | 0 / 16 | 0.00% | −7.90 | −0.49 | −$2,032.51 | 0.00 |
| SQUEEZE_BREAKOUT | v3 | 100 | 33 / 67 | 33.00% | 29.02 | 0.29 | $1,652.22 | 1.15 |
| SQUEEZE_BREAKOUT | v4 | 149 | 43 / 106 | 28.86% | 43.03 | 0.29 | $3,357.99 | 1.18 |
| RANGE_FADE | v3 | 12 | 5 / 7 | 41.67% | 0.96 | 0.08 | $506.28 | 1.29 |
| RANGE_FADE | v4 | 11 | 4 / 7 | 36.36% | −0.26 | −0.02 | $144.76 | 1.08 |

Open v4 position at replay end: **ETH `FAILED_BREAKOUT_REVERSAL` short**, opened
2026-10-22T00:00Z as a fallback from top choice `RANGE_FADE`, mark 1487.66,
unrealized +10.6385R / +$3,430.99, risk $322.51, notional $8,609.62, held 278
bars (1,112 hours). It is included in v4 MTM equity and unrealized P&L, not in
closed-trade statistics.

## 6. Fallback behavior and displaced v3 trades

### 6.1 Fallback signals and outcomes

- **188 fallback signals / 188 fallback fills** (187 closed, 1 open), out of
  671 v4 signals.
- By owner (strategy whose detector fired and owns the trade):

| Fallback owner | Signals | Closed | Open | Closed W / L | Closed R | Closed P&L $ | Open unrealized $ |
|---|---:|---:|---:|---:|---:|---:|---:|
| DONCHIAN_4H | 56 | 56 | 0 | 26 / 30 | 75.80 | $12,077.08 | $0 |
| SQUEEZE_BREAKOUT | 64 | 64 | 0 | 18 / 46 | 25.44 | $3,420.51 | $0 |
| PULLBACK_TREND | 54 | 54 | 0 | 14 / 40 | −5.09 | −$2,114.30 | $0 |
| FAILED_BREAKOUT_REVERSAL | 14 | 13 | 1 | 0 / 13 | −5.93 | −$1,478.28 | +$3,430.99 |
| **Total** | **188** | **187** | **1** | **58 / 129** | **90.22** | **$11,905.01** | **+$3,430.99** |

- By top choice that returned `NO_SIGNAL`: `SQUEEZE_BREAKOUT` 85,
  `DONCHIAN_4H` 54, `RANGE_FADE` 27, `PULLBACK_TREND` 22.
- By fallback pair (top → owner):
  - `SQUEEZE_BREAKOUT → DONCHIAN_4H` 44;
  - `DONCHIAN_4H → SQUEEZE_BREAKOUT` 36;
  - `SQUEEZE_BREAKOUT → PULLBACK_TREND` 36;
  - `RANGE_FADE → SQUEEZE_BREAKOUT` 18;
  - `DONCHIAN_4H → PULLBACK_TREND` 18;
  - `PULLBACK_TREND → DONCHIAN_4H` 12;
  - `PULLBACK_TREND → SQUEEZE_BREAKOUT` 10;
  - `RANGE_FADE → FAILED_BREAKOUT_REVERSAL` 9;
  - `SQUEEZE_BREAKOUT → FAILED_BREAKOUT_REVERSAL` 5.

### 6.2 Where fallback entries displaced later v3 trades

A v3 trade is counted as displaced when its exact `sym@entryTime` is absent from
v4 and its signal time fell inside the v4 fallback trade's holding window
(`entryTime <= v3 signal time <= v4 exit time`). This is a path-change measure,
not an additive P&L subtraction: changed positions alter later entries and
exits too.

- **98 v3 trades are absent from v4** (all closed; 98 v3 signal events missing
  from v4). Conversely, v4 has **199 new trades not in v3** (198 closed + 1
  open): `DONCHIAN_4H` 61, `SQUEEZE_BREAKOUT` 68, `PULLBACK_TREND` 55,
  `FAILED_BREAKOUT_REVERSAL` 14, `RANGE_FADE` 1.
- **90 fallback trades** had at least one later v3 entry inside their holding
  window; together they displaced **98 v3 closed trades** worth **+72.09R /
  +$9,414.20** in v3.
- Displacement count: 84 fallback trades displaced 1 later v3 trade, 4 displaced
  2, and 2 displaced 3; 98 fallback trades displaced none.

Displaced v3 trades by v3 owner strategy:

| v3 strategy displaced | Trades | v3 total R | v3 net P&L $ |
|---|---:|---:|---:|
| DONCHIAN_4H | 74 | +60.53 | $7,764.63 |
| SQUEEZE_BREAKOUT | 19 | +7.63 | $820.07 |
| FAILED_BREAKOUT_REVERSAL | 3 | +3.80 | $730.25 |
| RANGE_FADE | 2 | +0.13 | $99.25 |
| **Total** | **98** | **+72.09** | **$9,414.20** |

By symbol: **BTC 53 displaced (+45.51R / +$5,069.15)**; **ETH 45 displaced
(+26.58R / +$4,345.05)**.

By fallback pair (top → owner):

| Fallback pair | Displaced v3 trades | v3 total R | v3 net P&L $ |
|---|---:|---:|---:|
| SQUEEZE_BREAKOUT → DONCHIAN_4H | 32 | +28.04 | $3,710.58 |
| DONCHIAN_4H → PULLBACK_TREND | 9 | +3.54 | $665.59 |
| SQUEEZE_BREAKOUT → PULLBACK_TREND | 20 | −3.64 | −$1,313.16 |
| DONCHIAN_4H → SQUEEZE_BREAKOUT | 12 | +1.40 | $248.54 |
| SQUEEZE_BREAKOUT → FAILED_BREAKOUT_REVERSAL | 3 | +9.30 | $1,175.77 |
| PULLBACK_TREND → DONCHIAN_4H | 7 | +15.21 | $1,514.90 |
| PULLBACK_TREND → SQUEEZE_BREAKOUT | 3 | +8.76 | $1,063.54 |
| RANGE_FADE → SQUEEZE_BREAKOUT | 7 | +6.36 | $1,396.76 |
| RANGE_FADE → FAILED_BREAKOUT_REVERSAL | 5 | +3.12 | $951.68 |

Largest single displaced v3 winners:

- BTC 2019-05-01T04Z `SQUEEZE → DONCHIAN` fallback displaced a 2019-05-02T08Z
  Donchian LONG worth +14.18R / +$1,447.12.
- BTC 2018-11-09T12Z `PULLBACK → DONCHIAN` fallback displaced a 2018-11-14T16Z
  Donchian SHORT worth +14.13R / +$1,237.76.
- BTC 2020-07-21T08Z `PULLBACK → SQUEEZE` fallback displaced a 2020-07-23T00Z
  Donchian LONG worth +10.97R / +$1,457.82.

Multi-displacement examples:

- BTC 2020-03-06T04Z `SQUEEZE → FAILED_BREAKOUT_REVERSAL` held through 3 later
  v3 entries (sum +9.30R / +$1,175.77, including a +10.34R Squeeze trade).
- ETH 2026-10-22T00Z `RANGE_FADE → FAILED_BREAKOUT_REVERSAL` is still open and
  held through 3 later v3 entries (sum +3.98R / +$1,176.20 in v3; fallback
  position unrealized +$3,430.99 at replay end).

## 7. Live-state audit recheck (12 flat NO_SIGNAL bars)

Using the official `data/v2/chooser_state.json` decisions read-only (128
decisions per symbol, 256 total, 2026-11-29T04Z → 2026-12-20T08Z), the live
closed-bar context was reconstructed from history plus `web/data/candles.json`
and complete UTC daily aggregates. Context and scores matched all 256 official
live decisions with zero mismatches.

The previously identified **12 live flat bars** where v3 returned `NO_SIGNAL`
while at least one non-chosen detector fired were rechecked against the frozen
regime hard gates and `MIN_SCORE = 65`:

**5 of 12 qualify** under the gates + cutoff and would produce a v4 fallback
entry; **7 do not qualify** because the firing non-chosen detector is either
hard-gated or below cutoff, and no eligible runner-up fires.

| Symbol | Decision UTC | v3 top (score) | Non-chosen fire(s) | Eligible ranked candidates | v4 result |
|---|---|---|---|---|---:|---|
| ETH | 2026-11-30T08:00Z | SQUEEZE 97 | PULLBACK SHORT | SQUEEZE 97, PULLBACK 76, DONCHIAN 70 | **PULLBACK SHORT** (fallback) |
| ETH | 2026-12-01T16:00Z | SQUEEZE 88 | FAILED_BREAKOUT SHORT | SQUEEZE 88, DONCHIAN 72 | none — FAILED_BREAKOUT gate fails (score 0) |
| BTC | 2026-12-01T20:00Z | SQUEEZE 83 | FAILED_BREAKOUT SHORT | SQUEEZE 83, DONCHIAN 74, PULLBACK 66 | none — FAILED_BREAKOUT gate fails (score 0) |
| ETH | 2026-12-09T00:00Z | DONCHIAN 98 | PULLBACK SHORT | DONCHIAN 98, PULLBACK 85 | **PULLBACK SHORT** (fallback) |
| ETH | 2026-12-09T20:00Z | DONCHIAN 100 | FAILED_BREAKOUT SHORT | DONCHIAN 100 | none — FAILED_BREAKOUT gate fails (score 0) |
| ETH | 2026-12-10T16:00Z | DONCHIAN 85 | PULLBACK SHORT | DONCHIAN 85, PULLBACK 85 | **PULLBACK SHORT** (fallback; tie priority DONCHIAN then PULLBACK) |
| BTC | 2026-12-12T16:00Z | DONCHIAN 85 | SQUEEZE LONG | DONCHIAN 85, PULLBACK 82 | none — SQUEEZE score 60 < 65; PULLBACK no signal |
| BTC | 2026-12-13T08:00Z | DONCHIAN 85 | SQUEEZE LONG | DONCHIAN 85 | none — SQUEEZE score 58 < 65 |
| BTC | 2026-12-14T04:00Z | DONCHIAN 85 | PULLBACK SHORT, SQUEEZE SHORT | DONCHIAN 85, PULLBACK 85, SQUEEZE 78 | **PULLBACK SHORT** (fallback; stops at first fire, SQUEEZE not checked) |
| BTC | 2026-12-14T12:00Z | DONCHIAN 85 | SQUEEZE SHORT | DONCHIAN 85, SQUEEZE 82, PULLBACK 75 | **SQUEEZE SHORT** (fallback) |
| BTC | 2026-12-15T00:00Z | DONCHIAN 85 | SQUEEZE SHORT | DONCHIAN 85 | none — SQUEEZE score 63 < 65 |
| ETH | 2026-12-19T12:00Z | DONCHIAN 100 | FAILED_BREAKOUT SHORT | DONCHIAN 100, PULLBACK 70 | none — FAILED_BREAKOUT gate fails (score 0); PULLBACK no signal |

Qualifying fallback bars: **5** — ETH 2026-11-30T08Z (PULLBACK SHORT), ETH
2026-12-09T00Z (PULLBACK SHORT), ETH 2026-12-10T16Z (PULLBACK SHORT), BTC
2026-12-14T04Z (PULLBACK SHORT), BTC 2026-12-14T12Z (SQUEEZE SHORT).

### Additional non-held bars with chosen Donchian signals plus non-chosen Squeeze fires

Separately, two non-held/evaluated live bars had the chosen Donchian strategy
actually fire a signal while the non-chosen Squeeze detector also fired:

- **ETH 2026-12-15T00:00Z**: chosen `DONCHIAN_4H` score 100 fires SHORT
  (`scores`: DON 100, PULLBACK 55, FAILED_BREAKOUT 0, SQUEEZE 43, RANGE_FADE 0);
  non-chosen `SQUEEZE_BREAKOUT` also fires SHORT, but its score 43 is below the
  65 cutoff and it is not eligible. v4 checks the top choice first, fires
  DONCHIAN SHORT, and does not fall back.
- **BTC 2026-12-15T08:00Z**: chosen `DONCHIAN_4H` score 100 fires SHORT
  (`scores`: DON 100, PULLBACK 55, FAILED_BREAKOUT 0, SQUEEZE 45, RANGE_FADE 0);
  non-chosen `SQUEEZE_BREAKOUT` also fires SHORT at score 45 (<65, ineligible).
  v4 fires the top-choice DONCHIAN SHORT, same as v3, with no fallback.

These two bars are not part of the 12-bar `NO_SIGNAL` audit because v3's chosen
strategy did fire; they confirm that v4 does not substitute a runner-up when
the top choice already fires and that below-cutoff non-chosen fires are ignored.

## 8. Verification and reproduction

- `node --test test/v4_runner_up.test.mjs` — **11/11 pass**. Covers:
  fallback-disabled equals v3; top fires; runner-up fires after top `NO_SIGNAL`;
  no candidate fires; gated/below-cutoff never checked; score ties preserve
  ranking; held/pending blocks fallback; rejected fill stops fallback; fallback
  owner's exit rules; plus logging/eligibility checks.
- `node --test test/v4_forward_compare.test.mjs` — **9/9 pass**. Covers:
  prospective flat-$10k start registration; forward-only filtering; paired
  same-close processing and duplicate-free reruns; conflict immutability;
  isolated accounts and untouched `data/v2`, `web/data`, workflow; deterministic
  synthetic execution with costs/drawdown; stale/failed runs separated from
  genuine no-signal observations; full-day/paired-day metrics; runner-up
  separation and displacement; verifier tamper detection.
- `node --test test/*.mjs` — **87/87 pass** on this branch (v3 baseline
  67/67 plus the 11 v4 strategy tests and 9 forward-runner tests).
- `node scripts/v4_forward_compare.js --verify` — verifies the registered
  `WAITING_FOR_START` forward outputs (0 observations).
- `node scripts/v4_runner_up_replay.js` — reproduces
  `data/v4/replay_v3_vs_v4.json`; includes the fallback-disabled identity check
  and writes only under `data/v4/`.
- Production v3 files under `data/v2/`, `web/data/`, frozen `v2_*` scripts, and
  existing v3 analysis docs were not modified; no workflows dispatched and no
  live orders placed.

## 9. Sample-confidence and interpretation caveats

1. **Exploratory in-sample only.** The rule was proposed after inspecting live
   v3 bars and is evaluated on the same multi-year history that motivated it.
   The replay is not independent validation and cannot establish forward edge.
2. **Day counts are dependent.** BTC and ETH share regimes, positions persist
   across days, and 5-day/10-day windows overlap. Wilson intervals on the
   percentage of signal days describe the marginal day rate only; the +89
   signal-day difference (+2.79 pp) is not an independent-sample significance
   claim.
3. **Drawdown worsened materially.** Max drawdown rose from −19.16% to −25.51%
   (6.35 pp worse), closed-trade expectancy fell from 0.37R to 0.33R, and
   closed win rate fell from 33.86% to 31.19% even though total realized return
   was slightly higher. More signal days is not automatically better risk-adjusted
   performance.
4. **MTM result is concentrated in one open trade.** The +$4,950.21 MTM
   improvement over v3 includes +$3,430.99 unrealized on one open ETH
   `FAILED_BREAKOUT_REVERSAL` short opened 2026-10-22T00Z. That single position
   is larger than the +$1,519.23 realized-P&L gap; it could reverse.
5. **Fallback edge is not broad across owners in-sample.** Fallback closed P&L
   is concentrated in `DONCHIAN_4H` (+$12,077.08); `PULLBACK_TREND` and
   `FAILED_BREAKOUT_REVERSAL` fallback trades lost money closed-trade, while
   the single open `FAILED_BREAKOUT_REVERSAL` trade adds the large unrealized
   gain. This is descriptive, not a reason to retune.
6. **Path dependence and small live sample.** v4 changes 98 v3 trades and adds
   199 trades, so the two equity curves diverge through different holdings,
   stops, and later entries; differences are not a clean additive calculation.
   The live-state audit covers only 128 decisions/symbol over about three weeks
   and 5 qualifying bars, far too few for inference.
7. **Pre-registered prospective test is the next evidence.** Follow section 2
   without changing rules or stopping early; paper only.

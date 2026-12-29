# Strategy Lab — five independent paper sleeve accounts (diagnostic only)

**Status: REGISTERED / PAPER-ONLY DIAGNOSTIC.**  
Registered: **2026-12-29T12:07:50.407Z**. First eligible forward close:
**2026-12-29T16:00:00.000Z** (4H bar open **2026-12-29T12:00:00.000Z**).

The Strategy Lab is an isolated diagnostic experiment. It does **not** change
production v3, the frozen v4-runner-up forward protocol, or any live state.
It never places orders, never calls a broker or model, and never writes
`data/v2/`, `data/v4/forward/`, or `web/data/`.

The lab runs **five separate $10,000 paper accounts**, one per sleeve, on the
same BTC/ETH 4H and daily closed candles, with the same execution costs and
clock. It exists to collect enough per-sleeve signal observations to see which
detector rules actually produce tradable setups and what should be changed in a
new, separately registered experiment. It is **not** a claim that all five
sleeves should trade at the same time, and the five accounts are not a single
portfolio or an allocation recommendation.

## 1. Why this exists

Production v3's chooser fires rarely because its eligibility filter plus shared
account positions block many setups. A relaxed v3 or a rewritten v4 is not
acceptable while v3 is live and v4 is in its frozen forward run. The lab keeps
the frozen rules untouched and gives each sleeve its own diagnostic account so:

- every sleeve's own signals can be counted without competing for one chooser
  slot or one portfolio's open positions;
- every fired signal, fill, trade and outcome can be attributed to exactly one
  sleeve;
- setups that the sleeve would fire while its own account is already holding
  that symbol are logged separately as **blocked eligible setups** with a
  clearly-labelled hypothetical outcome;
- decisions about changing any strategy remain a separate future step.

## 2. Isolation and non-goals

- Production v3 keeps its own accounts, state and rules under `data/v2/` and
  `web/data/`; those files are not read for accounting and are never modified by
  the lab.
- The frozen v4 runner-up comparison under `data/v4/forward/` is not modified or
  reused as lab state. The lab has its own runner, start registration and state
  directory.
- Lab files live only under `data/strategy_lab/`.
- No sleeve is promoted, disabled, reweighted, retuned or auto-selected from lab
  results. Any rule change must be a new version or new experiment with its own
  pre-registration.
- The lab runner is wrapped in the unattended workflow so a lab failure/stale
  feed cannot block production publication. A failed/stale lab run leaves the
  last good lab state intact and records the data/run failure separately.

## 3. Accounts, universe and clock

- Universe: BTC and ETH only.
- Timeframe: closed 4H bars; closed daily bars are used only for the sleeve's
  daily gate where specified below.
- Start: the first closed 4H decision bar strictly after the registration
  time. The current registration (`2026-12-29T12:07:50.407Z`) therefore starts
  at **2026-12-29T16:00:00.000Z** (bar open **2026-12-29T12:00:00.000Z**).
  There is no fixed calendar start date. Historical bars warm indicators only;
  they are never counted as forward observations, signals or trades.
- Replay data: the live feed under `data/live/` is a rolling ~1,500-bar window.
  To keep a 12-month unattended replay from silently restarting when the first
  forward close falls out of that window, the lab keeps a first-seen archive of
  closed live bars under `data/strategy_lab/bars/` (`BTC_4h.jsonl`,
  `ETH_4h.jsonl`, `BTC_1d.jsonl`, `ETH_1d.jsonl`). It is seeded with the warmup
  available on the first valid fresh-feed run, appended only with later closed
  bars (first-seen values win on any revision), written only after the fresh
  feed passes freshness and the replay succeeds, and used only for deterministic
  replay. It is not a trading input on its own and stale/failed runs never
  modify it.
- Five independent accounts, each starting flat at **$10,000**:
  1. `DONCHIAN_4H`
  2. `PULLBACK_TREND`
  3. `FAILED_BREAKOUT_REVERSAL`
  4. `SQUEEZE_BREAKOUT`
  5. `RANGE_FADE`
- Each account processes the same forward closes and runs only its own sleeve.
  There is no chooser score, no `MIN_SCORE` threshold, no cross-sleeve ranking,
  no fallback from one sleeve to another, and no shared positions or capital
  between accounts.

## 4. Frozen sleeve rules

No production strategy file is changed. Each lab sleeve calls the existing
frozen strategy implementation directly. The only difference from production is
that the chooser/ranking layer is absent: a sleeve's own detector and gates are
the complete entry rule for its diagnostic account.

| Sleeve | Entry detector / gates | Exit rules | Version label |
|---|---|---|---|
| `DONCHIAN_4H` | 4H Donchian 20-bar breakout / 10-bar exit (`stratA` via `makeDonchianWithGate`, native 4H SMA200 filter) plus the dual daily gate (`buildDailyGate`) | Opposite 10-bar 4H channel; disaster stop and max-hold from the account engine | `donchian-4h@2026-12-07-v1` |
| `PULLBACK_TREND` | `pullbackTrendStrat` in `scripts/v2_pullback.js` plus the dual daily gate | Opposite 10-bar channel, disaster stop, max-hold | `pullback-trend@2026-12-07-v1` |
| `FAILED_BREAKOUT_REVERSAL` | `failedBreakoutStrat` in `scripts/v2_failedbreakout.js` plus the dual daily gate and native 4H SMA200 filter | Close back beyond the frozen failed-breakout level; disaster stop and max-hold | `failed-breakout-reversal@683dd1b` |
| `SQUEEZE_BREAKOUT` | `squeezeBreakoutStrat` in `scripts/v2_squeeze.js` (no daily gate) | Opposite 10-bar channel, disaster stop, max-hold | `squeeze-breakout@2026-12-07-v1` |
| `RANGE_FADE` | `rangeFadeStrat` in `scripts/v2_rangefade.js` (no daily gate) | Close reaches midpoint of the prior 50-bar range; disaster stop and max-hold | `range-fade@2026-12-07-v1` |

The dual daily gate is the same branch order as `buildDailyGate` in
`scripts/v2_chooser_strat.js`: long allowed above daily SMA50, short below daily
SMA200, both in the band between them. All detectors are closed-bar only and
read only bars up to and including the decision bar.

## 5. Execution, costs and sizing (same for every sleeve account)

- Fill convention: signal on the close of bar `i`; fill at bar `i+1` open.
- Strategy exits are evaluated on bar closes and fill at the next bar open.
- Disaster stop: 2.5 x ATR14 from the fill; intrabar stop at the worse of the
  next bar open or the stop price; checked on the entry bar as well.
- Costs (same as existing paper futures accounts):
  - fee: **0.05% per side** (`feeSide = 0.0005`),
  - slippage: **0.02% per side** (`slipSide = 0.0002`),
  - funding drag: **0.03% per day** on entry notional (`fundingDay = 0.0003`).
- Risk per position: **0.75%** of account equity at risk (`RISK_FRAC = 0.0075`),
  using the account's equity at the start of the bar as `runPortfolio` does.
- Maximum open positions per sleeve account: **2** (one per symbol).
- Total open risk cap: **1.5%** of equity.
- Per-position notional cap: **60%** of equity; no leverage.
- Maximum hold: **360** closed 4H bars, then exit at the next open if still open.
- Shorts are allowed.
- All sleeves start flat with no pending entries at the first eligible close.

## 6. What is logged

Each sleeve account has its own files under
`data/strategy_lab/accounts/<key>/`:

| File | Contents |
|---|---|
| `state.json` | Account metadata, frozen start/version/costs, `processedCloses`, every evaluated symbol-bar observation (`decisions`), closed trades, open positions, pending entries, blocked setups with hypothetical outcomes, execution/statistics summary, merge quality and last failure. |
| `signals.jsonl` | Every **fired** signal for that sleeve: actual executable signals and shadow blocked signals, with direction, decision time, status, fill status and outcome (actual trade result when filled, or hypothetical result when blocked). |
| `blocked_setups.jsonl` | Every fired eligible setup that could not execute because that sleeve account already held a position in the same symbol (or, if it ever occurs, was rejected by the portfolio at fill). Each row clearly says hypothetical/not executed and carries the hypothetical outcome. |
| `fills.jsonl` | Every actual execution fill: entry and exit legs with time, price, quantity, allocated fee and funding. Pending signals are not fills. |
| `trades.jsonl` | Every closed actual trade with signal attribution, fees, funding, gross/net P&L, R multiple, MFE/MAE, exit reason and WIN/LOSS outcome. |
| `runs.jsonl` | Append-only run log: status, counts added, duplicate/conflict merge details, data/failure flags. |

Global lab files live alongside the account directories:
`start.json` (immutable registration), `lab.json` (machine-readable summary),
`report.md` (human-readable summary), `runs.jsonl` (lab-level run and failure
log), and `bars/` (the first-seen closed-bar archive described in §3).

The account-level `blocked_setups` are derived from shadow evaluations of the
same frozen sleeve detector on bars where the account holds that symbol. The
shadow detector runs on every forward bar regardless of account position with
its own duplicate-suppression state; it never queues a fill and never affects
the executable account. For ordinary detectors the shadow result is identical
to the actual detector; for the failed-breakout duplicate tracker the shadow
stream is logged as the hypothetical all-signal stream and the actual frozen
strategy remains authoritative for fills.

### Hypothetical outcomes for blocked setups

Each blocked setup is simulated forward from the **same next-bar open** with the
same direction, sleeve exit rule, cost schedule, 2.5 x ATR stop, 360-bar
max-hold and 0.75%-of-current-account-equity sizing (capped at 60% notional),
using the account's realized equity available at the start of the fill bar as
`runPortfolio` does.
It is recorded as `OPEN`/`PENDING_NEXT_OPEN` until its exit or data end is
known, and as `CLOSED` with net `rMultiple`, `pnlUsd`, `exitReason` and dates
once closed. These numbers are **prefixed/flagged hypothetical** and are
excluded from the account's execution, fills, trades and equity curve. They
answer "what would this blocked setup have done in isolation?" not "what did
the account earn?"

### Derived account state and the global summary

`data/strategy_lab/lab.json` and `data/strategy_lab/report.md` aggregate the
five separate accounts for inspection: per-sleeve signal counts, blocked
counts, fills, closed trades, expectancy, realized/MTM P&L, drawdown, sample
status, day-rate coverage (all fired signals and executable-only separately),
blocked hypothetical outcome counts, and data-quality counts. A diagnostic
union of days with any sleeve signal may be shown and is explicitly labelled as
**not** a combined portfolio or an allocation recommendation.

## 7. Review checkpoints and decision rules

Calendar checkpoints derived from the frozen first eligible close
(**2026-12-29T16:00:00.000Z**):

| Checkpoint | Date (UTC) | Purpose |
|---|---|---|
| Observation review | **2027-03-29T16:00:00.000Z** (3 months) | Process, data quality, signal counts and log integrity only; no performance verdict and no rule changes. |
| Primary review | **2027-06-29T16:00:00.000Z** (6 months) | Per-sleeve descriptive performance and observation counts. |
| Final review | **2027-12-29T16:00:00.000Z** (12 months) | Final review of the frozen lab experiment. |

Additional sample-size labels are descriptive only: `insufficient` below 10
closed trades, `building` from 10 to 29, `usable` from 30. These labels do not
create new stopping dates and no sleeve is promoted or retuned at a checkpoint.
If standard sleeves still produce too few observations, any accelerated
research arm must be separately registered, clearly labelled, and given its
own isolated state; it is not added automatically.

## 8. Data quality and failure handling

- Decisions are made only on closed bars from the live feed. A stale, gapped or
  malformed feed is a data failure (`STALE_DATA`, exit code 2), not a market
  no-signal observation. It records a failure event and leaves decisions, trades
  and account state unchanged.
- Other run errors are `FAILED`, tracked separately from market no-signal
  observations, also without advancing decisions.
- Day-rate/dry-spell metrics use only complete UTC days where both symbols have
  all six 4H closes with OK observations; missing/incomplete days are reported
  separately and never counted as dry/no-signal days.
- The verifier (`node scripts/strategy_lab.js --verify`) checks start
  immutability, per-account identity, forward-only timestamps, unique keys,
  observation/processed-close consistency, trade/open/pending attribution,
  signal/blocked/fill/trade log reconciliation, cross-sleeve matched closes,
  bar-archive integrity, and report totals. The unattended workflow discards
  partial lab writes on a failure or verification error.

## 9. File map and commands

- Runner: `scripts/strategy_lab.js`
- Read-only website exporter: `scripts/strategy_lab_export_widget.js`
  (reads only verified lab output; writes `web/data/strategy_lab.json`; never
  changes production v3, v4, or any lab state; optional and fail-safe in the
  workflow, keeping the last published widget if it fails)
- Tests: `test/strategy_lab.test.mjs`, `test/strategy_lab_export_widget.test.mjs`
- State/registration/logs: `data/strategy_lab/` (accounts under `accounts/`,
  first-seen closed bars under `bars/`)
- Dashboard widget: `web/index.html` (`#strategyLabWidget`) and
  `web/styles.css`; labeled diagnostic paper only, not live trading
- Commands:
  - `node scripts/strategy_lab.js --init` — register the prospective start and empty
    five-account state (start is the first 4H close strictly after registration);
  - `node scripts/strategy_lab.js` — advance all five accounts and refresh logs
    and the lab report;
  - `node scripts/strategy_lab.js --summary` — print the latest lab summary;
  - `node scripts/strategy_lab.js --verify` — reconcile all accounts/logs;
  - `node scripts/strategy_lab_export_widget.js` — publish the verified
    read-only widget payload to `web/data/strategy_lab.json`;
  - `node scripts/strategy_lab.js --now <ISO>` — deterministic replay/test clock.

## 10. Registration statement

This document, the runner, the initial empty states and the start record are
committed before the first eligible forward close
(2026-12-29T16:00:00.000Z). The start record is treated as immutable once
registered: the runner derives the first eligible close as the first 4H close
strictly after `registeredAt` and the verifier rejects a start record that
skips that close, has a mismatched bar open, or has inconsistent checkpoints.
Any later rule or schedule change requires a new experiment registration.

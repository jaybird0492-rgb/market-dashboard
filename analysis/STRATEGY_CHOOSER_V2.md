# Strategy Chooser v2 — scored regimes + pullback in trend

Status: **paper only, experimental, unvalidated.** This document is the
pre-registration for chooser scoring v2, the `PULLBACK_TREND` strategy, and the
standalone `SQUEEZE_BREAKOUT` and `RANGE_FADE` paper accounts, written
**2026-12-07 before any v2 forward result existed**. Do not retune these rules
on forward results.

Supersedes the v1 choice layer in `analysis/STRATEGY_CHOOSER.md`. The v1 binary
rules and their forward decision log are kept for audit; they are not rewritten.

> **v3:** `analysis/STRATEGY_CHOOSER_V3.md` registers the chooser
> `chooser@2026-12-07-v3`, scoring `chooser-scoring@2026-12-07-v2`, and the
> scoring components for the squeeze and range-fade sleeves described below.
> This document remains the v2 pre-registration record.

- Scoring version: **`chooser-scoring@2026-12-07-v1`** (v2), **`chooser-scoring@2026-12-07-v2`** in v3
- Chooser version: **`chooser@2026-12-07-v2`** → v3 **`chooser@2026-12-07-v3`**
- v1 chooser version (archived): `chooser@2026-11-29-v1`
- Pullback version: **`pullback-trend@2026-12-07-v1`**
- Squeeze version: **`squeeze-breakout@2026-12-07-v1`** (standalone, now scored in
  v3 via `chooser@2026-12-07-v3`).
- Range-fade version: **`range-fade@2026-12-07-v1`** (standalone, now scored in
  v3 via `chooser@2026-12-07-v3`).
- Forward start (unchanged account): **2026-11-29T00:00:00Z** (first 4H bar
  evaluated; decision at its 04:00Z close)
- Scoring pre-registration: **2026-12-07**, before any v2 forward decision

Code:

- `scripts/v2_chooser.js` — pure context snapshot; owns `CHOOSER_VERSION` and
  the frozen v1 `RULES`.
- `scripts/v2_scores.js` — pure 0–100 scoring and scored selection.
- `scripts/v2_pullback.js` — closed-bar pullback entry/exit detectors.
- `scripts/v2_chooser_strat.js` — strategy wiring.
- `scripts/v2_market_first.js` — decision-before-entry wrapper.
- `scripts/v2_chooser_paper.js` — scored paper runner + exporter.
- `scripts/v2_paper_pullback.js` — standalone pullback forward account.
- `scripts/v2_squeeze.js` — closed-bar squeeze entry/exit detectors.
- `scripts/v2_paper_squeeze.js` — standalone squeeze forward account (not yet
  selectable).
- `scripts/v2_rangefade.js` — closed-bar range-fade entry/exit detectors.
- `scripts/v2_paper_rangefade.js` — standalone range-fade forward account (not
  yet selectable).

## 1. Why scoring replaces binary gates

The v1 chooser was a set of binary gates. A regime either matched every
threshold or produced `NO_TRADE`, so a slightly-missed trend was treated the
same as dead chop. v2 scores every selectable strategy on the **same closed
market context** and selects the highest score if it clears a minimum. The
context is still built without any setup or entry fact.

A score only makes a strategy **eligible**. It never creates a trade: the chosen
strategy's own entry rule still has to fire, and there is no fallback.

## 2. Context (unchanged inputs, one addition)

The v2 context is the v1 context plus the 4H SMA20 distance
(`closeOverSma20Pct`), which the pullback score needs:

- 4H close, SMA200, SMA200 change over 24 bars (`sma200Slope24Pct`);
- 4H ATR14 as a fraction of price (`atrPct`) and its 100-bar percentile rank
  (`atrRank100`);
- prior 20-bar range (`range20Pct`) and
  `directionality20 = |20-bar return| / range20Pct`;
- 4H SMA20 and `closeOverSma20Pct`;
- daily close vs daily SMA200, daily SMA50 vs daily SMA200, using only daily
  bars that had closed by the decision time;
- freshness and sufficiency, unchanged.

All measures use only bars that had closed by the decision time. The forming 4H
bar is dropped.

## 3. Score components (0–100 each strategy)

Every score is an integer 0–100. Component values are rounded to one decimal and
published in `scoreDetails` so a score can be audited back to its parts.

The four trend signs are:

1. daily close vs daily SMA200;
2. daily SMA50 vs daily SMA200;
3. 4H SMA200 slope over 24 bars;
4. 4H close vs 4H SMA200.

`trendAgreement` is 4 when all four agree, 3 when a 3–1 majority agrees, 2
when the split is 2–2, and 0 when a sign is zero. `trendDirection` is the
majority sign, and is 0 unless agreement is at least 3.

### `DONCHIAN_4H` — trend breakout

| Component | Max | Rule |
|---|---:|---|
| alignment | 55 | `55 × trendAgreement / 4` |
| slope | 15 | linear ramp of `|sma200Slope24Pct|` from 0.15% to 2.0% |
| directionality | 15 | linear ramp of `directionality20` from 0.35 to 0.60 |
| dailyDistance | 10 | linear ramp of `|dailyCloseOverSma200Pct|` from 2% to 5% |
| volatility | 5 | `atrPct` in 0.6%–6%, `atrRank100` in 0.15–0.85, soft shoulders |

Score is 0 when `trendDirection` is 0. The strategy still needs its own
Donchian 20/10 breakout, dual daily gate, and native 4H SMA200 filter.

### `PULLBACK_TREND` — continuation after a pullback

| Component | Max | Rule |
|---|---:|---|
| alignment | 30 | `30 × trendAgreement / 4` |
| proximityToSma20 | 30 | 30 at `|closeOverSma20Pct| ≤ 0.2%`, falling to 0 at 3% |
| trendIntegrity | 15 | 15 near the 4H SMA200, falling to 0 at 12% away |
| volatility | 25 | `atrPct` in 0.6%–5%, `atrRank100` in 0.10–0.85, soft shoulders |

Score is 0 when `trendDirection` is 0. The strategy still needs its own pullback
setup (section 4).

### `FAILED_BREAKOUT_REVERSAL` — range / mean reversion

| Component | Max | Rule |
|---|---:|---|
| nonTrend | 25 | 25 when `trendAgreement < 3` |
| flatSlope | 20 | 20 at `|sma200Slope24Pct| ≤ 0.2%`, falling to 0 at 1.2% |
| lowDirectionality | 20 | 20 at `directionality20 ≤ 0.15`, falling to 0 at 0.45 |
| nearMean | 20 | 20 within 1% of the 4H SMA200, falling to 0 at 6% |
| volatility | 15 | `atrPct` in 0.8%–6%, `atrRank100` in 0.05–0.85, soft shoulders |

Score is 0 when `trendAgreement ≥ 3`. A range score in a trending context is a
false match, so it cannot outrank a trend strategy on the same bar. The strategy
still needs its own failed-breakout pattern and daily gate.

## 4. Pullback in trend — frozen entry and exit

Long rules (short is the exact mirror):

1. **Trend intact:** the 4H close is above the 4H SMA200.
2. **Pullback touch:** within the last 8 closed bars, some bar's low reached
   within 0.4% of its own 4H SMA20 while that bar still closed above SMA200.
3. **Reclaim:** the previous close was at or below its SMA20 and the current
   close is above its SMA20.
4. **Rejection candle:** bullish body, lower wick at least 35% of the bar range,
   and the close in the top half of the range.
5. **Not chasing:** the current close is within 2.0 × ATR14 of the pullback low.
6. **Daily gate:** the same closed-daily gate the Donchian layer uses (long
   allowed above daily SMA50, short below daily SMA200, both sides in the band).

Stop and exits are not changed by this strategy:

- the engine's existing stop is 2.5 × ATR14 (the pullback rule keeps the close
  within 2.0 × ATR14 of the extreme, so the stop sits beyond the pullback
  extreme);
- the strategy's own exit is a close through the **opposite 10-bar channel**
  (long closes below the prior 10-bar low, short above the prior 10-bar high);
- the engine's disaster stop and 360-bar max hold still apply.

## 5. Selection

- Compute all five scores from the same context (v3): `DONCHIAN_4H`,
  `PULLBACK_TREND`, `FAILED_BREAKOUT_REVERSAL`, `SQUEEZE_BREAKOUT`, and
  `RANGE_FADE`. See `analysis/STRATEGY_CHOOSER_V3.md` for the frozen components
  of the two new sleeves.
- Rank by score; exact ties break deterministically in this order:
  `DONCHIAN_4H`, `PULLBACK_TREND`, `FAILED_BREAKOUT_REVERSAL`.
- Select the top strategy only if its score is **at least 65** (the default
  `MIN_SCORE`). Otherwise publish `NO_TRADE` with reason code
  `BELOW_THRESHOLD`.
- Publish every score, the chosen score, the minimum, and whether the top two
  are within 5 points (`nearTie`) with the runner-up.
- Stale or insufficient context is still a data state (`STALE_CONTEXT` /
  `INSUFFICIENT_CONTEXT`), not a market `NO_TRADE`.
- The chosen strategy's own entry detector still decides. A selected strategy
  may return `NO_SIGNAL`; there is no fallback.

## 6. Accounts and isolation

- The chooser account remains one shared BTC+ETH paper account, $10,000 start,
  0.75% risk per trade, max 2 positions, 1.5% total open risk, 60% notional cap,
  360-bar max hold, and the existing futures costs.
- Fill modelling, risk sizing, and the one-position-per-symbol rule are
  unchanged.
- Scoring v2 is a rule change, not a silent rewrite. The account keeps its
  original 2026-11-29 start and continuous equity, but the v1 decision log is
  archived under `supersededDecisionLog` in the state file and is not rewritten.
  The published decision log starts fresh for `chooser@2026-12-07-v2`. In v3
  (`chooser@2026-12-07-v3`) the log starts fresh for the v3 version; the v2 log
  is archived under `supersededDecisionLog`.
- `PULLBACK_TREND` has a separate standalone paper account
  (`scripts/v2_paper_pullback.js`) writing only
  `data/v2/paper_pullback_state.json` and
  `data/v2/paper_pullback_runs.jsonl`. It does not write `web/data`.
- `SQUEEZE_BREAKOUT` has a separate standalone paper account
  (`scripts/v2_paper_squeeze.js`) writing only
  `data/v2/paper_squeeze_state.json` and
  `data/v2/paper_squeeze_runs.jsonl`. It does not write `web/data`.
- `RANGE_FADE` has a separate standalone paper account
  (`scripts/v2_paper_rangefade.js`) writing only
  `data/v2/paper_rangefade_state.json` and
  `data/v2/paper_rangefade_runs.jsonl`. It does not write `web/data`.
- Disabling scoring (`scoring: false`) restores the v1 binary chooser and the
  old replay. The regression test pins that replay.

## 7. Standalone pre-registration: volatility-squeeze breakout (2026-12-07)

Frozen before the first forward trade. The strategy was **not selectable** by the
chooser yet; it must build its own forward record first. (It has since built one
as a standalone account and is now selectable in v3; see the v3 doc.)

- Version: `squeeze-breakout@2026-12-07-v1`.
- Timeframe: closed 4H bars, BTC and ETH, one shared paper account.
- Compression, for each of the 6 closed bars before the breakout:
  - ATR14% (`ATR14 / close`) at or below 80% of its mean over the previous 50
    closed bars;
  - 20-bar bandwidth (`(prior 20-bar high - low) / close`) at or below 80% of
    its mean over the previous 50 closed bars.
- Breakout: the latest closed bar closes above the prior 10-bar high (long) or
  below the prior 10-bar low (short).
- No trend filter and no daily gate in v1. The squeeze itself defines the setup.
- Exit: close through the opposite 10-bar channel (trailing channel), or the
  runner's 180-bar time exit.
- Stop and sizing are the engine's unchanged rules: 2.5 x ATR14 stop (inside the
  1.5-2.5 x ATR14 spec), 0.75% risk/trade, max 2 positions, futures costs.
- Review at 30 closed trades; continue only if net R > 0 and ex-top-3 avg R > 0.
  No retuning on forward data.

## 8. Standalone pre-registration: range fade (2026-12-07)

Frozen before the first forward trade. The strategy was **not selectable** by the
chooser yet; it must build its own forward record first. (It has since built one
as a standalone account and is now selectable in v3; see the v3 doc.)

- Version: `range-fade@2026-12-07-v1`.
- Timeframe: closed 4H bars, BTC and ETH, one shared paper account.
- Weak trend: `|SMA50 - SMA200| / SMA200 <= 1.5%` and
  `|close - SMA200| / SMA200 <= 5.0%`.
- Range: the prior 50 closed bars (inside the 40-60 bar spec).
- Edge: the close is within 15% of the range width of the low edge (long) or
  the high edge (short), and still inside the range. A close outside the range
  is a breakout, not a fade.
- Rejection candle: bullish body with a lower wick >= 35% of the bar range and a
  close in the top half (long); exact mirror for short.
- Stop fit: the range extreme is within 2.0 x ATR14 of the close. The engine's
  unchanged 2.5 x ATR14 stop then sits beyond the range extreme.
- Exit: close reaches the midpoint of the current prior 50-bar range, or the
  runner's 120-bar time exit.
- Stop and sizing are the engine's unchanged rules: 2.5 x ATR14 stop, 0.75%
  risk/trade, max 2 positions, futures costs.
- Review at 30 closed trades; continue only if net R > 0 and ex-top-3 avg R > 0.
  No retuning on forward data.

## 9. What is deliberately not enabled yet

Volatility-squeeze breakout and range fade were implemented as standalone paper
accounts and are now selectable in v3 (`chooser@2026-12-07-v3`). Before enabling,
each required a new pre-registered scoring component and a new decision-log version
to be frozen; that pre-registration is recorded in
`analysis/STRATEGY_CHOOSER_V3.md`. They must still build forward records before
their results are judged.

## 10. Verification

```bash
node --test test/v2_scores.test.mjs
node --test test/v2_squeeze.test.mjs
node --test test/v2_rangefade.test.mjs
node --test test/v2_chooser.test.mjs
node --test test/observation_split.test.mjs
node --test test/*.mjs
node scripts/v2_chooser_paper.js --verify
node scripts/v2_paper_pullback.js --check
node scripts/v2_paper_squeeze.js --check
node scripts/v2_paper_rangefade.js --check
```

The scoring tests pin score bounds and component sums, regime exclusivity,
threshold selection, near-tie publication, the data-state distinction, the
pullback long/short/mirror/rejection/gate/exit rules, and that a high score does
not create an entry. The squeeze tests pin the compression gate, the breakout,
the closed-bar boundary, the mirror, and the channel exit. The range-fade tests
pin the weak-trend gate, the edge, the rejection candle, the breakout
exclusion, the stop fit, the mirror, and the midpoint exit. The observation-split
test pins the unchanged binary replay when scoring is disabled.

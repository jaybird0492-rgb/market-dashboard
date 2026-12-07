# Strategy Chooser v3 — scored regimes, five strategies (paper only)

Status: **paper only, experimental, unvalidated.** This document is the
pre-registration for chooser scoring v2 plus the addition of the
volatility-squeeze breakout and range-fade sleeves, written **2026-12-07 before
any v3 forward decision existed**. Do not retune these rules on forward results.

Supersedes `analysis/STRATEGY_CHOOSER_V2.md` (v2 scoring + pullback). The v2
scoring layer and v2 decision log are kept for audit; the v2 chooser version
stays archived.

- Chooser version: **`chooser@2026-12-07-v3`**
- Scoring version: **`chooser-scoring@2026-12-07-v2`**
- Pullback version: **`pullback-trend@2026-12-07-v1`**
- Squeeze version: **`squeeze-breakout@2026-12-07-v1`** (standalone, now scored)
- Range-fade version: **`range-fade@2026-12-07-v1`** (standalone, now scored)
- Chooser account start (unchanged): **2026-11-29T00:00:00Z**
- Scoring pre-registration: **2026-12-07** (scoring v2), scoring v3 components
  registered **2026-12-07**, before any v3 forward decision

Code:

- `scripts/v2_chooser.js` — pure context snapshot; owns `CHOOSER_VERSION` and
  the frozen chooser rules.
- `scripts/v2_scores.js` — pure 0–100 scoring, enable/disable config, scored
  selection.
- `scripts/v2_pullback.js` — closed-bar pullback entry/exit detectors.
- `scripts/v2_squeeze.js` — closed-bar squeeze entry/exit detectors.
- `scripts/v2_rangefade.js` — closed-bar range-fade entry/exit detectors.
- `scripts/v2_chooser_strat.js` — strategy wiring.
- `scripts/v2_market_first.js` — decision-before-entry wrapper.
- `scripts/v2_chooser_paper.js` — scored paper runner + exporter; supports
  `--disable`, `--enable`, `--only`, and `--enable-all` for the sleeve config.

## 1. Why v3 adds the two new sleeves

The v2 scoring layer scored three strategies from the same context. The two new
sleeves existed as standalone paper accounts but were not scored, so a compression
or range-edge regime could never be selected even when it was the best-conditioned
regime. v3 gives them pre-registered scoring components and puts all five into the
same selection machinery.

## 2. Frozen selection rule (v3)

- Score every enabled selectable strategy 0–100 from the same closed-bar context.
- Pick the highest score only if it is at or above the threshold (`minScore`).
  Default **65**, configurable (`--min-score`, `MIN_SCORE`).
- Publish all scores, per-strategy components, the chosen strategy, the chosen
  score, the threshold, and any near-tie runner-up on every bar.
- Near-tie band: **5** points (top score minus runner-up).
- Deterministic tie-break priority:
  `DONCHIAN_4H` → `PULLBACK_TREND` → `FAILED_BREAKOUT_REVERSAL` →
  `SQUEEZE_BREAKOUT` → `RANGE_FADE`.
- A score only makes a strategy eligible; the chosen strategy's own entry rules
  must still fire. No fallback.

## 3. Frozen scoring components (v3)

All scores are integers 0–100; components are rounded to one decimal and must sum
to the score within rounding.

### DONCHIAN_4H (scoring v2, unchanged in v3)
55 alignment + 15 slope + 15 directionality + 10 daily distance + 5 volatility.

### PULLBACK_TREND (scoring v2, unchanged in v3)
30 alignment + 30 proximity to SMA20 + 15 trend integrity + 25 volatility.

### FAILED_BREAKOUT_REVERSAL (scoring v2, unchanged in v3)
25 non-trend + 20 flat slope + 20 low directionality + 20 near mean + 15 volatility.

### SQUEEZE_BREAKOUT (new in v3)
55 compression + 25 tight bandwidth + 20 low directionality = 100.

- Hard gate: context ATR rank above **0.75** (expanding volatility) scores **0**.
- Compression: `55 × (1 − ramp(atrRank100, 0.15, 0.60))`.
- Tight bandwidth: `25 × (1 − ramp(range20Pct / atrPct, 4, 12))`, where
  `range20Pct / atrPct` is the 20-bar range in ATR units. ≤ 4 is tight,
  ≥ 12 is loose.
- Low directionality: `20 × (1 − ramp(directionality20, 0.15, 0.55))`.

### RANGE_FADE (new in v3)
30 non-trend + 20 flat slope + 30 near edge + 10 near mean + 10 volatility = 100.

- Hard gate: an aligned trend (`trendAgreement >= 3`) scores **0** (same as the
  reversal sleeve).
- Non-trend: **30**.
- Flat slope: `20 × (1 − ramp(|sma200Slope24Pct|, 0.002, 0.012))`.
- Near edge: `30 × (1 − ramp(edgeProximity20, 0.10, 0.40))`, where
  `edgeProximity20` is the smaller of the long/short distance from the current
  close to the 20-bar range high/low, divided by the 20-bar range. Near edge
  means the close is close to the range edge; mid-range means far.
- Near mean: `10 × (1 − ramp(|closeOverSma200Pct|, 0.01, 0.06))`.
- Volatility: `10 × band(atrPct, 0.006, 0.06, 0.5) × band(atrRank100, 0.05, 0.85, 0.5)`.

## 4. Context additions (v3)

The closed-bar context now carries, for the range-fade score:

- `rangePos20` — where the close sits in the prior 20-bar range (0..1).
- `edgeProximity20` — distance to the nearer range edge, as a fraction of the
  20-bar range (0 at the edge, up to 0.5 at mid-range).

Both are derived from closed bars only, before the current bar's open, so there
is no lookahead.

## 5. Enable/disable config (v3)

- Defaults: all five strategies enabled.
- `scripts/v2_scores.js` exports `DEFAULT_ENABLED`, `normalizeEnabled`, and
  strategy-scoped `enabled` overrides on `scoreStrategies` / `selectScored`.
- The paper runner accepts:
  - `--enable-all` — force-enable everything;
  - `--disable=SQUEEZE_BREAKOUT,RANGE_FADE` — disable specific sleeves;
  - `--only=...` — keep only the listed sleeves.
- Disabling the two new sleeves must reproduce the v2 selection for any context
  (covered by a regression test).

## 6. Safety and isolation (unchanged)

- Closed-bar only; decision at completed 4H close, paper fill at next open.
- One position per asset; open trades keep the exit rules of the strategy that
  opened them.
- Separate paper accounts: chooser, Fixed 4H, Daily Core, plus the standalone
  pullback / squeeze / range-fade forward accounts.
- The chooser account keeps its original 2026-11-29 start and continuous equity;
  version changes archive the previous decision log instead of rewriting it.

## 7. Verification

```bash
node --test test/v2_scores.test.mjs
node --test test/v2_chooser.test.mjs
node --test test/v2_squeeze.test.mjs
node --test test/v2_rangefade.test.mjs
node --test test/observation_split.test.mjs
node --test test/*.mjs
node scripts/v2_chooser_paper.js --verify
```

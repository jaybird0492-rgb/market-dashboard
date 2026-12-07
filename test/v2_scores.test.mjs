// Tests for the v2 scored chooser and the pullback-in-trend strategy.
// Run: node --test test/v2_scores.test.mjs
//
// Pinned properties:
//   1. every score is an integer 0..100 and its components add back to it;
//   2. regime scores are exclusive: a trend context cannot be won by the
//      reversal sleeve and a chop context cannot be won by a trend strategy;
//   3. selection honours the minimum score, breaks exact ties deterministically,
//      and publishes near-ties;
//   4. a score only makes a strategy eligible — the chosen strategy's own entry
//      rule still decides, and no fallback runs;
//   5. the pullback detector is closed-bar, mirror-symmetric, and requires the
//      trend, the pullback touch, the reclaim, the rejection candle, and the
//      daily gate;
//   6. the pullback exit is the opposite short channel.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  MIN_SCORE,
  TIE_BAND,
  SCORING_VERSION,
  STRATEGIES,
  DEFAULT_ENABLED,
  normalizeEnabled,
  scoreStrategies,
  selectScored,
  trendAgreement,
  trendDirection,
  scoreDonchian,
  scorePullback,
  scoreReversal,
  scoreSqueeze,
  scoreRangeFade,
} = require('../scripts/v2_scores.js');
const { PULLBACK, pullbackSetupAt, pullbackTrendStrat } = require('../scripts/v2_pullback.js');
const { makeChooserStrat } = require('../scripts/v2_chooser_strat.js');
const { H4 } = require('../scripts/v2_chooser.js');

const T0 = Date.parse('2026-01-01T00:00:00Z');

// A context that clears every trend sign and is near its 4H short mean.
const TREND = {
  sufficient: true,
  freshness: { h4Stale: false, dailyStale: false, h4Bars: 300, dailyBars: 300 },
  close: 100,
  closeT: '2026-01-01T04:00:00.000Z',
  closeOverSma200Pct: 0.06,
  closeOverSma20Pct: 0.005,
  dailyCloseOverSma200Pct: 0.10,
  dailySma50OverSma200Pct: 0.05,
  sma200Slope24Pct: 0.02,
  directionality20: 0.70,
  atrRank100: 0.50,
  atrPct: 0.02,
  range20Pct: 0.08,
};

// No aligned trend, flat slope, low efficiency, near the 4H mean.
const CHOP = {
  ...TREND,
  closeOverSma200Pct: 0.01,
  closeOverSma20Pct: 0.001,
  dailyCloseOverSma200Pct: 0.005,
  dailySma50OverSma200Pct: 0.002,
  sma200Slope24Pct: 0.0,
  directionality20: 0.20,
};

// Trend context where the pullback score is within TIE_BAND of Donchian.
const NEAR_TIE = {
  ...TREND,
  closeOverSma200Pct: 0.001,
  closeOverSma20Pct: 0.0045,
  sma200Slope24Pct: 0.0096,
  directionality20: 0.83,
};

function componentSum(components) {
  return Object.values(components).reduce((a, b) => a + b, 0);
}

test('scores are integers 0..100 and components add back to the score', () => {
  const contexts = [TREND, CHOP, NEAR_TIE, { ...TREND, atrPct: 0.001 }, { ...TREND, atrPct: 0.2 }];
  for (const c of contexts) {
    const scored = scoreStrategies(c);
    assert.deepEqual(Object.keys(scored).sort(), [...STRATEGIES].sort());
    for (const name of STRATEGIES) {
      const s = scored[name];
      assert.ok(Number.isInteger(s.score), `${name} score must be an integer`);
      assert.ok(s.score >= 0 && s.score <= 100, `${name} score out of bounds: ${s.score}`);
      assert.ok(Math.abs(componentSum(s.components) - s.score) <= 1, `${name} components do not add up`);
    }
  }
  assert.equal(scoreStrategies({ sufficient: false }), null);
});

test('trend and range scores are mutually exclusive', () => {
  const trend = scoreStrategies(TREND);
  assert.ok(trend.DONCHIAN_4H.score > 0);
  assert.ok(trend.PULLBACK_TREND.score > 0);
  assert.equal(trend.FAILED_BREAKOUT_REVERSAL.score, 0);

  const chop = scoreStrategies(CHOP);
  assert.equal(chop.DONCHIAN_4H.score, 0);
  assert.equal(chop.PULLBACK_TREND.score, 0);
  assert.ok(chop.FAILED_BREAKOUT_REVERSAL.score > 0);

  assert.equal(trendAgreement(CHOP), 0);
  assert.equal(trendDirection(CHOP), 0);
  assert.equal(trendDirection(TREND), 1);
});

test('selection picks the highest score only when it clears the threshold', () => {
  const trend = selectScored(TREND);
  assert.equal(trend.outcome, 'SELECTED');
  assert.equal(trend.strategy, 'DONCHIAN_4H');
  assert.equal(trend.chosenScore, Math.max(...Object.values(trend.scores)));
  assert.ok(trend.chosenScore >= MIN_SCORE);

  const chop = selectScored(CHOP);
  assert.equal(chop.strategy, 'FAILED_BREAKOUT_REVERSAL');

  const blocked = selectScored(TREND, { minScore: 101 });
  assert.equal(blocked.strategy, 'NO_TRADE');
  assert.equal(blocked.reason_code, 'BELOW_THRESHOLD');
  assert.equal(blocked.scores.DONCHIAN_4H, trend.chosenScore);

  // Exactly at the threshold is enough; one point above is not.
  assert.equal(selectScored(TREND, { minScore: trend.chosenScore }).strategy, 'DONCHIAN_4H');
  assert.equal(selectScored(TREND, { minScore: trend.chosenScore + 1 }).strategy, 'NO_TRADE');
});

test('v3 scores all five selectable strategies; new sleeves have own components', () => {
  const scored = scoreStrategies(TREND);
  assert.deepEqual(Object.keys(scored).sort(), [...STRATEGIES].sort());
  for (const name of STRATEGIES) {
    const s = scored[name];
    assert.ok(Number.isInteger(s.score), `${name} score must be an integer`);
    assert.ok(s.score >= 0 && s.score <= 100, `${name} score out of bounds: ${s.score}`);
    assert.ok(Math.abs(Object.values(s.components).reduce((a, b) => a + b, 0) - s.score) <= 1, `${name} components do not add up`);
  }

  // The two new sleeves are scored, not hard-coded to zero, in their regimes.
  assert.ok(Number.isFinite(scored.SQUEEZE_BREAKOUT.score));
  assert.ok(Number.isFinite(scored.RANGE_FADE.score));
  assert.equal(scored.RANGE_FADE.score, 0, 'range fade is a chop/weak-trend sleeve and cannot score in a trend');

  // The squeeze score is driven by compression and tight bandwidth.
  const tight = scoreSqueeze({ ...TREND, atrRank100: 0.10, atrPct: 0.008, range20Pct: 0.005, directionality20: 0.10 });
  const loose = scoreSqueeze({ ...TREND, atrRank100: 0.50, atrPct: 0.02, range20Pct: 0.08, directionality20: 0.70 });
  assert.ok(tight.score > loose.score, 'the tighter the compression, the better the squeeze score');
  assert.equal(scoreSqueeze({ ...TREND, atrRank100: 0.80 }).score, 0, 'an expanding-volatility context is not a squeeze');
});

test('disabling the new sleeves restores the previous v2-style selection', () => {
  const disabled = selectScored(TREND, {
    enabled: { ...DEFAULT_ENABLED, SQUEEZE_BREAKOUT: false, RANGE_FADE: false },
  });
  assert.deepEqual(Object.keys(disabled.scores).sort(), ['DONCHIAN_4H', 'FAILED_BREAKOUT_REVERSAL', 'PULLBACK_TREND']);
  assert.equal(disabled.strategy, 'DONCHIAN_4H');
  assert.equal(disabled.scoringVersion, 'chooser-scoring@2026-12-07-v2');

  const onlyDonchian = selectScored(TREND, { enabled: { DONCHIAN_4H: true, PULLBACK_TREND: false, FAILED_BREAKOUT_REVERSAL: false, SQUEEZE_BREAKOUT: false, RANGE_FADE: false } });
  assert.deepEqual(Object.keys(onlyDonchian.scores), ['DONCHIAN_4H']);
  assert.equal(onlyDonchian.strategy, 'DONCHIAN_4H');
});

test('near ties are published without changing the deterministic winner', () => {
  const out = selectScored(NEAR_TIE);
  assert.equal(out.nearTie, true);
  assert.ok(out.runnerUp);
  assert.ok(out.chosenScore - out.runnerUp.score <= TIE_BAND);
  assert.notEqual(out.runnerUp.strategy, out.strategy);

  const first = selectScored(NEAR_TIE);
  const second = selectScored(NEAR_TIE);
  assert.deepEqual(first, second);
});

test('insufficient or stale context is a data state, not a market no-trade', () => {
  const insufficient = selectScored({ sufficient: false, freshness: { h4Stale: false, dailyStale: false } });
  assert.equal(insufficient.reason_code, 'INSUFFICIENT_CONTEXT');
  assert.equal(insufficient.scores, null);

  const stale = selectScored({ sufficient: false, freshness: { h4Stale: true, dailyStale: false } });
  assert.equal(stale.reason_code, 'STALE_CONTEXT');
});

// --- Pullback detector -----------------------------------------------------

function mkInd(n, { ma = 100, slow = 90, atr = 2 } = {}) {
  return {
    sma20: new Array(n).fill(ma),
    sma50: new Array(n).fill(ma),
    sma200: new Array(n).fill(slow),
    atr: new Array(n).fill(atr),
  };
}

function flatBars(n, { open = 100.5, high = 102, low = 100.6, close = 100.5 } = {}) {
  return Array.from({ length: n }, (_, i) => ({ t: T0 + i * H4, open, high, low, close }));
}

function longSetupBars() {
  const bars = flatBars(12);
  bars[9] = { t: T0 + 9 * H4, open: 100, high: 101, low: 99, close: 99.5 };
  bars[10] = { t: T0 + 10 * H4, open: 99, high: 101.5, low: 97.5, close: 101 };
  return bars;
}

function shortSetupBars() {
  const bars = flatBars(12, { open: 100, high: 100, low: 98, close: 99.5 });
  bars[9] = { t: T0 + 9 * H4, open: 100.5, high: 101, low: 99.5, close: 100.5 };
  bars[10] = { t: T0 + 10 * H4, open: 101, high: 102.5, low: 99, close: 99.5 };
  return bars;
}

test('pullback detects a long reclaim with a rejection wick', () => {
  const bars = longSetupBars();
  const setup = pullbackSetupAt(bars, mkInd(bars.length), 10);
  assert.ok(setup);
  assert.equal(setup.dir, 1);
  assert.equal(setup.extreme, 97.5);
  assert.ok(setup.touchAt !== null);

  // Closed-bar discipline: the detector sees only bars up to i.
  const truncated = bars.slice(0, 11);
  assert.deepEqual(pullbackSetupAt(truncated, mkInd(truncated.length), 10), setup);
  // A forming/future bar cannot create the setup.
  assert.equal(pullbackSetupAt(bars, mkInd(bars.length), 9), null);
});

test('pullback detects the exact short mirror', () => {
  const bars = shortSetupBars();
  const setup = pullbackSetupAt(bars, mkInd(bars.length, { slow: 110 }), 10);
  assert.ok(setup);
  assert.equal(setup.dir, -1);
  assert.equal(setup.extreme, 102.5);
});

test('pullback rejects a weak rejection candle, a broken trend, and the daily gate', () => {
  const noWick = longSetupBars();
  noWick[10] = { ...noWick[10], open: 100.9, high: 101.5, low: 100.8, close: 101.1 };
  assert.equal(pullbackSetupAt(noWick, mkInd(noWick.length), 10), null);

  const brokenTrend = longSetupBars();
  assert.equal(pullbackSetupAt(brokenTrend, mkInd(brokenTrend.length, { slow: 102 }), 10), null);

  const bars = longSetupBars();
  const ind = mkInd(bars.length);
  const blocked = pullbackTrendStrat(bars, ind, () => ({ long: false, short: false }));
  assert.equal(blocked.entryDir(10), 0);
  assert.equal(blocked.lastSetup().blockedBy, 'DAILY_GATE');

  const allowed = pullbackTrendStrat(bars, ind, () => ({ long: true, short: true }));
  assert.equal(allowed.entryDir(10), 1);
});

test('pullback exits on the opposite short channel only', () => {
  const bars = longSetupBars();
  bars.push({ t: T0 + 12 * H4, open: 100, high: 100, low: 97, close: 97.0 });
  const ind = mkInd(bars.length);
  const long = pullbackTrendStrat(bars, ind, () => ({ long: true, short: true }));
  assert.equal(long.exitHit(12, { dir: 1 }), true);
  assert.equal(long.exitHit(12, { dir: -1 }), false);

  const shortBars = shortSetupBars();
  shortBars.push({ t: T0 + 12 * H4, open: 100, high: 103, low: 100, close: 103 });
  const short = pullbackTrendStrat(shortBars, mkInd(shortBars.length, { slow: 110 }), () => ({ long: true, short: true }));
  assert.equal(short.exitHit(12, { dir: -1 }), true);
  assert.equal(short.exitHit(12, { dir: 1 }), false);
});

// --- Selection does not create an entry ------------------------------------

function spy(id, calls, dir = 0) {
  return {
    warmup: 24,
    entryDir(i) {
      calls.push({ id, i });
      return dir;
    },
    exitHit() { return false; },
  };
}

test('a high score only makes a strategy eligible; its own entry rule still decides', () => {
  const bars = Array.from({ length: 240 }, (_, i) => ({
    t: T0 + i * H4, open: 100, high: 101, low: 99, close: 100,
  }));
  const ind = { sma20: [], sma50: [], sma200: [], atr: [] };
  const calls = { don: [], pull: [], rev: [] };
  const fireIndex = bars.length - 1;

  const strat = makeChooserStrat('BTC', bars, ind, {
    dailyBars: [],
    scoring: true,
    buildContext: () => TREND,
    makeDonchian: () => spy('DONCHIAN_4H', calls.don, 0),
    makePullback: () => spy('PULLBACK_TREND', calls.pull, 0),
    makeReversal: () => spy('FAILED_BREAKOUT_REVERSAL', calls.rev, 0),
  });

  // The scored context selects Donchian, but its detector returns 0.
  assert.equal(strat.entryDir(fireIndex), 0);
  const rec = strat.lastDecision();
  assert.equal(rec.strategy, 'DONCHIAN_4H');
  assert.equal(rec.entryResult, 'NO_SIGNAL');
  assert.equal(rec.scoringVersion, 'chooser-scoring@2026-12-07-v2');
  assert.ok(rec.scores);
  assert.equal(rec.chosenScore, rec.scores.DONCHIAN_4H);
  assert.equal(calls.don.length, 1);
  assert.equal(calls.pull.length, 0, 'unchosen pullback detector must not run');
  assert.equal(calls.rev.length, 0, 'unchosen reversal detector must not run');
});

test('the pullback strategy exposes the same frozen rule version', () => {
  assert.equal(PULLBACK.version, 'pullback-trend@2026-12-07-v1');
  assert.equal(PULLBACK.shortMa, 20);
  assert.equal(PULLBACK.exitChannel, 10);
});

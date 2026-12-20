// Tests for chooser v4-runner-up (paper only).
// Run: node --test test/v4_runner_up.test.mjs
//
// Covers the one rule change over frozen v3:
//   - fallback disabled is decision/trade/equity-identical to v3;
//   - top choice fires -> later candidates never checked;
//   - top NO_SIGNAL -> next eligible ranked strategy fires and owns the trade;
//   - no eligible candidate fires -> NO_SIGNAL, checked once, one queue max;
//   - below-threshold and hard-gated candidates are never checked;
//   - score ties keep the frozen priority order;
//   - held or pending positions block all runner-up checks;
//   - a fired entry ends fallback even if the portfolio rejects it;
//   - the detector that fired owns the trade's exit rules.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  RUNNER_UP_VERSION,
  V4_CHOOSER_VERSION,
  passesRegimeGate,
  eligibleCandidates,
  makeRunnerUpStrat,
} = require('../scripts/v4_runner_up_strat.js');
const { makeChooserStrat } = require('../scripts/v2_chooser_strat.js');
const { H4 } = require('../scripts/v2_chooser.js');
const { MIN_SCORE, STRATEGIES, PRIORITY } = require('../scripts/v2_scores.js');
const { runPortfolio } = require('../scripts/v2_portfolio.js');
const { FUT } = require('../scripts/v2_timeframes.js');

const T0 = Date.parse('2026-01-01T00:00:00Z');
const SYNTH_ANCHOR = Date.UTC(2026, 0, 1);
const SYNTH_H4 = 144e5;
const SYNTH_DAY = 864e5;

// Self-contained synthetic feed for CI (data/history is a local, gitignored
// download). Prices are rounded to cents so results match across Node/V8
// versions; deterministic dips exercise stops and closed trades.
function synthFeed(now) {
  const mk = (t, close, open, rangePct) => ({
    t,
    open,
    high: Math.max(open, close) * (1 + rangePct),
    low: Math.min(open, close) * (1 - rangePct),
    close,
  });
  const k0 = Math.round(SYNTH_ANCHOR / SYNTH_H4);
  const p4 = (t) => {
    const k = Math.round(t / SYNTH_H4);
    const phase = ((k % 70) + 70) % 70;
    const dip = phase < 2 ? 0.88 : 1;
    return Math.round(100 * Math.pow(1.006, k - k0) * dip * 100) / 100;
  };
  const pd = (t) => {
    const k = Math.round((t - SYNTH_ANCHOR) / SYNTH_DAY);
    const phase = ((k % 90) + 90) % 90;
    const dip = phase < 3 ? 0.88 : 1;
    return Math.round(100 * Math.pow(1.0015, k) * dip * 100) / 100;
  };
  const latest4 = Math.floor(now / SYNTH_H4) * SYNTH_H4 - SYNTH_H4;
  const latestD = Math.floor(now / SYNTH_DAY) * SYNTH_DAY - SYNTH_DAY;
  const barsBySym = {};
  const dailyBySym = {};
  for (const sym of ['BTC', 'ETH']) {
    const bars = [];
    for (let i = 0; i < 500; i++) {
      const t = latest4 - (499 - i) * SYNTH_H4;
      const open = i ? p4(t - SYNTH_H4) : p4(t);
      bars.push(mk(t, p4(t), open, 0.005));
    }
    barsBySym[sym] = bars;
    const daily = [];
    for (let i = 0; i < 300; i++) {
      const t = latestD - (299 - i) * SYNTH_DAY;
      const open = i ? pd(t - SYNTH_DAY) : pd(t);
      daily.push(mk(t, pd(t), open, 0.02));
    }
    dailyBySym[sym] = daily;
  }
  return { barsBySym, dailyBySym };
}

// --- Controlled scoring contexts (same shape as test/v2_scores.test.mjs) ---

const TREND = {
  sufficient: true,
  utcDay: '2026-01-01',
  utcHour: 4,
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

const CHOP = {
  ...TREND,
  closeOverSma200Pct: 0.01,
  closeOverSma20Pct: 0.001,
  dailyCloseOverSma200Pct: 0.005,
  dailySma50OverSma200Pct: 0.002,
  sma200Slope24Pct: 0.0,
  directionality20: 0.20,
};

const TIGHT = {
  ...TREND,
  atrRank100: 0.10,
  atrPct: 0.008,
  range20Pct: 0.005,
  directionality20: 0.10,
};

function mkBars(n) {
  return Array.from({ length: n }, (_, i) => ({
    t: T0 + i * H4,
    open: 100,
    high: 100.5,
    low: 99.5,
    close: 100,
  }));
}

function mkInd() {
  return { sma20: [], sma50: [], sma200: [], atr: [] };
}

function spyStrat(id, { dir = 0, fireIndex = -1, exit = false, calls, exitCalls } = {}) {
  return {
    warmup: 24,
    entryDir(i) {
      if (calls) calls.push({ id, i });
      return i === fireIndex ? dir : 0;
    },
    exitHit(i, pos) {
      if (exitCalls) exitCalls.push({ id, i });
      return typeof exit === 'function' ? exit(i, pos) : exit;
    },
  };
}

const FACTORY_OPTION = {
  DONCHIAN_4H: 'makeDonchian',
  PULLBACK_TREND: 'makePullback',
  FAILED_BREAKOUT_REVERSAL: 'makeReversal',
  SQUEEZE_BREAKOUT: 'makeSqueeze',
  RANGE_FADE: 'makeRangeFade',
};

function makeTestStrat({
  context = CHOP,
  fallback = true,
  minScore,
  enabled,
  select,
  fireIndex = 11,
  dirs = {},
  bars = mkBars(12),
  spies = {},
} = {}) {
  const calls = {};
  const exitCalls = {};
  const opts = {
    dailyBars: [],
    fallback,
    minScore,
    enabled,
    select,
    buildContext: () => context,
  };
  for (const name of STRATEGIES) {
    calls[name] = [];
    exitCalls[name] = [];
    const spy = spies[name] || {};
    const spec = {
      dir: dirs[name] ?? spy.dir ?? 0,
      fireIndex: spy.fireIndex ?? fireIndex,
      exit: spy.exit ?? false,
      calls: calls[name],
      exitCalls: exitCalls[name],
    };
    opts[FACTORY_OPTION[name]] = () => spyStrat(name, spec);
  }
  const strat = makeRunnerUpStrat('BTC', bars, mkInd(), opts);
  return { strat, calls, exitCalls };
}

// --- 1. Fallback disabled == frozen v3 -------------------------------

test('disabling fallback reproduces frozen v3 decisions, trades and economics', () => {
  const { barsBySym, dailyBySym } = synthFeed(Date.parse('2027-01-15T12:05:00Z'));
  const startMs = Date.parse('2026-11-01T00:00:00Z');

  function replay(kind) {
    const strategies = {};
    const res = runPortfolio(barsBySym, {
      allowShort: true,
      startMs,
      maxHoldBars: 360,
      ...FUT,
      makeStrat: (sym, bars, ind) => {
        const s = kind === 'v3'
          ? makeChooserStrat(sym, bars, ind, { dailyBars: dailyBySym[sym], scoring: true })
          : makeRunnerUpStrat(sym, bars, ind, { dailyBars: dailyBySym[sym], fallback: false });
        strategies[sym] = s;
        return s;
      },
    });
    return { res, strategies };
  }

  const v3 = replay('v3');
  const v4off = replay('v4off');

  const DECISION_FIELDS = [
    'i', 'at', 'barOpenT', 'sym', 'utcDay', 'utcHour', 'dataStatus', 'context',
    'strategy', 'outcome', 'scoringVersion', 'scores', 'scoreDetails', 'chosenScore',
    'minScore', 'nearTie', 'runnerUp', 'reason_code', 'reason', 'entryEvaluated',
    'entryResult', 'entryCheckStatus', 'blockedBy', 'entryDirection', 'fillsAt',
  ];

  // The fixture must actually exercise the engine, not just one empty bar.
  assert.ok(v3.res.trades.length > 0, 'fixture must produce closed trades');
  assert.ok(v3.res.openPositions.length > 0, 'fixture must produce open positions');
  assert.ok(v3.res.mtmEquity !== 10000, 'fixture must move equity');

  assert.equal(v4off.res.trades.length, v3.res.trades.length);
  assert.deepEqual(v4off.res.trades, v3.res.trades);
  assert.equal(v4off.res.finalEquity, v3.res.finalEquity);
  assert.equal(v4off.res.mtmEquity, v3.res.mtmEquity);
  assert.deepEqual(v4off.res.curve, v3.res.curve);
  assert.deepEqual(v4off.res.openPositions, v3.res.openPositions);
  assert.deepEqual(v4off.res.pending, v3.res.pending);

  for (const sym of ['BTC', 'ETH']) {
    const a = v3.strategies[sym].observations;
    const b = v4off.strategies[sym].observations;
    assert.equal(b.length, a.length);
    for (let k = 0; k < a.length; k++) {
      for (const field of DECISION_FIELDS) {
        assert.deepEqual(b[k][field], a[k][field], `${sym}[${k}].${field}`);
      }
      assert.equal(b[k].chooserVersion, V4_CHOOSER_VERSION);
      assert.equal(b[k].baseChooserVersion, 'chooser@2026-12-07-v3');
      assert.equal(b[k].runnerUpVersion, RUNNER_UP_VERSION);
      assert.equal(b[k].fallbackEnabled, false);
    }
  }
});

// --- 2. Top choice fires ---------------------------------------------

test('top choice fires: later eligible candidates are never checked', () => {
  const { strat, calls } = makeTestStrat({
    context: CHOP,
    fireIndex: 11,
    dirs: {
      FAILED_BREAKOUT_REVERSAL: -1,
      RANGE_FADE: 1,
      SQUEEZE_BREAKOUT: 1,
      DONCHIAN_4H: 1,
      PULLBACK_TREND: 1,
    },
  });
  strat.observe(11, { hasPosition: false, pendingEntry: false });
  assert.equal(strat.entryDir(11), -1);

  const rec = strat.lastDecision();
  assert.equal(rec.strategy, 'FAILED_BREAKOUT_REVERSAL');
  assert.equal(rec.topChoice, 'FAILED_BREAKOUT_REVERSAL');
  assert.deepEqual(rec.eligibleCandidates.map((c) => c.strategy), [
    'FAILED_BREAKOUT_REVERSAL', 'RANGE_FADE',
  ]);
  assert.equal(rec.candidateChecks.length, 1);
  assert.deepEqual({
    strategy: rec.candidateChecks[0].strategy,
    result: rec.candidateChecks[0].result,
    fired: rec.candidateChecks[0].fired,
  }, { strategy: 'FAILED_BREAKOUT_REVERSAL', result: 'SHORT', fired: true });
  assert.equal(rec.entryResult, 'SHORT');
  assert.equal(rec.fallbackUsed, false);
  assert.equal(rec.ownerStrategy, 'FAILED_BREAKOUT_REVERSAL');
  assert.equal(rec.tradeOwner, 'FAILED_BREAKOUT_REVERSAL');
  assert.equal(strat.lastEntryStrategy(), 'FAILED_BREAKOUT_REVERSAL');
  assert.equal(calls.FAILED_BREAKOUT_REVERSAL.length, 1);
  for (const other of ['RANGE_FADE', 'SQUEEZE_BREAKOUT', 'DONCHIAN_4H', 'PULLBACK_TREND']) {
    assert.equal(calls[other].length, 0, `${other} must not run after the top choice fires`);
  }

  // Idempotent on the same candle: no extra checks or second queue.
  assert.equal(strat.entryDir(11), -1);
  assert.equal(calls.FAILED_BREAKOUT_REVERSAL.length, 1);
});

// --- 3. Runner-up fires ----------------------------------------------

test('runner-up fires after top NO_SIGNAL, in ranked order, and owns the trade', () => {
  const { strat, calls } = makeTestStrat({
    context: CHOP,
    fireIndex: 11,
    dirs: {
      FAILED_BREAKOUT_REVERSAL: 0,
      RANGE_FADE: 1,
      SQUEEZE_BREAKOUT: -1,
      DONCHIAN_4H: 1,
      PULLBACK_TREND: -1,
    },
  });
  strat.observe(11, { hasPosition: false, pendingEntry: false });
  assert.equal(strat.entryDir(11), 1);

  const rec = strat.lastDecision();
  // First choice stays exactly what v3 chose.
  assert.equal(rec.strategy, 'FAILED_BREAKOUT_REVERSAL');
  assert.equal(rec.topChoice, 'FAILED_BREAKOUT_REVERSAL');
  assert.equal(rec.outcome, 'SELECTED');
  assert.deepEqual(rec.eligibleCandidates.map((c) => [c.strategy, c.score]), [
    ['FAILED_BREAKOUT_REVERSAL', 97],
    ['RANGE_FADE', 70],
  ]);
  assert.deepEqual(rec.candidateChecks.map((c) => [c.strategy, c.result, c.fired]), [
    ['FAILED_BREAKOUT_REVERSAL', 'NO_SIGNAL', false],
    ['RANGE_FADE', 'LONG', true],
  ]);
  assert.equal(rec.entryResult, 'LONG');
  assert.equal(rec.entryDirection, 1);
  assert.equal(rec.entryEvaluated, true);
  assert.equal(rec.entryCheckStatus, 'EVALUATED');
  assert.equal(rec.fallbackUsed, true);
  assert.equal(rec.ownerStrategy, 'RANGE_FADE');
  assert.equal(rec.tradeOwner, 'RANGE_FADE');
  assert.equal(rec.entryStrategy, 'RANGE_FADE');
  assert.equal(strat.lastEntryStrategy(), 'RANGE_FADE');
  assert.equal(rec.fillsAt, rec.at);
  assert.equal(calls.FAILED_BREAKOUT_REVERSAL.length, 1);
  assert.equal(calls.RANGE_FADE.length, 1);
  for (const other of ['SQUEEZE_BREAKOUT', 'DONCHIAN_4H', 'PULLBACK_TREND']) {
    assert.equal(calls[other].length, 0);
  }
});

// --- 4. No eligible candidate fires ----------------------------------

test('all eligible candidates may return NO_SIGNAL; checked once, one queue max', () => {
  const { strat, calls } = makeTestStrat({
    context: CHOP,
    fireIndex: 11,
    dirs: {
      FAILED_BREAKOUT_REVERSAL: 0,
      RANGE_FADE: 0,
      SQUEEZE_BREAKOUT: 1,
      DONCHIAN_4H: 1,
      PULLBACK_TREND: -1,
    },
  });
  strat.observe(11, { hasPosition: false, pendingEntry: false });
  assert.equal(strat.entryDir(11), 0);

  const rec = strat.lastDecision();
  assert.equal(rec.entryCheckStatus, 'EVALUATED');
  assert.equal(rec.entryResult, 'NO_SIGNAL');
  assert.equal(rec.fallbackUsed, false);
  assert.equal(rec.ownerStrategy, null);
  assert.equal(rec.tradeOwner, null);
  assert.deepEqual(rec.candidateChecks.map((c) => [c.strategy, c.result, c.fired]), [
    ['FAILED_BREAKOUT_REVERSAL', 'NO_SIGNAL', false],
    ['RANGE_FADE', 'NO_SIGNAL', false],
  ]);
  assert.equal(calls.FAILED_BREAKOUT_REVERSAL.length, 1);
  assert.equal(calls.RANGE_FADE.length, 1);
  assert.equal(calls.SQUEEZE_BREAKOUT.length, 0);
  assert.equal(calls.DONCHIAN_4H.length, 0);
  assert.equal(calls.PULLBACK_TREND.length, 0);

  // Re-calling on the same candle cannot queue anything or rerun detectors.
  assert.equal(strat.entryDir(11), 0);
  assert.equal(calls.FAILED_BREAKOUT_REVERSAL.length, 1);
  assert.equal(calls.RANGE_FADE.length, 1);
});

// --- 5. Ineligible candidates are never checked ----------------------

test('below-cutoff candidates are never checked, including with a raised cutoff', () => {
  const { strat, calls } = makeTestStrat({
    context: CHOP,
    fireIndex: 11,
    dirs: {
      FAILED_BREAKOUT_REVERSAL: 0,
      RANGE_FADE: 0,
      SQUEEZE_BREAKOUT: 1,
      DONCHIAN_4H: 1,
      PULLBACK_TREND: -1,
    },
  });
  strat.observe(11, {});
  assert.equal(strat.entryDir(11), 0);
  assert.equal(strat.lastDecision().eligibleCandidates.some((c) => c.strategy === 'SQUEEZE_BREAKOUT'), false);
  assert.equal(calls.SQUEEZE_BREAKOUT.length, 0, 'score 55 < 65 must not be checked');

  // Raise the cutoff above RANGE_FADE's 70: it becomes ineligible and is not
  // tried even though its spy would fire.
  const raised = makeTestStrat({
    context: CHOP,
    minScore: 75,
    fireIndex: 11,
    dirs: {
      FAILED_BREAKOUT_REVERSAL: 0,
      RANGE_FADE: 1,
    },
  });
  raised.strat.observe(11, {});
  assert.equal(raised.strat.entryDir(11), 0);
  const rec = raised.strat.lastDecision();
  assert.deepEqual(rec.eligibleCandidates.map((c) => [c.strategy, c.score]), [['FAILED_BREAKOUT_REVERSAL', 97]]);
  assert.equal(rec.candidateChecks.length, 1);
  assert.equal(raised.calls.RANGE_FADE.length, 0, '70 < raised cutoff 75 must not be checked');
});

test('hard regime gates are applied before any detector runs', () => {
  // Direct gate table matches scripts/v2_scores.js.
  assert.equal(passesRegimeGate('DONCHIAN_4H', TREND), true);
  assert.equal(passesRegimeGate('PULLBACK_TREND', TREND), true);
  assert.equal(passesRegimeGate('DONCHIAN_4H', CHOP), false);
  assert.equal(passesRegimeGate('PULLBACK_TREND', CHOP), false);
  assert.equal(passesRegimeGate('FAILED_BREAKOUT_REVERSAL', TREND), false);
  assert.equal(passesRegimeGate('RANGE_FADE', TREND), false);
  assert.equal(passesRegimeGate('FAILED_BREAKOUT_REVERSAL', CHOP), true);
  assert.equal(passesRegimeGate('RANGE_FADE', CHOP), true);
  assert.equal(passesRegimeGate('SQUEEZE_BREAKOUT', TIGHT), true);
  assert.equal(passesRegimeGate('SQUEEZE_BREAKOUT', { ...TREND, atrRank100: 0.75 }), true);
  assert.equal(passesRegimeGate('SQUEEZE_BREAKOUT', { ...TREND, atrRank100: 0.76 }), false);
  assert.equal(passesRegimeGate('SQUEEZE_BREAKOUT', { ...TREND, atrRank100: null }), false);

  // Even if a fabricated score were above cutoff, a gated candidate is
  // excluded from the eligible list before any detector can be called.
  const fabricated = eligibleCandidates(CHOP, {
    minScore: 65,
    strategy: 'DONCHIAN_4H',
    scores: {
      DONCHIAN_4H: 90,
      PULLBACK_TREND: 80,
      FAILED_BREAKOUT_REVERSAL: 70,
      SQUEEZE_BREAKOUT: 95,
      RANGE_FADE: 70,
    },
  });
  assert.deepEqual(fabricated.map((c) => [c.strategy, c.score]), [
    ['SQUEEZE_BREAKOUT', 95],
    ['FAILED_BREAKOUT_REVERSAL', 70],
    ['RANGE_FADE', 70],
  ]);

  // In the real scored CHOP context, trend strategies score 0 / fail gates and
  // Squeeze is below 65; firing spies must never be called.
  const { strat, calls } = makeTestStrat({
    context: CHOP,
    fireIndex: 11,
    dirs: {
      FAILED_BREAKOUT_REVERSAL: 0,
      RANGE_FADE: 0,
      SQUEEZE_BREAKOUT: 1,
      DONCHIAN_4H: 1,
      PULLBACK_TREND: 1,
    },
  });
  strat.observe(11, {});
  assert.equal(strat.entryDir(11), 0);
  const rec = strat.lastDecision();
  assert.deepEqual(rec.eligibleCandidates.map((c) => c.strategy), ['FAILED_BREAKOUT_REVERSAL', 'RANGE_FADE']);
  assert.equal(rec.scores.DONCHIAN_4H, 0);
  assert.equal(rec.scores.PULLBACK_TREND, 0);
  for (const barred of ['DONCHIAN_4H', 'PULLBACK_TREND', 'SQUEEZE_BREAKOUT']) {
    assert.equal(calls[barred].length, 0, `${barred} must not be checked`);
  }
});

// --- 6. Ties preserve priority ---------------------------------------

test('exact ties preserve the frozen priority order in eligibility and fallback checks', () => {
  // Donchian(0), Pullback(1), Squeeze(3) all tied at 80 in a TREND context.
  const tied = eligibleCandidates(TREND, {
    minScore: 65,
    strategy: 'DONCHIAN_4H',
    scores: {
      DONCHIAN_4H: 80,
      PULLBACK_TREND: 80,
      FAILED_BREAKOUT_REVERSAL: 0,
      SQUEEZE_BREAKOUT: 80,
      RANGE_FADE: 0,
    },
  });
  assert.deepEqual(tied.map((c) => c.strategy), ['DONCHIAN_4H', 'PULLBACK_TREND', 'SQUEEZE_BREAKOUT']);
  assert.deepEqual(tied.map((c) => c.priority), [PRIORITY.DONCHIAN_4H, PRIORITY.PULLBACK_TREND, PRIORITY.SQUEEZE_BREAKOUT]);

  // In CHOP, FailedBreakout(2) beats Squeeze(3) beats RangeFade(4) on a tie.
  const chopTie = eligibleCandidates(CHOP, {
    minScore: 65,
    strategy: 'FAILED_BREAKOUT_REVERSAL',
    scores: {
      DONCHIAN_4H: 0,
      PULLBACK_TREND: 0,
      FAILED_BREAKOUT_REVERSAL: 75,
      SQUEEZE_BREAKOUT: 75,
      RANGE_FADE: 75,
    },
  });
  assert.deepEqual(chopTie.map((c) => c.strategy), [
    'FAILED_BREAKOUT_REVERSAL', 'SQUEEZE_BREAKOUT', 'RANGE_FADE',
  ]);

  // Wrapper checks tied candidates in that same order and stops when the
  // second tied candidate fires.
  const decision = {
    strategy: 'DONCHIAN_4H',
    outcome: 'SELECTED',
    scoringVersion: 'chooser-scoring@2026-12-07-v2',
    reason_code: 'TREND_ALIGNED',
    reason: 'tie fixture',
    scores: {
      DONCHIAN_4H: 80,
      PULLBACK_TREND: 80,
      FAILED_BREAKOUT_REVERSAL: 0,
      SQUEEZE_BREAKOUT: 80,
      RANGE_FADE: 0,
    },
    scoreDetails: null,
    chosenScore: 80,
    minScore: MIN_SCORE,
    nearTie: true,
    runnerUp: { strategy: 'PULLBACK_TREND', score: 80 },
    contextSummary: {},
  };
  const { strat, calls } = makeTestStrat({
    context: TREND,
    select: () => decision,
    fireIndex: 11,
    dirs: {
      DONCHIAN_4H: 0,
      PULLBACK_TREND: 0,
      SQUEEZE_BREAKOUT: -1,
    },
  });
  strat.observe(11, {});
  assert.equal(strat.entryDir(11), -1);
  const rec = strat.lastDecision();
  assert.equal(rec.strategy, 'DONCHIAN_4H');
  assert.deepEqual(rec.eligibleCandidates.map((c) => c.strategy), [
    'DONCHIAN_4H', 'PULLBACK_TREND', 'SQUEEZE_BREAKOUT',
  ]);
  assert.deepEqual(rec.candidateChecks.map((c) => c.strategy), [
    'DONCHIAN_4H', 'PULLBACK_TREND', 'SQUEEZE_BREAKOUT',
  ]);
  assert.equal(rec.fallbackUsed, true);
  assert.equal(rec.ownerStrategy, 'SQUEEZE_BREAKOUT');
  assert.equal(calls.SQUEEZE_BREAKOUT.length, 1);
});

// --- 7. Held / pending blocks fallback --------------------------------

test('held or pending positions block all runner-up checks and detectors', () => {
  const { strat, calls } = makeTestStrat({
    context: CHOP,
    fireIndex: 2,
    dirs: {
      FAILED_BREAKOUT_REVERSAL: 0,
      RANGE_FADE: 1,
    },
  });

  strat.observe(0, { hasPosition: true, pendingEntry: false });
  assert.equal(strat.entryDir(0), 0);
  let rec = strat.lastDecision();
  assert.equal(rec.blockedBy, 'POSITION');
  assert.equal(rec.entryCheckStatus, 'HELD_POSITION');
  assert.equal(rec.entryEvaluated, false);
  assert.equal(rec.entryResult, null);
  assert.equal(rec.candidateChecks.length, 0);
  assert.equal(rec.fallbackUsed, false);
  assert.deepEqual(rec.eligibleCandidates.map((c) => c.strategy), ['FAILED_BREAKOUT_REVERSAL', 'RANGE_FADE']);
  assert.equal(calls.FAILED_BREAKOUT_REVERSAL.length, 0);
  assert.equal(calls.RANGE_FADE.length, 0);

  strat.observe(1, { hasPosition: false, pendingEntry: true });
  assert.equal(strat.entryDir(1), 0);
  rec = strat.lastDecision();
  assert.equal(rec.blockedBy, 'PENDING_ENTRY');
  assert.equal(rec.entryCheckStatus, 'HELD_PENDING');
  assert.equal(rec.entryEvaluated, false);
  assert.equal(rec.entryResult, null);
  assert.equal(rec.candidateChecks.length, 0);
  assert.equal(calls.FAILED_BREAKOUT_REVERSAL.length, 0);
  assert.equal(calls.RANGE_FADE.length, 0);

  // Flat again on a later candle: fallback works and the spies do fire.
  strat.observe(2, { hasPosition: false, pendingEntry: false });
  assert.equal(strat.entryDir(2), 1);
  rec = strat.lastDecision();
  assert.equal(rec.fallbackUsed, true);
  assert.equal(rec.ownerStrategy, 'RANGE_FADE');
  assert.equal(calls.FAILED_BREAKOUT_REVERSAL.length, 1);
  assert.equal(calls.RANGE_FADE.length, 1);
});

// --- 8. First fired entry is final, even if rejected ------------------

test('first qualifying entry stops the fallback list and cannot re-queue on the same bar', () => {
  // TIGHT ranking: SQUEEZE 100 -> PULLBACK 91 -> DONCHIAN 84.
  const { strat, calls } = makeTestStrat({
    context: TIGHT,
    fireIndex: 11,
    dirs: {
      SQUEEZE_BREAKOUT: 0,
      PULLBACK_TREND: -1,
      DONCHIAN_4H: 1,
    },
  });
  strat.observe(11, {});
  assert.deepEqual(strat.lastDecision().eligibleCandidates.map((c) => [c.strategy, c.score]), [
    ['SQUEEZE_BREAKOUT', 100],
    ['PULLBACK_TREND', 91],
    ['DONCHIAN_4H', 84],
  ]);
  assert.equal(strat.entryDir(11), -1);
  const rec = strat.lastDecision();
  assert.deepEqual(rec.candidateChecks.map((c) => [c.strategy, c.result]), [
    ['SQUEEZE_BREAKOUT', 'NO_SIGNAL'],
    ['PULLBACK_TREND', 'SHORT'],
  ]);
  assert.equal(rec.fallbackUsed, true);
  assert.equal(rec.ownerStrategy, 'PULLBACK_TREND');
  assert.equal(calls.DONCHIAN_4H.length, 0, 'third eligible candidate must not run after the second fires');
  assert.equal(strat.entryDir(11), -1);
  assert.equal(calls.PULLBACK_TREND.length, 1);
});

test('a fired short that the portfolio rejects still stops fallback on that candle', () => {
  const bars = mkBars(15);
  const fireIndex = 5;
  const calls = {};
  const spies = {};
  for (const name of STRATEGIES) calls[name] = [];
  spies.SQUEEZE_BREAKOUT = () => spyStrat('SQUEEZE_BREAKOUT', {
    dir: 0, fireIndex, calls: calls.SQUEEZE_BREAKOUT,
  });
  spies.PULLBACK_TREND = () => spyStrat('PULLBACK_TREND', {
    dir: -1, fireIndex, calls: calls.PULLBACK_TREND,
  });
  spies.DONCHIAN_4H = () => spyStrat('DONCHIAN_4H', {
    dir: 1, fireIndex, calls: calls.DONCHIAN_4H,
  });
  spies.FAILED_BREAKOUT_REVERSAL = () => spyStrat('FAILED_BREAKOUT_REVERSAL', {
    dir: 1, fireIndex, calls: calls.FAILED_BREAKOUT_REVERSAL,
  });
  spies.RANGE_FADE = () => spyStrat('RANGE_FADE', {
    dir: 1, fireIndex, calls: calls.RANGE_FADE,
  });

  let strat = null;
  const res = runPortfolio({ BTC: bars }, {
    allowShort: false, // rejects the SHORT entry
    startMs: bars[0].t,
    maxHoldBars: 360,
    ...FUT,
    makeStrat: (sym, b, ind) => {
      strat = makeRunnerUpStrat(sym, b, ind, {
        dailyBars: [],
        fallback: true,
        buildContext: () => TIGHT,
        makeSqueeze: spies.SQUEEZE_BREAKOUT,
        makePullback: spies.PULLBACK_TREND,
        makeDonchian: spies.DONCHIAN_4H,
        makeReversal: spies.FAILED_BREAKOUT_REVERSAL,
        makeRangeFade: spies.RANGE_FADE,
      });
      return strat;
    },
  });

  assert.equal(res.trades.length, 0, 'short was rejected by allowShort:false');
  const fireRec = strat.observations.find((d) => d.i === fireIndex);
  assert.equal(fireRec.entryResult, 'SHORT');
  assert.equal(fireRec.ownerStrategy, 'PULLBACK_TREND');
  assert.deepEqual(fireRec.candidateChecks.map((c) => c.strategy), [
    'SQUEEZE_BREAKOUT', 'PULLBACK_TREND',
  ]);
  assert.equal(calls.PULLBACK_TREND.some((c) => c.i === fireIndex), true);
  assert.equal(calls.DONCHIAN_4H.some((c) => c.i === fireIndex), false,
    'third candidate must not be tried on the rejected-entry candle');
});

// --- 9. Fallback trade keeps detector owner's exit rules --------------

test('fallback trade is filled and exited by the strategy whose detector fired', () => {
  const bars = mkBars(30);
  const fireIndex = 16;
  const exitIndex = 19;
  const calls = {};
  const exitCalls = {};
  for (const name of STRATEGIES) {
    calls[name] = [];
    exitCalls[name] = [];
  }
  const exitHit = (name, exit) => () => spyStrat(name, {
    dir: 0,
    fireIndex,
    exit,
    calls: calls[name],
    exitCalls: exitCalls[name],
  });

  let strat = null;
  const res = runPortfolio({ BTC: bars }, {
    allowShort: true,
    startMs: bars[0].t,
    maxHoldBars: 360,
    ...FUT,
    makeStrat: (sym, b, ind) => {
      strat = makeRunnerUpStrat(sym, b, ind, {
        dailyBars: [],
        fallback: true,
        buildContext: () => CHOP,
        makeReversal: () => spyStrat('FAILED_BREAKOUT_REVERSAL', {
          dir: 0, fireIndex, exit: false, calls: calls.FAILED_BREAKOUT_REVERSAL, exitCalls: exitCalls.FAILED_BREAKOUT_REVERSAL,
        }),
        makeRangeFade: () => spyStrat('RANGE_FADE', {
          dir: 1,
          fireIndex,
          exit: (i) => i >= exitIndex,
          calls: calls.RANGE_FADE,
          exitCalls: exitCalls.RANGE_FADE,
        }),
        makeSqueeze: exitHit('SQUEEZE_BREAKOUT', false),
        makePullback: exitHit('PULLBACK_TREND', false),
        makeDonchian: exitHit('DONCHIAN_4H', false),
      });
      return strat;
    },
  });

  assert.equal(res.trades.length, 1);
  const trade = res.trades[0];
  assert.equal(trade.dir, 1);
  assert.equal(trade.strategy, 'RANGE_FADE', 'trade is owned by the fired runner-up');
  assert.equal(trade.reason, 'SIGNAL', 'exit is the owner strategy signal, not a stop/maxhold');
  assert.equal(new Date(trade.entryT).toISOString(), new Date(bars[fireIndex + 1].t).toISOString());
  assert.equal(new Date(trade.exitT).toISOString(), new Date(bars[exitIndex + 1].t).toISOString());

  const rec = strat.observations.find((d) => d.i === fireIndex);
  assert.equal(rec.strategy, 'FAILED_BREAKOUT_REVERSAL');
  assert.equal(rec.fallbackUsed, true);
  assert.equal(rec.tradeOwner, 'RANGE_FADE');
  assert.equal(calls.FAILED_BREAKOUT_REVERSAL.some((c) => c.i === fireIndex), true);
  assert.equal(calls.RANGE_FADE.some((c) => c.i === fireIndex), true);

  // Exit checks went only to the owner, never to the top-choice strategy.
  assert.equal(exitCalls.FAILED_BREAKOUT_REVERSAL.length, 0);
  assert.ok(exitCalls.RANGE_FADE.some((c) => c.i === exitIndex));
  // The non-firing top's pending entry was never created; only the owner fired.
  assert.equal(res.trades.length, 1);
});

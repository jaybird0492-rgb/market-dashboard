// Tests for the experimental Strategy Chooser (paper only).
// Run: node --test test/v2_chooser.test.mjs
//
// Pinned properties:
//   1. the pure chooser module imports only indicator helpers, never an entry
//      detector;
//   2. the context contains no setup/entry facts and uses only closed bars;
//   3. the rules are frozen, versioned, and each branch is reachable;
//   4. the choice is recorded before the entry check, only the chosen strategy
//      runs, and there is no fallback;
//   5. NO_TRADE runs neither detector; STALE_DATA is distinct from NO_TRADE;
//   6. decisions are keyed by symbol + close timestamp and reruns do not
//      duplicate them;
//   7. the exported dashboard view is well formed and passes the verifier;
//   8. the labelled demo exercises the required behaviours.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, mkdtempSync, writeFileSync, readFileSync as read } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const {
  CHOOSER_VERSION,
  CHOOSER_V1_VERSION,
  RULES,
  H4,
  DAY,
  buildChooserContext,
  chooseStrategy,
  chooserContextSummary,
} = require('../scripts/v2_chooser.js');
const {
  buildDailyGate,
  makeChooserStrat,
} = require('../scripts/v2_chooser_strat.js');
const {
  decisionKey,
  mergeDecisions,
  inferSignalState,
  buildStaleView,
  runChooser,
  verifyPayload,
  writeStaleOutputs,
} = require('../scripts/v2_chooser_paper.js');
const { runDemo, scenario, makeFactory } = require('../scripts/v2_chooser_demo.js');

const T0 = Date.parse('2026-01-01T00:00:00Z');

function bar(t, close, rangePct = 0.0075) {
  return { t, open: close, high: close * (1 + rangePct), low: close * (1 - rangePct), close };
}

function mk4h(n, closeFn, rangeFn = 0.0075) {
  return Array.from({ length: n }, (_, i) => {
    const r = typeof rangeFn === 'function' ? rangeFn(i) : rangeFn;
    return bar(T0 + i * H4, closeFn(i), r);
  });
}

function mkDailyThrough(utcMs, n = 260, closeFn = (i) => 100 * Math.pow(1.004, i)) {
  const lastT = Math.floor((utcMs - DAY) / DAY) * DAY;
  return Array.from({ length: n }, (_, i) => bar(lastT - (n - 1 - i) * DAY, closeFn(i)));
}

// --- 1. Pure module --------------------------------------------------------

test('chooser module imports only indicator helpers and cannot call an entry detector', () => {
  const src = readFileSync(new URL('../scripts/v2_chooser.js', import.meta.url), 'utf8');
  for (const banned of [
    "require('./v2_failedbreakout')",
    "require('./v2_timeframes')",
    "require('./v2_selector')",
    "require('./v2_chooser_strat')",
    'breakoutAt(',
    'failedBreakoutAt(',
    '.entryDir(',
    '.exitHit(',
  ]) {
    assert.ok(!src.includes(banned), `v2_chooser.js must not contain ${banned}`);
  }
  const requires = [...src.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
  assert.deepEqual(requires, ['./v2_backtest']);
});

// --- 2. Context purity + no lookahead -------------------------------------

const SETUP_RE = /(^|_)(brk|failed|breakout|gate|allowed|entry|signal|blocked|setup|position|trade)(_|$)/i;
function assertNoSetupKeys(obj, where) {
  for (const k of Object.keys(obj)) {
    assert.ok(!(k === 'dir' || SETUP_RE.test(k)), `${where} leaked setup/entry key "${k}"`);
    const v = obj[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) assertNoSetupKeys(v, `${where}.${k}`);
  }
}

test('context contains no setup facts and ignores fake setup fields', () => {
  const bars4h = mk4h(240, (i) => 100 * Math.pow(1.0015, i), (i) => (i > 225 ? 0.02 : 0.0075));
  const utcMs = bars4h[bars4h.length - 1].t + H4;
  const bars1d = mkDailyThrough(utcMs);
  const ctx = buildChooserContext({ sym: 'BTC', bars4h, bars1d, utcMs });
  assert.equal(ctx.sufficient, true);
  assertNoSetupKeys(ctx, 'context');
  assertNoSetupKeys(chooserContextSummary(ctx), 'contextSummary');

  const withSetups = { ...ctx, brk: { dir: 1 }, failed: { dir: -1 }, gate: { long: true, short: true } };
  assert.equal(chooseStrategy(ctx).strategy, chooseStrategy(withSetups).strategy);
  assert.equal(chooseStrategy(ctx).reason_code, chooseStrategy(withSetups).reason_code);
});

test('context uses only closed bars', () => {
  const bars4h = mk4h(240, (i) => 100 * Math.pow(1.0015, i), (i) => (i > 225 ? 0.02 : 0.0075));
  const utcMs = bars4h[bars4h.length - 1].t + H4;
  const bars1d = mkDailyThrough(utcMs);
  const base = buildChooserContext({ sym: 'BTC', bars4h, bars1d, utcMs });

  const future4h = bar(bars4h[bars4h.length - 1].t + H4, 1e9, 0.5);
  const futureDaily = bar(bars1d[bars1d.length - 1].t + DAY, 1e9, 0.5);
  const withFuture = buildChooserContext({
    sym: 'BTC',
    bars4h: [...bars4h, future4h],
    bars1d: [...bars1d, futureDaily],
    utcMs,
  });

  for (const k of ['close', 'sma200_4h', 'sma200Slope24Pct', 'atrPct', 'atrRank100', 'range20Pct', 'directionality20', 'dailyCloseOverSma200Pct', 'dailySma50OverSma200Pct']) {
    assert.equal(withFuture[k], base[k], `${k} changed when future bars were appended`);
  }
  assert.equal(withFuture.freshness.h4Bars, base.freshness.h4Bars);
  assert.equal(withFuture.freshness.dailyBars, base.freshness.dailyBars);
});

// --- 3. Frozen rules + reachable branches ----------------------------------

test('chooser version and rules are frozen and documented', () => {
  assert.equal(CHOOSER_VERSION, 'chooser@2026-12-07-v3');
  assert.equal(CHOOSER_V1_VERSION, 'chooser@2026-11-29-v1');
  assert.ok(Object.isFrozen(RULES));
  assert.deepEqual({ ...RULES }, {
    version: 'chooser@2026-12-07-v3',
    min4hBars: 225,
    minDailyBars: 200,
    trendSlopeMin: 0.0015,
    trendDailyDistMin: 0.02,
    trendDirectionalityMin: 0.35,
    trendAtrRankMin: 0.15,
    trendAtrMin: 0.006,
    trendAtrMax: 0.06,
    chopSlopeMax: 0.01,
    chopDirectionalityMax: 0.45,
    chopNearSmaMax: 0.06,
    chopAtrRankMin: 0.05,
    chopAtrRankMax: 0.85,
    chopAtrMin: 0.008,
    chopAtrMax: 0.06,
    atrRankLookback: 100,
  });
});

test('each chooser branch is reachable', () => {
  const base = {
    sufficient: true,
    utcDay: '2026-01-01', utcHour: 0,
    freshness: { h4Stale: false, dailyStale: false, h4Bars: 300, dailyBars: 300 },
    close: 100,
    closeT: '2026-01-01T04:00:00.000Z',
    closeOverSma200Pct: 0.05,
    dailyCloseOverSma200Pct: 0.10,
    dailySma50OverSma200Pct: 0.05,
    sma200Slope24Pct: 0.01,
    directionality20: 0.60,
    atrRank100: 0.50,
    atrPct: 0.02,
    range20Pct: 0.05,
  };

  assert.equal(chooseStrategy(base).strategy, 'DONCHIAN_4H');
  assert.equal(chooseStrategy(base).reason_code, 'TREND_ALIGNED');

  const rev = {
    ...base,
    closeOverSma200Pct: 0.01,
    dailyCloseOverSma200Pct: -0.05,
    dailySma50OverSma200Pct: 0.01,
    sma200Slope24Pct: -0.002,
    directionality20: 0.30,
  };
  assert.equal(chooseStrategy(rev).strategy, 'FAILED_BREAKOUT_REVERSAL');
  assert.equal(chooseStrategy(rev).reason_code, 'RANGE_CHOP');

  // Aligned trend but too small a daily distance and too flat for chop.
  const mixed = { ...base, dailyCloseOverSma200Pct: 0.01, sma200Slope24Pct: 0.002 };
  assert.equal(chooseStrategy(mixed).strategy, 'NO_TRADE');
  assert.equal(chooseStrategy(mixed).reason_code, 'MIXED_CONTEXT');

  // Aligned trend but dead volatility.
  assert.equal(chooseStrategy({ ...base, atrRank100: 0.01 }).strategy, 'NO_TRADE');
  // Aligned trend but extreme volatility.
  assert.equal(chooseStrategy({ ...base, atrPct: 0.07 }).strategy, 'NO_TRADE');
  // Not aligned, too directional for chop.
  assert.equal(chooseStrategy({ ...rev, directionality20: 0.80 }).strategy, 'NO_TRADE');
  // Not aligned, too extended from the 4H mean for chop.
  assert.equal(chooseStrategy({ ...rev, closeOverSma200Pct: 0.20 }).strategy, 'NO_TRADE');

  assert.equal(chooseStrategy({ sufficient: false, freshness: { h4Stale: false, dailyStale: false } }).reason_code, 'INSUFFICIENT_CONTEXT');
  assert.equal(chooseStrategy({ sufficient: false, freshness: { h4Stale: true, dailyStale: false } }).reason_code, 'STALE_CONTEXT');
});

// --- 4. Decision-before-entry / chosen-only / no fallback ------------------

function spyStrat(id, { dir = 0, fireIndex = -1, calls }) {
  return {
    warmup: 24,
    entryDir(i) {
      calls.push({ id, i });
      return i === fireIndex ? dir : 0;
    },
    exitHit() { return false; },
  };
}

function wrapperWith({ donDir, revDir, fireIndex, donCalls, revCalls, dailyBars = [] }) {
  const bars = mk4h(240, (i) => 100 * Math.pow(1.0015, i), (i) => (i > 225 ? 0.02 : 0.0075));
  const ind = { sma20: [], sma50: [], sma200: [], atr: [] };
  return makeChooserStrat('BTC', bars, ind, {
    dailyBars,
    makeDonchian: () => spyStrat('D', { dir: donDir, fireIndex, calls: donCalls }),
    makeReversal: () => spyStrat('R', { dir: revDir, fireIndex, calls: revCalls }),
  });
}

test('choice is recorded before the entry check; only the chosen strategy runs', () => {
  const donCalls = [];
  const revCalls = [];
  const bars = mk4h(240, (i) => 100 * Math.pow(1.0015, i), (i) => (i > 225 ? 0.02 : 0.0075));
  const fireIndex = bars.length - 1;
  const strat = makeChooserStrat('BTC', bars, { sma200: new Array(bars.length).fill(100), atr: new Array(bars.length).fill(1) }, {
    dailyBars: mkDailyThrough(bars[fireIndex].t + H4),
    makeDonchian: () => ({
      entryDir(i) {
        // The decision must already exist, with the choice and no entry result.
        assert.equal(strat.decisions.length, 1);
        assert.equal(strat.decisions[0].strategy, 'DONCHIAN_4H');
        assert.equal(strat.decisions[0].entryResult, null);
        return i === fireIndex ? 1 : 0;
      },
      exitHit() { return false; },
    }),
    makeReversal: () => spyStrat('R', { dir: -1, fireIndex, calls: revCalls }),
  });

  assert.equal(strat.entryDir(fireIndex), 1);
  assert.deepEqual(revCalls, []);
  assert.equal(strat.decisions[0].entryResult, 'LONG');
  assert.equal(strat.decisions[0].chooserVersion, CHOOSER_VERSION);
});

test('a selected strategy may return NO_SIGNAL; there is no fallback', () => {
  const bars = mk4h(240, (i) => 100 * Math.pow(1.0015, i), (i) => (i > 225 ? 0.02 : 0.0075));
  const fireIndex = bars.length - 1;
  const donCalls = [];
  const revCalls = [];
  const strat = makeChooserStrat('BTC', bars, { sma200: new Array(bars.length).fill(100), atr: new Array(bars.length).fill(1) }, {
    dailyBars: mkDailyThrough(bars[fireIndex].t + H4),
    makeDonchian: () => spyStrat('D', { dir: 0, fireIndex, calls: donCalls }),
    makeReversal: () => spyStrat('R', { dir: -1, fireIndex, calls: revCalls }),
  });

  assert.equal(strat.entryDir(fireIndex), 0);
  assert.equal(strat.decisions[0].strategy, 'DONCHIAN_4H');
  assert.equal(strat.decisions[0].entryResult, 'NO_SIGNAL');
  assert.deepEqual(revCalls, [], 'the unchosen strategy must not be tried as a fallback');
});

test('NO_TRADE runs neither entry detector', () => {
  const bars = mk4h(240, (i) => 200 * Math.pow(0.9985, i));
  const fireIndex = bars.length - 1;
  const donCalls = [];
  const revCalls = [];
  const strat = makeChooserStrat('BTC', bars, { sma200: new Array(bars.length).fill(200), atr: new Array(bars.length).fill(1) }, {
    dailyBars: mkDailyThrough(bars[fireIndex].t + H4, 260, (i) => 100 * Math.pow(1.004, i)),
    makeDonchian: () => spyStrat('D', { dir: 1, fireIndex, calls: donCalls }),
    makeReversal: () => spyStrat('R', { dir: -1, fireIndex, calls: revCalls }),
  });

  assert.equal(strat.entryDir(fireIndex), 0);
  assert.equal(strat.decisions[0].strategy, 'NO_TRADE');
  assert.equal(strat.decisions[0].entryResult, 'NO_SIGNAL');
  assert.deepEqual(donCalls, []);
  assert.deepEqual(revCalls, []);
});

test('open position keeps the exit rules of the strategy that opened it', () => {
  let choice = 'DONCHIAN_4H';
  const don = { entryDir: () => 1, exitHit: () => 'D' };
  const rev = { entryDir: () => -1, exitHit: () => 'R' };
  const bars = [{ t: T0 }, { t: T0 + H4 }, { t: T0 + 2 * H4 }];
  const strat = makeChooserStrat('BTC', bars, {}, {
    dailyBars: [],
    makeDonchian: () => don,
    makeReversal: () => rev,
    buildContext: () => ({ utcDay: '2026-01-01', utcHour: 0, freshness: {} }),
    select: () => ({ strategy: choice, outcome: choice === 'NO_TRADE' ? 'NO_TRADE' : 'SELECTED', reason_code: 'X', reason: 'x', contextSummary: {} }),
  });

  assert.equal(strat.entryDir(0), 1);
  assert.equal(strat.exitHit(0, {}), 'D');
  choice = 'FAILED_BREAKOUT_REVERSAL';
  assert.equal(strat.entryDir(1), -1);
  assert.equal(strat.exitHit(1, {}), 'R');
  choice = 'NO_TRADE';
  assert.equal(strat.entryDir(2), 0);
  assert.equal(strat.exitHit(2, {}), 'R');
});

// --- 5. Signal states / stale vs no-trade ---------------------------------

test('signal state distinguishes pending, filled, blocked, no-signal, and wait', () => {
  const at = '2026-01-01T04:00:00.000Z';
  const base = { sym: 'BTC', at, barOpenT: '2026-01-01T00:00:00.000Z', strategy: 'DONCHIAN_4H', entryResult: 'LONG' };
  assert.equal(inferSignalState({ ...base, strategy: 'NO_TRADE' }, {}), 'WAIT');
  assert.equal(inferSignalState({ ...base, entryResult: 'NO_SIGNAL' }, {}), 'NO_SIGNAL');
  assert.equal(inferSignalState(base, { pending: [{ sym: 'BTC', signalAt: base.barOpenT }] }), 'PENDING');
  assert.equal(inferSignalState(base, { open: [{ sym: 'BTC', openedAt: at }] }), 'FILLED');
  assert.equal(inferSignalState(base, { closed: [{ sym: 'BTC', openedAt: at }] }), 'FILLED');
  assert.equal(inferSignalState(base, { hasNextBar: true }), 'BLOCKED');
  assert.equal(inferSignalState(base, { hasNextBar: false }), 'PENDING');
});

test('STALE_DATA is distinct from NO_TRADE', () => {
  const stale = buildStaleView({
    freshness: { status: 'STALE_DATA', checkedAt: '2026-01-02T00:00:00.000Z', symbols: {}, reasons: ['missing 4H close'] },
    now: Date.parse('2026-01-02T00:00:00.000Z'),
    previousState: null,
  });
  assert.equal(stale.status, 'STALE_DATA');
  assert.equal(stale.symbols.BTC.status, 'STALE');
  assert.deepEqual(stale.reasons, ['missing 4H close']);
  assert.match(stale.note, /not NO_TRADE/i);
  assert.deepEqual(verifyPayload(stale), []);
});

test('a stale run publishes STALE_DATA without discarding the last good state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chooser-stale-'));
  const statePath = join(dir, 'chooser_state.json');
  const viewPath = join(dir, 'chooser.json');
  const lastGood = {
    schema: 1,
    chooserVersion: CHOOSER_VERSION,
    lastGoodAt: '2026-01-01T04:00:00.000Z',
    decisions: [{ key: 'BTC@2026-01-01T04:00:00.000Z', sym: 'BTC', at: '2026-01-01T04:00:00.000Z', strategy: 'NO_TRADE' }],
    payload: { status: 'OK', symbols: { BTC: { sym: 'BTC', status: 'WAIT' }, ETH: { sym: 'ETH', status: 'WAIT' } } },
  };
  writeFileSync(statePath, JSON.stringify(lastGood), 'utf8');

  const view = writeStaleOutputs({
    freshness: { status: 'STALE_DATA', checkedAt: '2026-01-02T00:00:00.000Z', symbols: {}, reasons: ['gap in 4H feed'] },
    now: Date.parse('2026-01-02T00:00:00.000Z'),
    statePath,
    viewPath,
  });

  assert.equal(view.status, 'STALE_DATA');
  assert.equal(view.lastGoodAt, '2026-01-01T04:00:00.000Z');
  assert.deepEqual(verifyPayload(view), []);

  const kept = JSON.parse(read(statePath, 'utf8'));
  assert.equal(kept.lastStatus, 'STALE_DATA');
  assert.equal(kept.decisions.length, 1, 'the last good decision log must survive a stale run');
  assert.equal(kept.decisions[0].key, 'BTC@2026-01-01T04:00:00.000Z');
  assert.equal(kept.lastGoodAt, '2026-01-01T04:00:00.000Z');
});

test('the verifier rejects duplicate keys and a NO_TRADE that carries an entry', () => {
  const base = {
    status: 'OK',
    dataCurrent: true,
    chooserVersion: CHOOSER_VERSION,
    updatedAt: '2026-01-01T04:00:00.000Z',
    paperStart: '2026-01-01T00:00:00.000Z',
    equity: 10000,
    stats: {},
    processedCloses: { BTC: '2026-01-01T04:00:00.000Z', ETH: '2026-01-01T04:00:00.000Z' },
    observationProgress: { BTC: { observations: 1 }, ETH: { observations: 1 } },
    symbols: { BTC: {}, ETH: {} },
    decisions: [
      { key: 'BTC@2026-01-01T04:00:00Z', sym: 'BTC', at: '2026-01-01T04:00:00Z', strategy: 'NO_TRADE', entryResult: 'NO_SIGNAL', signalState: 'WAIT' },
    ],
  };
  assert.deepEqual(verifyPayload(base), []);

  const dup = { ...base, decisions: [...base.decisions, { ...base.decisions[0] }] };
  assert.ok(verifyPayload(dup).some((f) => /duplicate decision key/.test(f)));

  const badEntry = { ...base, decisions: [{ ...base.decisions[0], entryResult: 'LONG' }] };
  assert.ok(verifyPayload(badEntry).some((f) => /NO_TRADE must not carry an entry/.test(f)));
});

// --- 6. Dedupe + catch-up ordering ----------------------------------------

test('decisions dedupe by symbol + close timestamp', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const d = (sym, at, entryResult = 'NO_SIGNAL') => ({ sym, at, strategy: 'NO_TRADE', reason_code: 'MIXED_CONTEXT', entryResult });
  const first = mergeDecisions([], [d('BTC', '2026-01-01T04:00:00Z'), d('BTC', '2026-01-01T08:00:00Z')], now);
  assert.equal(first.added, 2);
  const second = mergeDecisions(first.decisions, [d('BTC', '2026-01-01T04:00:00Z'), d('BTC', '2026-01-01T08:00:00Z')], now);
  assert.equal(second.added, 0);
  assert.equal(second.decisions.length, 2);
  assert.deepEqual(new Set(second.decisions.map((x) => x.key)), new Set([
    'BTC@2026-01-01T04:00:00Z', 'BTC@2026-01-01T08:00:00Z',
  ]));
  assert.equal(decisionKey('BTC', '2026-01-01T04:00:00Z'), 'BTC@2026-01-01T04:00:00Z');
});

test('missed closes are replayed in time order with only data available then', () => {
  const s = scenario('donchian');
  const donCalls = [];
  const revCalls = [];
  // Start several bars before the last close so the replay produces a sequence
  // of decisions, like a job that missed earlier runs.
  const startMs = s.barsBySym.BTC[s.fireIndex - 4].t;
  const out = runChooser({
    now: s.now,
    barsBySym: s.barsBySym,
    dailyBySym: s.dailyBySym,
    startMs,
    strategyFactory: makeFactory({ donDir: 0, revDir: 0, fireIndex: s.fireIndex, donCalls, revCalls }),
  });
  assert.equal(out.status, 'OK');
  const ats = out.decisions.map((d) => Date.parse(d.at));
  assert.deepEqual(ats, [...ats].sort((a, b) => a - b));
  // Each decision's context close is the close of the bar that had just closed.
  for (const d of out.decisions) {
    assert.equal(d.context.closeT, d.at);
    assert.ok(Date.parse(d.context.h4AsOf) <= Date.parse(d.at));
  }
  // A decision is older than one 4H interval relative to now -> catch-up.
  const oldest = out.decisions[0];
  assert.equal(oldest.catchUp, Date.parse(oldest.at) < s.now - H4);
});

test('rerunning the same closes adds no duplicate decisions', () => {
  const s = scenario('donchian');
  const donCalls = [];
  const revCalls = [];
  const factory = makeFactory({ donDir: 1, revDir: 0, fireIndex: s.fireIndex, donCalls, revCalls });
  const first = runChooser({
    now: s.now, barsBySym: s.barsBySym, dailyBySym: s.dailyBySym, startMs: s.startMs, strategyFactory: factory,
  });
  const state = { payload: first.payload, decisions: first.decisions, lastGoodAt: new Date(s.now).toISOString() };
  const second = runChooser({
    now: s.now, barsBySym: s.barsBySym, dailyBySym: s.dailyBySym, startMs: s.startMs,
    previousState: state, strategyFactory: factory,
  });
  assert.equal(second.added, 0);
  assert.equal(second.decisions.length, first.decisions.length);
  assert.equal(new Set(second.decisions.map((d) => d.key)).size, second.decisions.length);
});

// --- 7. Export / dashboard view -------------------------------------------

test('runner exports a verified dashboard view with per-symbol snapshots', () => {
  const s = scenario('donchian');
  const donCalls = [];
  const revCalls = [];
  const out = runChooser({
    now: s.now, barsBySym: s.barsBySym, dailyBySym: s.dailyBySym, startMs: s.startMs,
    strategyFactory: makeFactory({ donDir: 1, revDir: 0, fireIndex: s.fireIndex, donCalls, revCalls }),
  });
  assert.equal(out.status, 'OK');
  assert.deepEqual(verifyPayload(out.payload), []);
  assert.equal(out.payload.status, 'OK');
  assert.equal(out.payload.experimental, true);
  assert.equal(out.payload.paperOnly, true);
  assert.equal(out.payload.unvalidated, true);
  assert.equal(out.payload.chooserVersion, CHOOSER_VERSION);
  for (const sym of ['BTC', 'ETH']) {
    const s2 = out.payload.symbols[sym];
    assert.ok(s2.lastCandle.closeT);
    assert.ok(s2.context);
    assert.ok(s2.decision);
    assert.ok(Array.isArray(s2.recent));
    assert.ok(['WAIT', 'NO_SIGNAL', 'PENDING', 'FILLED', 'BLOCKED', 'HELD', 'NO_DATA'].includes(s2.status));
  }
  assert.ok(Array.isArray(out.payload.decisions));
  assert.ok(out.payload.recentDecisions.length > 0);
  assert.ok(out.payload.catchUp.note);
});

// --- 8. Demo ---------------------------------------------------------------

test('labelled demo covers both selections, no fallback, stale, fill, and rerun', () => {
  const r = runDemo();
  assert.equal(r.demo, true);
  assert.match(r.label, /DEMO FIXTURES/);
  assert.equal(r.allPassed, true, JSON.stringify(r.cases, null, 2));
  assert.equal(r.cases.donchianSignal.decision.strategy, 'DONCHIAN_4H');
  assert.equal(r.cases.donchianSignal.decision.entryResult, 'LONG');
  assert.equal(r.cases.donchianSignal.fill.side, 'LONG');
  assert.equal(r.cases.reversalSignal.decision.strategy, 'FAILED_BREAKOUT_REVERSAL');
  assert.equal(r.cases.reversalSignal.decision.entryResult, 'SHORT');
  assert.equal(r.cases.reversalSignal.fill.side, 'SHORT');
  assert.equal(r.cases.selectedNoSignal.reversalEntryCalls, 0);
  assert.equal(r.cases.noTrade.donchianEntryCalls, 0);
  assert.equal(r.cases.noTrade.reversalEntryCalls, 0);
  assert.equal(r.cases.staleVsNoTrade.distinct, true);
  assert.equal(r.cases.rerunNoDuplicate.addedOnRerun, 0);
});

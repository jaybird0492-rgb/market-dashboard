// Observation/execution split, exit reasons, and the audited regression window.
//
// The market observation is recorded on every completed 4H close, including
// while a position is open. Execution still replays every closed bar in order.
// This file proves the split with the real chooser strategies, real entry/exit
// code, and the real live CSVs. It also pins the old-vs-new economics captured
// from the pre-release engine over 2026-11-27 16:00Z → 2026-12-04 00:00Z.
//
// Run: node --test test/observation_split.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { loadLiveBars, closedBars, H4, DAY } = require('../scripts/v2_paper_rev.js');
const { runPortfolio } = require('../scripts/v2_portfolio.js');
const { makeChooserStrat } = require('../scripts/v2_chooser_strat.js');
const { runChooser, CHOOSER_START_MS } = require('../scripts/v2_chooser_paper.js');
const { buildPayload } = require('../scripts/v2_paperlib.js');
const { buildCandlePayload, verifyCandlePayload } = require('../scripts/v2_export_candles.js');
const { FUT } = require('../scripts/v2_timeframes.js');

const CUTOFF = Date.parse('2026-12-04T00:00:00Z');
const REGRESSION_START = Date.parse('2026-11-27T16:00:00Z');

function liveInputs(cutoff = CUTOFF) {
  const bars = {};
  const daily = {};
  for (const sym of ['BTC', 'ETH']) {
    bars[sym] = closedBars(loadLiveBars(sym, '4h'), H4, cutoff);
    daily[sym] = closedBars(loadLiveBars(sym, '1d'), DAY, cutoff);
  }
  return { bars, daily };
}

function replay({ bars, daily }, startMs, maxHoldBars = 360) {
  const strategies = {};
  const res = runPortfolio(bars, {
    allowShort: true,
    startMs,
    makeStrat: (sym, b, i) => {
      const s = makeChooserStrat(sym, b, i, { dailyBars: daily[sym] });
      strategies[sym] = s;
      return s;
    },
    maxHoldBars,
    ...FUT,
  });
  return { res, strategies };
}

function flatBars(n, price = 100) {
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  return Array.from({ length: n }, (_, i) => ({
    t: t0 + i * H4,
    open: price,
    high: price + 0.05,
    low: price - 0.05,
    close: price,
  }));
}

// The live 4H feed is a rolling 1500-bar window, so a pinned historical replay
// stops being testable once the window rolls past it. Skip with a clear reason
// instead of failing the publisher months later; the release-time run proved it.
function coversWindow(bars, startMs, endMs) {
  if (!bars || !bars.length) return false;
  return bars[0].t <= startMs && bars[bars.length - 1].t + H4 >= endMs;
}

test('audited regression: same fills, stop, sizing and equity; held observations added', (t) => {
  const inputs = liveInputs();
  if (!coversWindow(inputs.bars.BTC, REGRESSION_START, CUTOFF) || !coversWindow(inputs.bars.ETH, REGRESSION_START, CUTOFF)) {
    t.skip('live 4H window no longer covers the 2026-11-27 → 2026-12-04 audited regression');
    return;
  }
  const { res, strategies } = replay(inputs, REGRESSION_START);

  // Old-vs-new regression output for this exact window (pre-release engine).
  assert.equal(res.trades.length, 0);
  assert.equal(res.pending.length, 0);
  assert.equal(res.openPositions.length, 1);
  const p = res.openPositions[0];
  assert.equal(p.sym, 'ETH');
  assert.equal(p.dir, -1);
  assert.equal(new Date(p.entryT).toISOString(), '2026-12-03T08:00:00.000Z');
  assert.equal(+p.entryFill.toFixed(2), 1577.39);
  assert.equal(+p.stop.toFixed(2), 1668.78);
  assert.equal(+p.qty.toFixed(8), 0.82067254);
  assert.equal(+p.riskUsd.toFixed(2), 75);
  assert.equal(+res.finalEquity.toFixed(2), 10000);
  assert.equal(+res.mtmEquity.toFixed(2), 9969.58);

  for (const sym of ['BTC', 'ETH']) {
    const obs = strategies[sym].observations;
    assert.equal(obs.length, 38, `${sym}: one observation per completed 4H close in the window`);
    assert.equal(new Set(obs.map((d) => d.at)).size, obs.length, `${sym}: no duplicate observation timestamps`);
    for (let i = 1; i < obs.length; i++) {
      assert.equal(Date.parse(obs[i].at) - Date.parse(obs[i - 1].at), H4, `${sym}: observations are 4H apart`);
    }
  }

  const eth = new Map(strategies.ETH.observations.map((d) => [d.at, d]));
  for (const at of ['2026-12-03T12:00:00.000Z', '2026-12-03T16:00:00.000Z', '2026-12-03T20:00:00.000Z', '2026-12-04T00:00:00.000Z']) {
    const d = eth.get(at);
    assert.ok(d, `missing held observation at ${at}`);
    assert.equal(d.entryEvaluated, false, `held observation ${at} must not evaluate an entry`);
    assert.equal(d.entryResult, null, `held observation ${at} must not carry an entry result`);
    assert.equal(d.blockedBy, 'POSITION');
    assert.equal(d.entryCheckStatus, 'HELD_POSITION');
  }

  const entries = strategies.ETH.observations.filter((d) => d.entryResult === 'LONG' || d.entryResult === 'SHORT');
  assert.equal(entries.length, 1, 'exactly one entry evaluation produced a direction');
  assert.equal(entries[0].at, '2026-12-03T08:00:00.000Z');
  assert.equal(entries[0].entryResult, 'SHORT');
});

test('real FAILED_BREAKOUT_REVERSAL historical replay: entry, strategy exit, held observation', (t) => {
  const inputs = liveInputs();
  if (!coversWindow(inputs.bars.BTC, Date.parse('2026-10-28T16:00:00Z'), Date.parse('2026-10-29T00:00:00Z'))) {
    t.skip('live 4H window no longer covers the 2026-10-28 reversal trade');
    return;
  }
  const { res, strategies } = replay(inputs, Date.parse('2024-01-01T00:00:00Z'));
  const rev = res.trades.filter((x) => x.strategy === 'FAILED_BREAKOUT_REVERSAL');
  assert.equal(rev.length, 1, 'the labelled historical replay selects the reversal strategy exactly once');
  const t0 = rev[0];
  assert.equal(t0.sym, 'BTC');
  assert.equal(t0.dir, -1);
  assert.equal(new Date(t0.entryT).toISOString(), '2026-10-28T16:00:00.000Z');
  assert.equal(+t0.entryFill.toFixed(2), 80537.02);
  assert.equal(t0.reason, 'SIGNAL', 'the reversal exit is a strategy exit, not MAXHOLD or STOP');
  assert.ok(Number.isFinite(t0.stop), 'the closed trade keeps its actual stop');

  const held = strategies.BTC.observations.find((d) => d.at === '2026-10-28T20:00:00.000Z');
  assert.ok(held);
  assert.equal(held.blockedBy, 'POSITION');
  assert.equal(held.entryEvaluated, false);
  assert.equal(held.entryResult, null);

  // The same replay still contains the Donchian path, proving both selectable
  // strategies ran through their real entry/exit code in one pass.
  assert.ok(res.trades.some((x) => x.strategy === 'DONCHIAN_4H'));
});

test('stop exit is a real engine exit and the stop is persisted', () => {
  const bars = flatBars(40);
  bars[21] = { ...bars[21], low: 90, close: 91 };
  const strat = {
    warmup: 0,
    entryDir: (i) => (i === 20 ? 1 : 0),
    exitHit: () => false,
  };
  const res = runPortfolio({ BTC: bars }, {
    allowShort: true,
    startMs: 0,
    makeStrat: () => strat,
    maxHoldBars: 360,
    feeSide: 0,
    slipSide: 0,
    fundingDay: 0,
  });
  assert.equal(res.trades.length, 1);
  assert.equal(res.trades[0].reason, 'STOP');
  const payload = buildPayload(res, {
    strategy: 'test', rules: 'test', paperStart: new Date(0).toISOString(), startEquity: 10000, now: bars[bars.length - 1].t,
  });
  assert.equal(payload.closed[0].reason, 'STOP');
  assert.ok(Number.isFinite(payload.closed[0].stop), 'closed payload carries the actual stop');
});

test('max-hold exit is labelled MAXHOLD, not SIGNAL', () => {
  const bars = flatBars(40);
  const strat = {
    warmup: 0,
    entryDir: (i) => (i === 20 ? 1 : 0),
    exitHit: () => false,
  };
  const res = runPortfolio({ BTC: bars }, {
    allowShort: true,
    startMs: 0,
    makeStrat: () => strat,
    maxHoldBars: 2,
    feeSide: 0,
    slipSide: 0,
    fundingDay: 0,
  });
  assert.equal(res.trades.length, 1);
  assert.equal(res.trades[0].reason, 'MAXHOLD');
  const payload = buildPayload(res, {
    strategy: 'test', rules: 'test', paperStart: new Date(0).toISOString(), startEquity: 10000, now: bars[bars.length - 1].t,
  });
  assert.equal(payload.closed[0].reason, 'MAXHOLD');
  assert.ok(Number.isFinite(payload.closed[0].stop));
});

test('chooser observations dedupe and catch up in chronological order', () => {
  const inputs = liveInputs();
  const first = runChooser({
    now: CUTOFF,
    barsBySym: inputs.bars,
    dailyBySym: inputs.daily,
    startMs: CHOOSER_START_MS,
    // Pin the v1 binary engine: this is the audited pre-scoring regression.
    scoring: false,
  });
  assert.equal(first.status, 'OK');
  const state = { payload: first.payload, decisions: first.decisions, lastGoodAt: new Date(CUTOFF).toISOString() };
  const second = runChooser({
    now: CUTOFF,
    barsBySym: inputs.bars,
    dailyBySym: inputs.daily,
    startMs: CHOOSER_START_MS,
    previousState: state,
    scoring: false,
  });
  assert.equal(second.status, 'OK');
  assert.equal(second.added, 0, 'rerunning the same closes adds no observations');
  assert.equal(second.decisions.length, first.decisions.length);
  assert.equal(new Set(second.decisions.map((d) => d.key)).size, second.decisions.length);

  const ats = second.decisions.map((d) => Date.parse(d.at));
  assert.deepEqual(ats, [...ats].sort((a, b) => a - b), 'observations are chronological');
  assert.ok(second.payload.catchUp.observations > 0, 'the audit window is a catch-up replay');
  assert.equal(second.payload.dataCurrent, true);
  assert.equal(second.payload.execution.openPositions, 1);
  assert.equal(second.payload.execution.closedTrades, 0);
});

test('candle export uses the same closed-bar cutoff and validates', () => {
  const payload = buildCandlePayload({ now: CUTOFF, source: 'test' });
  assert.deepEqual(verifyCandlePayload(payload), []);
  for (const sym of ['BTC', 'ETH']) {
    assert.equal(payload.symbols[sym].lastClose, '2026-12-04T00:00:00.000Z');
    assert.ok(payload.symbols[sym].bars.length >= 2);
  }
});

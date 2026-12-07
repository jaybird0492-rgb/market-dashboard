// Tests for the range-fade strategy.
// Run: node --test test/v2_rangefade.test.mjs
//
// Pinned properties:
//   1. the detector is closed-bar: it sees only bars up to i;
//   2. a fade requires a weak trend, a range edge, a rejection candle, and a
//      close that is still inside the range;
//   3. the stop must fit: the range extreme is within 2.0 x ATR14 of the close;
//   4. long and short are exact mirrors;
//   5. the exit is the range midpoint;
//   6. the frozen rule version and thresholds do not drift silently.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { RANGE_FADE, rangeFadeSetupAt, rangeFadeStrat } = require('../scripts/v2_rangefade.js');
const { H4 } = require('../scripts/v2_chooser.js');

const T0 = Date.parse('2026-01-01T00:00:00Z');

function rangeBars({ dir = 1 } = {}) {
  const bars = [];
  for (let i = 0; i < 80; i++) {
    bars.push({ t: T0 + i * H4, open: 100, high: 105, low: 95, close: 100 });
  }
  bars.push(dir === 1
    ? { t: T0 + 80 * H4, open: 95.6, high: 96.4, low: 95.0, close: 96.2 }
    : { t: T0 + 80 * H4, open: 104.4, high: 105.0, low: 103.6, close: 103.8 });
  const ind = {
    sma50: new Array(bars.length).fill(100),
    sma200: new Array(bars.length).fill(100),
    atr: new Array(bars.length).fill(1.5),
  };
  return { bars, ind };
}

test('range fade detects a long rejection at the low edge', () => {
  const { bars, ind } = rangeBars();
  const setup = rangeFadeSetupAt(bars, ind, 80);
  assert.ok(setup);
  assert.equal(setup.dir, 1);
  assert.equal(setup.rangeLow, 95);
  assert.equal(setup.rangeHigh, 105);
  assert.equal(setup.mid, 100);

  // Closed-bar discipline: truncating to bars 0..i gives the same setup, and
  // the previous bar (no rejection candle) gives none.
  assert.deepEqual(
    rangeFadeSetupAt(bars.slice(0, 81), {
      sma50: ind.sma50.slice(0, 81),
      sma200: ind.sma200.slice(0, 81),
      atr: ind.atr.slice(0, 81),
    }, 80),
    setup,
  );
  assert.equal(rangeFadeSetupAt(bars, ind, 79), null);
});

test('range fade detects the exact short mirror', () => {
  const { bars, ind } = rangeBars({ dir: -1 });
  const setup = rangeFadeSetupAt(bars, ind, 80);
  assert.ok(setup);
  assert.equal(setup.dir, -1);
  assert.equal(setup.extreme, 105);
});

test('range fade rejects a trending market', () => {
  const { bars, ind } = rangeBars();
  ind.sma50 = new Array(bars.length).fill(102);
  ind.sma200 = new Array(bars.length).fill(100);
  assert.equal(rangeFadeSetupAt(bars, ind, 80), null);
});

test('range fade rejects a bar without a rejection wick', () => {
  const { bars, ind } = rangeBars();
  bars[80] = { ...bars[80], open: 95.9, high: 96.4, low: 95.8, close: 96.2 };
  assert.equal(rangeFadeSetupAt(bars, ind, 80), null);
});

test('range fade rejects a breakout and an extreme too far for the stop', () => {
  const { bars, ind } = rangeBars();
  bars[80] = { ...bars[80], low: 94.8, close: 94.9 };
  assert.equal(rangeFadeSetupAt(bars, ind, 80), null);

  const far = rangeBars();
  far.bars[80] = { ...far.bars[80], close: 98.0, open: 97.4, high: 98.1, low: 97.2 };
  far.ind.atr = new Array(far.bars.length).fill(0.5);
  assert.equal(rangeFadeSetupAt(far.bars, far.ind, 80), null);
});

test('range fade exits at the range midpoint', () => {
  const { bars, ind } = rangeBars();
  bars.push({ t: T0 + 81 * H4, open: 99, high: 101, low: 98, close: 100.0 });
  ind.sma50.push(100);
  ind.sma200.push(100);
  ind.atr.push(1.5);
  const strat = rangeFadeStrat(bars, ind);
  assert.equal(strat.exitHit(81, { dir: 1 }), true);
  assert.equal(strat.exitHit(81, { dir: -1 }), true);

  bars[81] = { ...bars[81], close: 99.0 };
  assert.equal(strat.exitHit(81, { dir: 1 }), false);
  assert.equal(strat.exitHit(81, { dir: -1 }), true);
});

test('the range-fade strategy exposes the frozen rule version and thresholds', () => {
  assert.equal(RANGE_FADE.version, 'range-fade@2026-12-07-v1');
  assert.equal(RANGE_FADE.rangeBars, 50);
  assert.equal(RANGE_FADE.maxSlowGap, 0.015);
  assert.equal(RANGE_FADE.maxExtension, 0.05);
  assert.equal(RANGE_FADE.edgeFrac, 0.15);
  assert.equal(RANGE_FADE.wickFrac, 0.35);
});

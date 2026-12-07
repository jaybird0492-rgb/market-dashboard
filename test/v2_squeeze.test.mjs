// Tests for the volatility-squeeze breakout strategy.
// Run: node --test test/v2_squeeze.test.mjs
//
// Pinned properties:
//   1. the squeeze detector is closed-bar: it sees only bars up to i;
//   2. a breakout without prior ATR%/bandwidth compression is rejected;
//   3. a compressed range without a close beyond the short range is rejected;
//   4. long and short are exact mirrors;
//   5. the exit is the opposite short channel;
//   6. the frozen rule version and thresholds do not drift silently.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SQUEEZE, bandwidthAt, squeezeSetupAt, squeezeBreakoutStrat } = require('../scripts/v2_squeeze.js');
const { H4 } = require('../scripts/v2_chooser.js');

const T0 = Date.parse('2026-01-01T00:00:00Z');

// 80 wide bars then 30 tight bars. The tight tail is the squeeze; the breakout
// bar is appended by the caller.
function squeezeBars({ dir = 1 } = {}) {
  const bars = [];
  const atr = [];
  for (let i = 0; i < 80; i++) {
    bars.push({ t: T0 + i * H4, open: 100, high: 105, low: 95, close: 100 });
    atr.push(5);
  }
  for (let i = 80; i < 110; i++) {
    bars.push({ t: T0 + i * H4, open: 100, high: 100.5, low: 99.5, close: 100 });
    atr.push(0.4);
  }
  bars.push({
    t: T0 + 110 * H4,
    open: 100,
    high: dir === 1 ? 101.2 : 100.1,
    low: dir === 1 ? 99.9 : 98.8,
    close: dir === 1 ? 101.0 : 99.0,
  });
  atr.push(0.4);
  return { bars, ind: { atr } };
}

test('squeeze detects a long breakout after compression', () => {
  const { bars, ind } = squeezeBars();
  const setup = squeezeSetupAt(bars, ind, 110);
  assert.ok(setup);
  assert.equal(setup.dir, 1);
  assert.equal(setup.breakoutLevel, 100.5);
  assert.equal(setup.squeezeFrom, 104);
  assert.equal(setup.squeezeTo, 109);

  // Closed-bar discipline: truncating to bars 0..i gives the same setup, and
  // the previous bar (no breakout yet) gives none.
  assert.deepEqual(squeezeSetupAt(bars.slice(0, 111), { atr: ind.atr.slice(0, 111) }, 110), setup);
  assert.equal(squeezeSetupAt(bars, ind, 109), null);
});

test('squeeze detects the exact short mirror', () => {
  const { bars, ind } = squeezeBars({ dir: -1 });
  const setup = squeezeSetupAt(bars, ind, 110);
  assert.ok(setup);
  assert.equal(setup.dir, -1);
  assert.equal(setup.breakoutLevel, 99.5);
});

test('squeeze rejects a breakout without prior compression', () => {
  const { bars, ind } = squeezeBars();
  // Widen ATR on the six bars before the breakout: no squeeze, no setup.
  for (let k = 104; k <= 109; k++) ind.atr[k] = 5;
  assert.equal(squeezeSetupAt(bars, ind, 110), null);
});

test('squeeze rejects a compressed range without a breakout', () => {
  const { bars, ind } = squeezeBars();
  bars[110] = { ...bars[110], close: 100.4 };
  assert.equal(squeezeSetupAt(bars, ind, 110), null);
});

test('squeeze exit is the opposite short channel only', () => {
  const { bars, ind } = squeezeBars();
  bars.push({ t: T0 + 111 * H4, open: 100, high: 100.2, low: 98.8, close: 99.0 });
  ind.atr.push(0.4);
  const long = squeezeBreakoutStrat(bars, ind);
  assert.equal(long.exitHit(111, { dir: 1 }), true);
  assert.equal(long.exitHit(111, { dir: -1 }), false);

  const shortBars = squeezeBars({ dir: -1 });
  shortBars.bars.push({ t: T0 + 111 * H4, open: 100, high: 101.2, low: 99.8, close: 101.0 });
  shortBars.ind.atr.push(0.4);
  const short = squeezeBreakoutStrat(shortBars.bars, shortBars.ind);
  assert.equal(short.exitHit(111, { dir: -1 }), true);
  assert.equal(short.exitHit(111, { dir: 1 }), false);
});

test('bandwidth is a closed-bar 20-bar range fraction', () => {
  const { bars } = squeezeBars();
  assert.equal(bandwidthAt(bars, 109, 20), 0.01);
  assert.equal(bandwidthAt(bars, 10, 20), null);
});

test('the squeeze strategy exposes the frozen rule version and thresholds', () => {
  assert.equal(SQUEEZE.version, 'squeeze-breakout@2026-12-07-v1');
  assert.equal(SQUEEZE.atrPctFactor, 0.8);
  assert.equal(SQUEEZE.rangeFactor, 0.8);
  assert.equal(SQUEEZE.squeezeBars, 6);
  assert.equal(SQUEEZE.breakoutBars, 10);
  assert.equal(SQUEEZE.exitChannel, 10);
});

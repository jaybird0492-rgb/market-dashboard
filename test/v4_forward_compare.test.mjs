// Tests for the prospective v4-runner-up forward paper comparison.
// Run: node --test test/v4_forward_compare.test.mjs
//
// Pinned properties:
//   1. the prospective start is registered before the first eligible close and
//      both isolated accounts start flat at $10,000;
//   2. historical bars warm indicators only; forward decisions/trades start at
//      the frozen first eligible close;
//   3. both accounts process the same new closes, with idempotent reruns and
//      conflict-safe merges;
//   4. account state/logs stay isolated; production data/v2, web/data and
//      workflows stay untouched;
//   5. synthetic execution is deterministic and reports costs/drawdown;
//   6. stale/missed-data and failed runs are tracked separately from genuine
//      NO_SIGNAL / NO_TRADE observations and do not advance decisions;
//   7. day-rate/dry-spell/paired metrics use only complete OK-data UTC days;
//   8. runner-up signals/fills/trades are separated from first-choice entries
//      and keep the firing detector as owner; fallback displacement is tracked;
//   9. the verifier rejects duplicates, paired-close mismatches, historical
//      leakage and cross-account records.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const fc = require('../scripts/v4_forward_compare.js');
const { CHOOSER_VERSION } = require('../scripts/v2_chooser.js');
const { V4_CHOOSER_VERSION, RUNNER_UP_VERSION } = require('../scripts/v4_runner_up_strat.js');
const { FUT } = require('../scripts/v2_timeframes.js');

const H4 = 144e5;
const DAY = 864e5;
const INIT_NOW = Date.parse('2026-12-20T15:00:00Z');
const FIRST_CLOSE = '2026-12-21T00:00:00.000Z';
const FRESH_NOW = Date.parse('2026-12-21T12:05:00Z');
const LATE_NOW = Date.parse('2027-01-15T12:05:00Z');
const ANCHOR_DAY = Date.UTC(2026, 0, 1);

const iso = (ms) => new Date(ms).toISOString();
const r2 = (v) => +v.toFixed(2);
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'v4-forward-'));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
const readJsonl = (file) => (fs.existsSync(file)
  ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  : []);

function mkBar(t, close, open, rangePct) {
  return {
    t,
    open,
    high: Math.max(open, close) * (1 + rangePct),
    low: Math.min(open, close) * (1 - rangePct),
    close,
  };
}

// Absolute-time-anchored synthetic feed: overlapping timestamps are identical
// across different `now` values, so sequential or single runs replay the same
// past candles. Prices are rounded to cents so results are identical across
// Node/V8 versions (unrounded compounding can flip strict gates in the last
// bit). Deterministic dips after warmup exercise stops and closed trades
// without introducing randomness.
const K0 = Math.round(ANCHOR_DAY / H4);
function price4h(t) {
  const k = Math.round(t / H4);
  const phase = ((k % 70) + 70) % 70;
  const dip = phase === 0 || phase === 1 ? 0.88 : 1;
  return Math.round(100 * Math.pow(1.006, k - K0) * dip * 100) / 100;
}
function priceDaily(t) {
  const k = Math.round((t - ANCHOR_DAY) / DAY);
  const phase = ((k % 90) + 90) % 90;
  return Math.round(100 * Math.pow(1.0015, k) * (phase < 3 ? 0.88 : 1) * 100) / 100;
}
function makeFeed(now, { n4 = 500, nD = 300 } = {}) {
  const latest4 = Math.floor(now / H4) * H4 - H4;
  const latestD = Math.floor(now / DAY) * DAY - DAY;
  const barsBySym = {};
  const dailyBySym = {};
  for (const sym of ['BTC', 'ETH']) {
    const bars = [];
    for (let i = 0; i < n4; i++) {
      const t = latest4 - (n4 - 1 - i) * H4;
      const open = i ? price4h(t - H4) : price4h(t);
      bars.push(mkBar(t, price4h(t), open, 0.005));
    }
    barsBySym[sym] = bars;
    const daily = [];
    for (let i = 0; i < nD; i++) {
      const t = latestD - (nD - 1 - i) * DAY;
      const open = i ? priceDaily(t - DAY) : priceDaily(t);
      daily.push(mkBar(t, priceDaily(t), open, 0.02));
    }
    dailyBySym[sym] = daily;
  }
  return { barsBySym, dailyBySym };
}

function initAt(now = INIT_NOW) {
  const dir = tmpDir();
  const out = fc.initializeForward({ outDir: dir, now });
  return { dir, out };
}

function accountState(dir, version) {
  return readJson(fc.accountPaths(dir, version).state);
}

function snapshotTree(root) {
  const out = {};
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else {
        const rel = path.relative(root, p).split(path.sep).join('/');
        out[rel] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      }
    }
  };
  walk(root);
  return out;
}

// --- 1. Frozen start registration -----------------------------------------

test('start is registered before the first close and both isolated accounts start flat at $10,000', () => {
  const dir = tmpDir();
  const out = fc.initializeForward({ outDir: dir, now: INIT_NOW });
  assert.equal(out.status, 'WAITING_FOR_START');

  const startPath = fc.comparisonPaths(dir).start;
  const start = readJson(startPath);
  assert.equal(start.registeredAt, iso(INIT_NOW));
  assert.ok(Date.parse(start.registeredAt) < fc.FIRST_DECISION_MS);
  assert.equal(start.firstEligibleDecisionClose, FIRST_CLOSE);
  assert.equal(start.firstEligibleBarOpen, '2026-12-20T20:00:00.000Z');
  assert.equal(start.startEquity, 10000);
  assert.deepEqual(start.reviewCheckpoint, {
    primaryMonths: 6,
    primaryAt: '2027-06-21T00:00:00.000Z',
    finalMonths: 12,
    finalAt: '2027-12-21T00:00:00.000Z',
  });
  assert.deepEqual(start.accounts.v3.stateFile, 'data/v4/forward/accounts/v3/state.json');
  assert.deepEqual(start.accounts.v4.stateFile, 'data/v4/forward/accounts/v4/state.json');

  for (const version of ['v3', 'v4']) {
    const st = accountState(dir, version);
    assert.equal(st.accountId, version);
    assert.equal(st.paperOnly, true);
    assert.equal(st.accountKind, version === 'v3' ? 'v3_shadow_comparison' : 'v4_experimental_paper');
    assert.equal(st.version.chooserVersion, version === 'v3' ? CHOOSER_VERSION : V4_CHOOSER_VERSION);
    assert.equal(st.version.fallbackEnabled, version === 'v4');
    assert.deepEqual(st.decisions, []);
    assert.deepEqual(st.closedTrades, []);
    assert.deepEqual(st.openPositions, []);
    assert.deepEqual(st.pending, []);
    assert.deepEqual(st.processedCloses, {});
    assert.equal(st.lastStatus, 'WAITING_FOR_START');
    assert.equal(st.execution.netRealizedPnlUsd, 0);
    assert.equal(st.execution.netRealizedPct, 0);
    assert.equal(st.execution.netMtmPnlUsd, 0);
    assert.equal(st.execution.netMtmPct, 0);
    assert.equal(st.execution.maxDrawdownPct, 0);
    assert.equal(st.execution.finalRealizedEquity, 10000);
    assert.equal(st.execution.mtmEquity, 10000);
    assert.equal(fs.existsSync(fc.accountPaths(dir, version).trades), true);
    assert.equal(fs.existsSync(fc.accountPaths(dir, version).runs), true);
  }
  assert.deepEqual(fc.verifyForwardOutputs(dir), []);

  // Re-running init before the first close preserves the registered start.
  const again = fc.initializeForward({ outDir: dir, now: INIT_NOW + 3600e3 });
  assert.equal(again.status, 'WAITING_FOR_START');
  assert.equal(again.start.registeredAt, iso(INIT_NOW));
  assert.equal(readJson(startPath).registeredAt, iso(INIT_NOW));

  // Prospective registration refuses to backdate after the first eligible close.
  assert.throws(
    () => fc.initializeForward({ outDir: tmpDir(), now: fc.FIRST_DECISION_MS }),
    /refusing to backdate/,
  );
  assert.throws(
    () => fc.initializeForward({ outDir: tmpDir(), now: INIT_NOW, registeredAt: FIRST_CLOSE }),
    /invalid registration time/,
  );
});

// --- 2. Forward-only filtering --------------------------------------------

test('historical bars warm indicators only; replay counts decisions and trades from the first eligible close', () => {
  const { barsBySym, dailyBySym } = makeFeed(FRESH_NOW);
  const r3 = fc.runVersionReplay('v3', barsBySym, dailyBySym);
  const r4 = fc.runVersionReplay('v4', barsBySym, dailyBySym);
  const expectedCloses = [
    '2026-12-21T00:00:00.000Z',
    '2026-12-21T04:00:00.000Z',
    '2026-12-21T08:00:00.000Z',
    '2026-12-21T12:00:00.000Z',
  ];
  for (const [version, run] of [['v3', r3], ['v4', r4]]) {
    assert.ok(run.observations.length > 0);
    assert.ok(run.observations.every((d) => Date.parse(d.at) >= fc.FIRST_DECISION_MS));
    assert.ok(run.observations.every((d) => d.accountId === version));
    assert.ok(run.observations.every((d) => d.dataStatus === 'OK'));
    const ats = [...new Set(run.observations.map((d) => d.at))].sort();
    assert.deepEqual(ats, expectedCloses);
    assert.equal(run.observations.length, expectedCloses.length * 2);
    assert.deepEqual(
      run.observations.map((d) => d.key).sort(),
      expectedCloses.flatMap((at) => [`BTC@${at}`, `ETH@${at}`]).sort(),
    );
    assert.ok(run.res.trades.every((t) => t.entryT >= fc.FIRST_DECISION_MS));
    assert.ok(run.res.openPositions.every((p) => p.entryT >= fc.FIRST_DECISION_MS));
    assert.ok(run.res.pending.every((p) => p.nextOpenT >= fc.FIRST_DECISION_MS));
  }
  // The 500-bar feed contains 500 completed 4H bars per symbol; only the four
  // closes at/after the first eligible close are counted prospectively.
  assert.equal(barsBySym.BTC.length, 500);
  assert.ok(r3.observations.length < barsBySym.BTC.length * 2);
  assert.ok(r4.observations.every((d) => d.runnerUpVersion === RUNNER_UP_VERSION));
  assert.ok(r4.observations.every((d) => d.fallbackEnabled === true));
  assert.ok(r4.observations.every((d) => d.chooserVersion === V4_CHOOSER_VERSION));
  assert.ok(r3.observations.every((d) => d.chooserVersion === CHOOSER_VERSION));
});

// --- 3. Paired processing, idempotency, conflict immutability --------------

test('both accounts process the same new closes; reruns add no duplicates and conflicts never overwrite', () => {
  const { dir } = initAt();
  const out = fc.executeForward({ outDir: dir, now: FRESH_NOW, ...makeFeed(FRESH_NOW) });
  assert.equal(out.status, 'OK');

  const v3 = accountState(dir, 'v3');
  const v4 = accountState(dir, 'v4');
  const keys3 = v3.decisions.map((d) => d.key);
  const keys4 = v4.decisions.map((d) => d.key);
  assert.equal(keys3.length, 8);
  assert.equal(keys4.length, 8);
  assert.equal(new Set(keys3).size, 8);
  assert.equal(new Set(keys4).size, 8);
  assert.deepEqual(keys3, keys4);
  assert.deepEqual(v3.processedCloses, v4.processedCloses);
  assert.deepEqual(v3.processedCloses, {
    BTC: '2026-12-21T12:00:00.000Z',
    ETH: '2026-12-21T12:00:00.000Z',
  });
  assert.ok(v3.decisions.every((d) => d.accountId === 'v3' && d.chooserVersion === CHOOSER_VERSION));
  assert.ok(v4.decisions.every((d) => d.accountId === 'v4' && d.chooserVersion === V4_CHOOSER_VERSION));
  assert.ok(v3.openPositions.length + v4.openPositions.length > 0, 'feed must exercise open positions');
  assert.deepEqual(fc.verifyForwardOutputs(dir), []);

  const out2 = fc.executeForward({ outDir: dir, now: FRESH_NOW, ...makeFeed(FRESH_NOW) });
  assert.equal(out2.status, 'OK');
  for (const version of ['v3', 'v4']) {
    const before = version === 'v3' ? v3 : v4;
    const after = accountState(dir, version);
    assert.deepEqual(after.decisions.map((d) => d.key), before.decisions.map((d) => d.key));
    assert.equal(after.decisions.length, before.decisions.length);
    assert.equal(after.closedTrades.length, before.closedTrades.length);
    assert.equal(after.openPositions.length, before.openPositions.length);
    assert.equal(after.pending.length, before.pending.length);
    assert.equal(after.lastMerge.decisionsAdded, 0);
    assert.equal(after.lastMerge.duplicateDecisionsSeen, before.decisions.length);
    assert.equal(after.lastMerge.decisionConflicts, 0);
    assert.equal(after.lastMerge.tradesAdded, 0);
    assert.equal(after.lastMerge.tradeConflicts, 0);
  }
  assert.deepEqual(fc.verifyForwardOutputs(dir), []);

  // Existing first-seen decisions/trades are immutable on conflicting input.
  const merged = fc.mergeDecisions(
    [{ key: 'BTC@x', sym: 'BTC', at: 'x', entryResult: 'LONG', strategy: 'DONCHIAN_4H' }],
    [{ key: 'BTC@x', sym: 'BTC', at: 'x', entryResult: 'SHORT', strategy: 'SQUEEZE_BREAKOUT', accountId: 'v4' }],
    '2026-12-22T00:00:00.000Z',
  );
  assert.equal(merged.added, 0);
  assert.equal(merged.duplicates, 1);
  assert.equal(merged.conflicts, 1);
  assert.equal(merged.decisions.length, 1);
  assert.equal(merged.decisions[0].entryResult, 'LONG');
  assert.equal(merged.decisions[0].strategy, 'DONCHIAN_4H');
  assert.equal(merged.decisions[0].accountId, undefined);
  assert.equal(merged.decisions[0].conflict, true);
  assert.deepEqual(merged.decisions[0].conflictFields.sort(), ['entryResult', 'strategy']);

  const mergedTrades = fc.mergeTrades(
    [{ tradeId: 'T1', sym: 'BTC', entryT: 1, pnl: 5 }],
    [{ tradeId: 'T1', sym: 'BTC', entryT: 1, pnl: 9 }],
    '2026-12-22T00:00:00.000Z',
  );
  assert.equal(mergedTrades.added, 0);
  assert.equal(mergedTrades.duplicates, 1);
  assert.equal(mergedTrades.conflicts, 1);
  assert.equal(mergedTrades.trades.length, 1);
  assert.equal(mergedTrades.trades[0].pnl, 5);
  assert.equal(mergedTrades.trades[0].conflict, true);
  assert.deepEqual(mergedTrades.trades[0].conflictFields, ['pnl']);
});

// --- 4. Isolation + production untouched ----------------------------------

test('accounts stay isolated in their own directories and production data/workflow files are untouched', () => {
  const prodRoots = [
    path.join(fc.ROOT, 'data', 'v2'),
    path.join(fc.ROOT, 'web', 'data'),
    path.join(fc.ROOT, 'data', 'v4', 'forward'),
  ];
  const before = prodRoots.map((p) => snapshotTree(p));
  const workflowPath = path.join(fc.ROOT, '.github', 'workflows', 'update.yml');
  const workflowBefore = crypto.createHash('sha256').update(fs.readFileSync(workflowPath)).digest('hex');

  const { dir } = initAt();
  const out = fc.executeForward({ outDir: dir, now: FRESH_NOW, ...makeFeed(FRESH_NOW) });
  assert.equal(out.status, 'OK');

  for (const version of ['v3', 'v4']) {
    const other = version === 'v3' ? 'v4' : 'v3';
    const st = accountState(dir, version);
    assert.equal(st.accountId, version);
    assert.ok(st.decisions.every((d) => d.accountId === version));
    assert.ok(st.closedTrades.every((t) => t.accountId === version));
    assert.ok(st.openPositions.every((p) => p.accountId === version));
    assert.ok(st.pending.every((p) => p.accountId === version));
    const tradeRows = readJsonl(fc.accountPaths(dir, version).trades);
    const runRows = readJsonl(fc.accountPaths(dir, version).runs);
    assert.ok(tradeRows.every((t) => t.accountId === version));
    assert.ok(runRows.every((r) => r.accountId === version && r.version === version));
    assert.ok(!JSON.stringify(st).includes(`"accountId": "${other}"`));
    assert.ok(fs.existsSync(fc.accountPaths(dir, version).state));
    assert.equal(path.dirname(fc.accountPaths(dir, version).state).includes(path.join('accounts', version)), true);
  }
  assert.deepEqual(fc.verifyForwardOutputs(dir), []);

  // No production directory or workflow file was written by the isolated run.
  const after = prodRoots.map((p) => snapshotTree(p));
  assert.deepEqual(after, before);
  const workflowAfter = crypto.createHash('sha256').update(fs.readFileSync(workflowPath)).digest('hex');
  assert.equal(workflowAfter, workflowBefore);
});

// --- 5. Deterministic synthetic execution + accounting --------------------

test('synthetic forward execution is deterministic and reports costs, fills and drawdown consistently', () => {
  const dirA = initAt().dir;
  const dirB = initAt().dir;
  const outA = fc.executeForward({ outDir: dirA, now: LATE_NOW, ...makeFeed(LATE_NOW) });
  const outB = fc.executeForward({ outDir: dirB, now: LATE_NOW, ...makeFeed(LATE_NOW) });
  assert.equal(outA.status, 'OK');
  assert.equal(outB.status, 'OK');

  for (const version of ['v3', 'v4']) {
    const a = accountState(dirA, version);
    const b = accountState(dirB, version);
    assert.deepEqual(a, b);
    assert.deepEqual(readJsonl(fc.accountPaths(dirA, version).trades), readJsonl(fc.accountPaths(dirB, version).trades));
    assert.deepEqual(readJsonl(fc.accountPaths(dirA, version).runs), readJsonl(fc.accountPaths(dirB, version).runs));
  }
  assert.deepEqual(outA.report, outB.report);
  assert.deepEqual(fc.verifyForwardOutputs(dirA), []);
  assert.deepEqual(fc.verifyForwardOutputs(dirB), []);

  for (const version of ['v3', 'v4']) {
    const st = accountState(dirA, version);
    const run = version === 'v3' ? outA.runs.v3 : outA.runs.v4;
    const ex = st.execution;
    assert.ok(st.closedTrades.length > 0, 'late feed must include closed trades');
    assert.ok(st.openPositions.length > 0, 'late feed must include open positions');
    assert.ok(st.decisions.length >= 12);
    assert.equal(ex.closedTrades, st.closedTrades.length);
    assert.equal(ex.openPositions, st.openPositions.length);
    assert.equal(ex.pendingEntries, st.pending.length);
    assert.equal(ex.netRealizedPnlUsd, r2(run.res.finalEquity - 10000));
    assert.equal(ex.netRealizedPct, r2(((run.res.finalEquity - 10000) / 10000) * 100));
    const openUnreal = st.openPositions.reduce((s, p) => s + (p.unrealPnl || 0), 0);
    assert.equal(ex.openUnrealizedPnlUsd, r2(openUnreal));
    assert.equal(ex.netMtmPnlUsd, r2(run.res.finalEquity + openUnreal - 10000));
    assert.equal(ex.mtmEquity, r2(run.res.finalEquity + openUnreal));
    assert.ok(Number.isFinite(ex.maxDrawdownPct));
    assert.ok(ex.maxDrawdownPct <= 0);
    assert.ok(ex.maxDrawdownPct < 0, 'feed must exercise a drawdown');
    assert.deepEqual(st.source.costs, FUT);
    for (const t of st.closedTrades) {
      assert.ok(t.entryT >= fc.FIRST_DECISION_MS);
      assert.ok(t.exitT >= t.entryT);
      assert.ok(t.fees > 0);
      assert.ok(t.funding >= 0);
      assert.ok(Math.abs(t.pnl - (t.gross - t.fees - t.funding)) < 1e-6);
    }
    for (const p of st.openPositions) {
      assert.ok(p.entryT >= fc.FIRST_DECISION_MS);
      assert.ok(Number.isFinite(p.unrealPnl));
    }
  }
  assert.deepEqual(accountState(dirA, 'v3').source.costs, accountState(dirA, 'v4').source.costs);
});

// --- 6. Stale/failed runs vs genuine observations --------------------------

test('stale data and failed runs are tracked separately and never advance decisions or look like no-signal days', () => {
  const { dir } = initAt();
  const staleFeed = makeFeed(FRESH_NOW - DAY);
  const stale = fc.executeForward({ outDir: dir, now: FRESH_NOW, ...staleFeed });
  assert.equal(stale.status, 'STALE_DATA');
  assert.equal(stale.report.status, 'STALE_DATA');
  assert.equal(stale.report.dataQuality.dataFailureRuns, 1);
  assert.equal(stale.report.dataQuality.failedRuns, 0);

  for (const version of ['v3', 'v4']) {
    const st = accountState(dir, version);
    assert.equal(st.lastStatus, 'STALE_DATA');
    assert.deepEqual(st.decisions, []);
    assert.equal(st.lastFailure.status, 'STALE_DATA');
    assert.equal(st.lastFailure.dataFailure, true);
    assert.equal(st.lastFailure.failedRun, false);
    assert.equal(stale.report.accounts[version].observations.total, 0);
    assert.equal(stale.report.accounts[version].signalsTotal, 0);
    assert.equal(stale.report.accounts[version].dataFailureRuns, 1);
    assert.equal(stale.report.accounts[version].failedRuns, 0);
    assert.equal(stale.report.accounts[version].observationsBreakdown.noData, 0);
  }
  assert.equal(stale.report.accounts.v3.dayMetrics.fullUtcDays, 0);
  assert.equal(stale.report.comparison.pairedDays.commonFullDays, 0);
  assert.deepEqual(fc.verifyForwardOutputs(dir), []);

  // A later fresh run advances once and keeps the stale event separate.
  const ok = fc.executeForward({ outDir: dir, now: FRESH_NOW, ...makeFeed(FRESH_NOW) });
  assert.equal(ok.status, 'OK');
  assert.equal(ok.report.dataQuality.dataFailureRuns, 1);
  assert.equal(ok.report.dataQuality.failedRuns, 0);
  assert.equal(ok.report.dataQuality.nonMarketRuns, 1);
  assert.ok(ok.report.dataQuality.lastDataFailure);
  for (const version of ['v3', 'v4']) {
    const st = accountState(dir, version);
    assert.equal(st.lastStatus, 'OK');
    assert.equal(st.decisions.length, 8);
    assert.equal(st.lastFailure.status, 'STALE_DATA');
    assert.equal(ok.report.accounts[version].dataFailureRuns, 1);
    assert.equal(ok.report.accounts[version].failedRuns, 0);
    assert.equal(ok.report.accounts[version].observations.total, 8);
    assert.equal(ok.report.accounts[version].observationsBreakdown.noData, 0);
    assert.ok(ok.report.accounts[version].observationsBreakdown.signals > 0);
  }
  assert.deepEqual(fc.verifyForwardOutputs(dir), []);

  // FAILED runs are classified separately from STALE_DATA.
  const failedDir = initAt().dir;
  const start = fc.readStart(failedDir);
  const failed = fc.recordDataOrRunFailure({
    outDir: failedDir,
    start,
    now: FRESH_NOW,
    status: 'FAILED',
    reasons: ['replay error'],
    error: new Error('boom'),
  });
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.report.status, 'FAILED');
  assert.equal(failed.report.dataQuality.dataFailureRuns, 0);
  assert.equal(failed.report.dataQuality.failedRuns, 1);
  assert.equal(failed.report.dataQuality.statusCounts.FAILED, 1);
  assert.equal(failed.report.dataQuality.lastFailedRun.status, 'FAILED');
  assert.equal(failed.report.dataQuality.lastDataFailure, null);
  for (const version of ['v3', 'v4']) {
    const st = accountState(failedDir, version);
    assert.equal(st.lastStatus, 'FAILED');
    assert.deepEqual(st.decisions, []);
    assert.equal(st.lastFailure.status, 'FAILED');
    assert.equal(st.lastFailure.dataFailure, false);
    assert.equal(st.lastFailure.failedRun, true);
    assert.equal(failed.report.accounts[version].dataFailureRuns, 0);
    assert.equal(failed.report.accounts[version].failedRuns, 1);
  }
  assert.deepEqual(fc.verifyForwardOutputs(failedDir), []);
});

// --- 7. Day-rate, dry-spell and paired-day definitions --------------------

test('full OK days with no signal count as dry days; missing/NO_DATA days are excluded, not counted as dry', () => {
  const hours = [0, 4, 8, 12, 16, 20];
  const pad = (n) => String(n).padStart(2, '0');
  function dayDecisions(day, opts = {}) {
    const out = [];
    for (const hour of hours) {
      for (const sym of ['BTC', 'ETH']) {
        const signal = (opts.signals || []).find((s) => s.sym === sym && s.hour === hour);
        const rec = {
          key: `${sym}@${day}T${pad(hour)}:00:00.000Z`,
          sym,
          at: `${day}T${pad(hour)}:00:00.000Z`,
          utcDay: day,
          utcHour: hour,
          dataStatus: 'OK',
          strategy: 'DONCHIAN_4H',
          blockedBy: null,
          entryResult: signal ? signal.dir : 'NO_SIGNAL',
          entryCheckStatus: 'EVALUATED',
          fallbackUsed: false,
        };
        if (signal) {
          rec.fallbackUsed = signal.fallback === true;
          rec.ownerStrategy = rec.fallbackUsed ? 'SQUEEZE_BREAKOUT' : 'DONCHIAN_4H';
          rec.tradeOwner = rec.ownerStrategy;
          rec.topChoice = 'DONCHIAN_4H';
        }
        out.push(rec);
      }
    }
    return out;
  }

  const day1 = '2026-12-22';
  const day2 = '2026-12-23';
  const v3 = [
    ...dayDecisions(day1, { signals: [{ sym: 'BTC', hour: 4, dir: 'LONG' }] }),
    ...dayDecisions(day2),
  ];
  const v4 = [
    ...dayDecisions(day1),
    ...dayDecisions(day2, { signals: [{ sym: 'ETH', hour: 8, dir: 'SHORT', fallback: true }] }),
  ];
  const now = Date.parse('2026-12-24T01:00:00Z');

  const m3 = fc.computeDayMetrics(v3, { now });
  const m4 = fc.computeDayMetrics(v4, { now });
  for (const [m, runnerUp] of [[m3, 0], [m4, 1]]) {
    assert.equal(m.fullUtcDays, 2);
    assert.equal(m.daysWithAnySignal, 1);
    assert.equal(m.daySignalRatePct, 50);
    assert.equal(m.longestDryDays, 1);
    assert.equal(m.fullDaySignalEvents, 1);
    assert.equal(m.totalSignalEvents, 1);
    assert.equal(m.firstChoiceSignalEvents, 1 - runnerUp);
    assert.equal(m.runnerUpSignalEvents, runnerUp);
    assert.equal(m.dryWindow['5'].totalWindows, 0);
    assert.equal(m.dryWindow['5'].ratePct, null);
  }
  assert.equal(m3.perSymbol.BTC.signalDays, 1);
  assert.equal(m3.perSymbol.ETH.signalDays, 0);
  assert.equal(m4.perSymbol.BTC.signalDays, 0);
  assert.equal(m4.perSymbol.ETH.signalDays, 1);
  assert.equal(m4.runnerUpEventsByOwner.SQUEEZE_BREAKOUT, 1);

  const c3 = fc.classifyObservations(v3);
  assert.equal(c3.total, 24);
  assert.equal(c3.signals, 1);
  assert.equal(c3.firstChoiceSignals, 1);
  assert.equal(c3.runnerUpSignals, 0);
  assert.equal(c3.evaluatedNoSignal, 23);
  assert.equal(c3.noData, 0);
  const c4 = fc.classifyObservations(v4);
  assert.equal(c4.signals, 1);
  assert.equal(c4.runnerUpSignals, 1);
  assert.equal(c4.evaluatedNoSignal, 23);

  const paired = fc.pairedDayComparison(v3, v4, { now });
  assert.equal(paired.commonFullDays, 2);
  assert.equal(paired.signalInBoth, 0);
  assert.equal(paired.v3Only, 1);
  assert.equal(paired.v4Only, 1);
  assert.equal(paired.neither, 0);
  assert.equal(paired.v3DaysWithSignal, 1);
  assert.equal(paired.v4DaysWithSignal, 1);
  assert.equal(paired.v4MinusV3SignalDays, 0);
  assert.equal(paired.signalInBoth + paired.v3Only + paired.v4Only + paired.neither, paired.commonFullDays);

  // A NO_DATA bar makes that UTC day incomplete: it is excluded from full
  // days/dry spells and counted as an incomplete expected day, not NO_SIGNAL.
  const broken = v3.map((d) => (d.key === `${'BTC'}@${day2}T12:00:00.000Z`
    ? { ...d, dataStatus: 'INSUFFICIENT', entryResult: 'NO_SIGNAL', entryCheckStatus: 'NO_DATA', blockedBy: 'DATA' }
    : d));
  const mb = fc.computeDayMetrics(broken, { now });
  assert.equal(mb.fullUtcDays, 1);
  assert.equal(mb.fullUtcDays, 1);
  assert.ok(mb.incompleteExpectedDays.includes(day2));
  assert.equal(mb.longestDryDays, 0);
  const cb = fc.classifyObservations(broken);
  assert.equal(cb.noData, 1);
  assert.equal(cb.evaluatedNoSignal, 22);
  const flags = fc.daySignalFlags(broken, { now });
  assert.deepEqual(flags.fullDays, [day1]);
});

// --- 8. Runner-up separation, ownership and displacement ------------------

test('runner-up signals/fills/trades are separate from first-choice entries, keep their owner, and displacement is tracked', () => {
  const start = fc.makeStartRecord('2026-12-20T15:00:00.000Z');
  const now = Date.parse('2026-12-21T12:00:00.000Z');
  const decisions = [
    {
      key: 'BTC@2026-12-21T00:00:00.000Z', sym: 'BTC', at: '2026-12-21T00:00:00.000Z',
      utcDay: '2026-12-21', utcHour: 0, dataStatus: 'OK',
      strategy: 'DONCHIAN_4H', topChoice: 'DONCHIAN_4H',
      entryResult: 'LONG', entryCheckStatus: 'EVALUATED', blockedBy: null,
      fallbackUsed: false, ownerStrategy: 'DONCHIAN_4H', tradeOwner: 'DONCHIAN_4H',
    },
    {
      key: 'ETH@2026-12-21T00:00:00.000Z', sym: 'ETH', at: '2026-12-21T00:00:00.000Z',
      utcDay: '2026-12-21', utcHour: 0, dataStatus: 'OK',
      strategy: 'DONCHIAN_4H', topChoice: 'DONCHIAN_4H',
      entryResult: 'SHORT', entryCheckStatus: 'EVALUATED', blockedBy: null,
      fallbackUsed: true, ownerStrategy: 'SQUEEZE_BREAKOUT', tradeOwner: 'SQUEEZE_BREAKOUT',
    },
  ];
  const t0 = Date.parse('2026-12-21T00:00:00.000Z');
  const trades = [
    {
      sym: 'BTC', dir: 1, entryT: t0, exitT: t0 + 4 * H4,
      strategy: 'DONCHIAN_4H', pnl: 120, rMultipleActual: 1.2, reason: 'SIGNAL', fees: 1, funding: 0.5, gross: 121.5,
    },
    {
      sym: 'ETH', dir: -1, entryT: t0, exitT: t0 + 8 * H4,
      strategy: 'SQUEEZE_BREAKOUT', pnl: -40, rMultipleActual: -0.4, reason: 'STOP', fees: 1, funding: 0.5, gross: -38.5,
    },
  ];
  const closed = fc.buildTradeRecords(trades, decisions, 'v4');
  assert.equal(closed.length, 2);
  assert.equal(closed[0].accountId, 'v4');
  assert.equal(closed[0].fallbackUsed, false);
  assert.equal(closed[0].tradeOwner, 'DONCHIAN_4H');
  assert.equal(closed[0].ownerStrategy, 'DONCHIAN_4H');
  assert.equal(closed[1].accountId, 'v4');
  assert.equal(closed[1].fallbackUsed, true);
  assert.equal(closed[1].tradeOwner, 'SQUEEZE_BREAKOUT');
  assert.equal(closed[1].ownerStrategy, 'SQUEEZE_BREAKOUT');
  assert.equal(closed[1].topChoice, 'DONCHIAN_4H');

  // v3 records have no ownerStrategy/tradeOwner fields; rec.strategy is owner.
  const v3Decisions = [{
    key: 'BTC@2026-12-21T00:00:00.000Z', sym: 'BTC', at: '2026-12-21T00:00:00.000Z',
    dataStatus: 'OK', strategy: 'PULLBACK_TREND', entryResult: 'LONG', fallbackUsed: false,
  }];
  const v3Trade = fc.buildTradeRecords([
    { ...trades[0], strategy: 'PULLBACK_TREND' },
  ], v3Decisions, 'v3');
  assert.equal(v3Trade[0].tradeOwner, 'PULLBACK_TREND');
  assert.equal(v3Trade[0].ownerStrategy, 'PULLBACK_TREND');

  const state = fc.makeEmptyState('v4', start, now, 'OK');
  state.decisions = decisions;
  state.closedTrades = closed;
  const sum = fc.summarizeAccount('v4', state, { now, runEvents: [] });
  assert.equal(sum.signalsTotal, 2);
  assert.equal(sum.firstChoiceSignals, 1);
  assert.equal(sum.runnerUpSignals, 1);
  assert.equal(sum.fillsTotal, 2);
  assert.equal(sum.fillsFirstChoice, 1);
  assert.equal(sum.fillsRunnerUp, 1);
  assert.equal(sum.closedTrades, 2);
  assert.equal(sum.closedFirstChoice, 1);
  assert.equal(sum.closedRunnerUp, 1);
  assert.equal(sum.tradesByStrategy.DONCHIAN_4H.closedFirstChoice, 1);
  assert.equal(sum.tradesByStrategy.DONCHIAN_4H.closedRunnerUp, 0);
  assert.equal(sum.tradesByStrategy.SQUEEZE_BREAKOUT.closedFirstChoice, 0);
  assert.equal(sum.tradesByStrategy.SQUEEZE_BREAKOUT.closedRunnerUp, 1);
  assert.equal(sum.dayMetrics.firstChoiceSignalEvents, 1);
  assert.equal(sum.dayMetrics.runnerUpSignalEvents, 1);

  // Fallback trade open 00:00-08:00 blocks a later v3 entry at 04:00.
  const v3State = {
    decisions: [
      {
        key: 'BTC@2026-12-21T04:00:00.000Z', sym: 'BTC', at: '2026-12-21T04:00:00.000Z',
        strategy: 'DONCHIAN_4H', entryResult: 'LONG', fallbackUsed: false, tradeOwner: 'DONCHIAN_4H',
      },
    ],
    closedTrades: [{
      signalKey: 'BTC@2026-12-21T04:00:00.000Z', strategy: 'DONCHIAN_4H',
      rMultipleActual: 2, pnl: 100, reason: 'SIGNAL',
    }],
    openPositions: [],
  };
  const v4State = {
    decisions: [
      {
        key: 'BTC@2026-12-21T00:00:00.000Z', sym: 'BTC', at: '2026-12-21T00:00:00.000Z',
        strategy: 'DONCHIAN_4H', topChoice: 'DONCHIAN_4H', entryResult: 'LONG',
        fallbackUsed: true, ownerStrategy: 'PULLBACK_TREND', tradeOwner: 'PULLBACK_TREND',
      },
      {
        key: 'BTC@2026-12-21T04:00:00.000Z', sym: 'BTC', at: '2026-12-21T04:00:00.000Z',
        strategy: 'DONCHIAN_4H', entryResult: 'NO_SIGNAL', entryCheckStatus: 'HELD_POSITION', blockedBy: 'POSITION',
      },
    ],
    closedTrades: [{
      signalKey: 'BTC@2026-12-21T00:00:00.000Z', sym: 'BTC',
      entryT: Date.parse('2026-12-21T00:00:00.000Z'), exitT: Date.parse('2026-12-21T08:00:00.000Z'),
      strategy: 'PULLBACK_TREND', rMultipleActual: 1.5, pnl: 80, reason: 'STOP',
    }],
    openPositions: [],
  };
  const disp = fc.computeForwardDisplacement(v3State, v4State);
  assert.equal(disp.fallbackTradesWithDisplacedV3Entries, 1);
  assert.equal(disp.displacedV3Entries, 1);
  assert.equal(disp.displacedV3TotalR, 2);
  assert.equal(disp.displacedV3TotalPnlUsd, 100);
  assert.equal(disp.details.length, 1);
  assert.equal(disp.details[0].ownerStrategy, 'PULLBACK_TREND');
  assert.equal(disp.details[0].topChoice, 'DONCHIAN_4H');
  assert.equal(disp.details[0].displacedV3Signals[0].key, 'BTC@2026-12-21T04:00:00.000Z');
});

// --- 9. Verifier catches tampering ---------------------------------------

test('verifier rejects duplicate decisions, paired-close mismatches, historical leakage and cross-account records', () => {
  const { dir } = initAt();
  const out = fc.executeForward({ outDir: dir, now: FRESH_NOW, ...makeFeed(FRESH_NOW) });
  assert.equal(out.status, 'OK');
  assert.deepEqual(fc.verifyForwardOutputs(dir), []);

  const tamper = (fn) => {
    const copy = tmpDir();
    fs.cpSync(dir, copy, { recursive: true });
    fn(copy);
    return fc.verifyForwardOutputs(copy);
  };

  const dup = tamper((copy) => {
    const p = fc.accountPaths(copy, 'v3').state;
    const st = readJson(p);
    st.decisions.push(structuredClone(st.decisions[0]));
    writeJson(p, st);
  });
  assert.ok(dup.some((f) => /duplicate decision key/.test(f)), dup.join('\n'));

  const unmatched = tamper((copy) => {
    const p = fc.accountPaths(copy, 'v4').state;
    const st = readJson(p);
    st.decisions = st.decisions.slice(0, -1);
    writeJson(p, st);
  });
  assert.ok(unmatched.some((f) => /same decision close keys/.test(f)), unmatched.join('\n'));

  const crossDecision = tamper((copy) => {
    const p = fc.accountPaths(copy, 'v4').state;
    const st = readJson(p);
    st.decisions[0].accountId = 'v3';
    writeJson(p, st);
  });
  assert.ok(crossDecision.some((f) => /decision cross-account\/missing accountId/.test(f)), crossDecision.join('\n'));

  const crossRun = tamper((copy) => {
    const p = fc.accountPaths(copy, 'v4').runs;
    const rows = readJsonl(p);
    rows[0].accountId = 'v3';
    fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  });
  assert.ok(crossRun.some((f) => /run log cross-account\/missing accountId/.test(f)), crossRun.join('\n'));

  const historical = tamper((copy) => {
    const p = fc.accountPaths(copy, 'v3').state;
    const st = readJson(p);
    st.decisions.push({
      key: 'BTC@2026-12-20T20:00:00.000Z',
      sym: 'BTC',
      at: '2026-12-20T20:00:00.000Z',
      accountId: 'v3',
      chooserVersion: CHOOSER_VERSION,
      dataStatus: 'OK',
      entryResult: 'NO_SIGNAL',
      entryCheckStatus: 'EVALUATED',
    });
    writeJson(p, st);
  });
  assert.ok(historical.some((f) => /historical decision counted/.test(f)), historical.join('\n'));

  const openCross = tamper((copy) => {
    const p = fc.accountPaths(copy, 'v4').state;
    const st = readJson(p);
    st.openPositions[0].accountId = 'v3';
    writeJson(p, st);
  });
  assert.ok(openCross.some((f) => /open position cross-account\/missing accountId/.test(f)), openCross.join('\n'));

  const tradeOwner = tamper((copy) => {
    const p = fc.accountPaths(copy, 'v4').state;
    const st = readJson(p);
    st.openPositions[0].strategy = 'RANGE_FADE';
    writeJson(p, st);
  });
  assert.ok(tradeOwner.some((f) => /open position owner mismatch/.test(f)), tradeOwner.join('\n'));
});

// --- 10. Run logs stay bounded --------------------------------------------

test('per-account run logs store compact merge summaries, not accumulated decisions/trades', () => {
  const { dir } = initAt();
  const out = fc.executeForward({ outDir: dir, now: LATE_NOW, ...makeFeed(LATE_NOW) });
  assert.equal(out.status, 'OK');

  for (const version of ['v3', 'v4']) {
    const rows = readJsonl(fc.accountPaths(dir, version).runs);
    assert.ok(rows.length >= 1);
    for (const row of rows) {
      assert.equal(Object.prototype.hasOwnProperty.call(row.merge, 'decisions'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(row.tradeMerge, 'trades'), false);
      assert.equal(typeof row.merge.added, 'number');
      assert.equal(typeof row.merge.duplicates, 'number');
      assert.equal(typeof row.merge.conflicts, 'number');
      assert.equal(typeof row.tradeMerge.added, 'number');
      assert.equal(typeof row.tradeMerge.duplicates, 'number');
      assert.equal(typeof row.tradeMerge.conflicts, 'number');
      assert.ok(JSON.stringify(row).length < 4000, `run row too large: ${JSON.stringify(row).length}`);
    }
  }
  assert.deepEqual(fc.verifyForwardOutputs(dir), []);
});

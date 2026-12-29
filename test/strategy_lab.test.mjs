// Tests for the isolated Strategy Lab (five diagnostic paper sleeve accounts).
// Run: node --test test/strategy_lab.test.mjs
//
// Pinned properties:
//   1. the frozen prospective start is registered before the first eligible
//      close and all five isolated accounts start flat at $10,000;
//   2. historical bars warm indicators only; observations/signals/trades start
//      at the frozen first eligible close;
//   3. all five accounts process the same closes; reruns are idempotent and
//      conflicting input never overwrites prior decisions/trades;
//   4. lab state/logs stay isolated; data/v2, data/v4/forward, web/data and the
//      workflow are untouched;
//   5. synthetic execution is deterministic, costs/drawdown are reported and
//      every fill/signal/trade/blocked setup reconciles;
//   6. blocked setups are hypothetical only, excluded from account P&L, and
//      have deterministic hypothetical outcomes;
//   7. stale/missed-data and failed runs are separate from market no-signal
//      observations and never advance decisions;
//   8. day-rate metrics separate all fired signals from executable-only
//      signals and exclude missing/NO_DATA days;
//   9. the verifier rejects duplicates, cross-account records, historical
//      leakage and tampered logs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const lab = require('../scripts/strategy_lab.js');
const { FUT } = require('../scripts/v2_timeframes.js');

const H4 = 144e5;
const DAY = 864e5;
const FIRST_CLOSE = '2027-01-04T00:00:00.000Z';
const FIRST_DECISION_MS = Date.parse(FIRST_CLOSE);
const FIRST_BAR_OPEN_MS = FIRST_DECISION_MS - H4;
// Fixture registration immediately at the first eligible bar's open: the next
// closed 4H bar is the fixture's first decision close.
const INIT_NOW = FIRST_BAR_OPEN_MS;
const FRESH_NOW = Date.parse('2027-01-04T12:05:00Z');
const LATE_NOW = Date.parse('2027-02-15T12:05:00Z');
const ANCHOR_DAY = Date.UTC(2027, 0, 1);

const iso = (ms) => new Date(ms).toISOString();
const r2 = (v) => +v.toFixed(2);
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'strategy-lab-'));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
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

// Absolute-time-anchored synthetic feed. Prices are rounded to cents so results
// are identical across Node/V8 versions. The steady uptrend creates Donchian
// continuation, squeeze/reversal setups and periodic dips exercise stops/exits.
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
      const open = price4h(t - H4);
      bars.push(mkBar(t, price4h(t), open, 0.005));
    }
    barsBySym[sym] = bars;
    const daily = [];
    for (let i = 0; i < nD; i++) {
      const t = latestD - (nD - 1 - i) * DAY;
      const open = priceDaily(t - DAY);
      daily.push(mkBar(t, priceDaily(t), open, 0.02));
    }
    dailyBySym[sym] = daily;
  }
  return { barsBySym, dailyBySym };
}

function initAt(now = INIT_NOW) {
  const dir = tmpDir();
  const out = lab.initializeLab({ outDir: dir, now });
  return { dir, out };
}

function accountState(dir, sleeveId) {
  return readJson(lab.accountPaths(dir, sleeveId).state);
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

test('start is registered before the first close and five accounts start flat at $10,000', () => {
  const dir = tmpDir();
  const out = lab.initializeLab({ outDir: dir, now: INIT_NOW });
  assert.equal(out.status, 'WAITING_FOR_START');

  const startPath = lab.labPaths(dir).start;
  const start = readJson(startPath);
  assert.equal(start.registeredAt, iso(INIT_NOW));
  assert.ok(Date.parse(start.registeredAt) < FIRST_DECISION_MS);
  assert.equal(start.firstEligibleDecisionClose, FIRST_CLOSE);
  assert.equal(start.firstEligibleBarOpen, '2027-01-03T20:00:00.000Z');
  assert.match(start.startRule, /strictly after registration time/);
  assert.equal(start.startEquity, 10000);
  assert.equal(start.paperOnly, true);
  assert.equal(start.diagnosticOnly, true);
  assert.equal(start.notLiveTrading, true);
  assert.deepEqual(start.costs, FUT);
  assert.equal(start.reviewCheckpoints.observation.at, '2027-04-04T00:00:00.000Z');
  assert.equal(start.reviewCheckpoints.primary.at, '2027-07-04T00:00:00.000Z');
  assert.equal(start.reviewCheckpoints.final.at, '2028-01-04T00:00:00.000Z');
  assert.deepEqual(lab.SLEEVE_IDS, [
    'DONCHIAN_4H', 'PULLBACK_TREND', 'FAILED_BREAKOUT_REVERSAL', 'SQUEEZE_BREAKOUT', 'RANGE_FADE',
  ]);
  assert.equal(start.sleeves.DONCHIAN_4H.stateFile, 'data/strategy_lab/accounts/donchian_4h/state.json');
  assert.equal(start.sleeves.RANGE_FADE.stateFile, 'data/strategy_lab/accounts/range_fade/state.json');

  for (const s of lab.SLEEVES) {
    const ap = lab.accountPaths(dir, s.id);
    const st = accountState(dir, s.id);
    assert.equal(st.accountId, s.id);
    assert.equal(st.sleeve, s.id);
    assert.equal(st.accountKind, lab.ACCOUNT_KIND);
    assert.equal(st.paperOnly, true);
    assert.equal(st.diagnosticOnly, true);
    assert.equal(st.version.strategy, s.version);
    assert.equal(st.start.firstEligibleDecisionClose, FIRST_CLOSE);
    assert.equal(st.lastStatus, 'WAITING_FOR_START');
    assert.deepEqual(st.decisions, []);
    assert.deepEqual(st.closedTrades, []);
    assert.deepEqual(st.openPositions, []);
    assert.deepEqual(st.pending, []);
    assert.deepEqual(st.blockedSetups, []);
    assert.deepEqual(st.processedCloses, {});
    assert.equal(st.execution.netRealizedPnlUsd, 0);
    assert.equal(st.execution.netMtmPnlUsd, 0);
    assert.equal(st.execution.maxDrawdownPct, 0);
    assert.equal(st.execution.finalRealizedEquity, 10000);
    assert.equal(st.execution.mtmEquity, 10000);
    assert.ok(fs.existsSync(ap.state));
    assert.ok(fs.existsSync(ap.trades));
    assert.ok(fs.existsSync(ap.fills));
    assert.ok(fs.existsSync(ap.signals));
    assert.ok(fs.existsSync(ap.blocked));
    assert.ok(fs.existsSync(ap.runs));
    assert.deepEqual(readJsonl(ap.trades), []);
    assert.deepEqual(readJsonl(ap.fills), []);
    assert.deepEqual(readJsonl(ap.signals), []);
    assert.deepEqual(readJsonl(ap.blocked), []);
  }
  assert.deepEqual(lab.verifyLabOutputs(dir), []);

  // Re-init preserves the originally registered start timestamp.
  const again = lab.initializeLab({ outDir: dir, now: INIT_NOW + 3600e3 });
  assert.equal(again.status, 'WAITING_FOR_START');
  assert.equal(again.start.registeredAt, iso(INIT_NOW));
  assert.equal(readJson(startPath).registeredAt, iso(INIT_NOW));

  // Future registration timestamps are invalid; registration itself can happen
  // at any real time and starts on the next closed 4H bar (no fixed date).
  assert.throws(
    () => lab.initializeLab({ outDir: tmpDir(), now: INIT_NOW, registeredAt: iso(INIT_NOW + 1000) }),
    /invalid registration time/,
  );

  const dynamicNow = Date.parse('2026-12-29T12:04:10Z');
  const dynamic = lab.initializeLab({ outDir: tmpDir(), now: dynamicNow });
  assert.equal(dynamic.status, 'WAITING_FOR_START');
  assert.equal(dynamic.start.registeredAt, iso(dynamicNow));
  assert.equal(dynamic.start.firstEligibleDecisionClose, '2026-12-29T16:00:00.000Z');
  assert.equal(dynamic.start.firstEligibleBarOpen, '2026-12-29T12:00:00.000Z');
  assert.equal(dynamic.start.reviewCheckpoints.observation.at, '2027-03-29T16:00:00.000Z');
  assert.equal(dynamic.start.reviewCheckpoints.primary.at, '2027-06-29T16:00:00.000Z');
  assert.equal(dynamic.start.reviewCheckpoints.final.at, '2027-12-29T16:00:00.000Z');

  // Registering exactly on a 4H close boundary still waits for the next close.
  const boundary = lab.initializeLab({
    outDir: tmpDir(),
    now: Date.parse('2026-12-29T16:00:00Z'),
  });
  assert.equal(boundary.start.firstEligibleDecisionClose, '2026-12-29T20:00:00.000Z');
  assert.equal(boundary.start.firstEligibleBarOpen, '2026-12-29T16:00:00.000Z');

  // Tampered start records (skipping the immediate next close) are refused.
  const tamperedDir = tmpDir();
  lab.initializeLab({ outDir: tamperedDir, now: INIT_NOW });
  const tamperedPath = lab.labPaths(tamperedDir).start;
  const tamperedStart = readJson(tamperedPath);
  tamperedStart.firstEligibleDecisionClose = '2027-01-04T04:00:00.000Z';
  tamperedStart.firstEligibleBarOpen = '2027-01-04T00:00:00.000Z';
  fs.writeFileSync(tamperedPath, JSON.stringify(tamperedStart, null, 2) + '\n');
  assert.throws(
    () => lab.readStart(tamperedDir),
    /not the first 4H close after registration/,
  );
});

// --- 2. Forward-only filter ------------------------------------------------

test('historical bars warm indicators only; all five accounts count decisions from the first eligible close', () => {
  const { barsBySym, dailyBySym } = makeFeed(FRESH_NOW);
  const expectedCloses = [
    '2027-01-04T00:00:00.000Z',
    '2027-01-04T04:00:00.000Z',
    '2027-01-04T08:00:00.000Z',
    '2027-01-04T12:00:00.000Z',
  ];
  for (const s of lab.SLEEVES) {
    const run = lab.runSleeveReplay(s, barsBySym, dailyBySym, { startMs: FIRST_BAR_OPEN_MS });
    assert.ok(run.observations.length > 0);
    assert.ok(run.observations.every((d) => Date.parse(d.at) >= FIRST_DECISION_MS));
    assert.ok(run.observations.every((d) => d.accountId === s.id && d.sleeve === s.id));
    assert.ok(run.observations.every((d) => d.dataStatus === 'OK'));
    const ats = [...new Set(run.observations.map((d) => d.at))].sort();
    assert.deepEqual(ats, expectedCloses);
    assert.equal(run.observations.length, expectedCloses.length * 2);
    assert.deepEqual(
      run.observations.map((d) => d.key).sort(),
      expectedCloses.flatMap((at) => [`BTC@${at}`, `ETH@${at}`]).sort(),
    );
    assert.ok(run.res.trades.every((t) => t.entryT >= FIRST_DECISION_MS));
    assert.ok(run.res.openPositions.every((p) => p.entryT >= FIRST_DECISION_MS));
    assert.ok(run.res.pending.every((p) => p.nextOpenT >= FIRST_DECISION_MS));
  }
});

// --- 3. Paired processing, idempotency, conflict immutability --------------

test('all five accounts process the same closes; reruns add no duplicates and conflicts never overwrite', () => {
  const { dir } = initAt();
  const out = lab.executeLab({ outDir: dir, now: FRESH_NOW, ...makeFeed(FRESH_NOW) });
  assert.equal(out.status, 'OK');

  const baseKeys = null;
  let keysRef = null;
  for (const s of lab.SLEEVES) {
    const st = accountState(dir, s.id);
    assert.equal(st.decisions.length, 8);
    const keys = st.decisions.map((d) => d.key);
    assert.equal(new Set(keys).size, 8);
    if (!keysRef) keysRef = keys;
    assert.deepEqual(keys, keysRef);
    assert.deepEqual(st.processedCloses, {
      BTC: '2027-01-04T12:00:00.000Z',
      ETH: '2027-01-04T12:00:00.000Z',
    });
    assert.ok(st.decisions.every((d) => d.accountId === s.id && d.sleeve === s.id));
    assert.ok(st.decisions.every((d) => d.blockedBy === 'POSITION' ? d.shadow === true : d.shadow === false));
  }
  assert.deepEqual(lab.verifyLabOutputs(dir), []);

  const out2 = lab.executeLab({ outDir: dir, now: FRESH_NOW, ...makeFeed(FRESH_NOW) });
  assert.equal(out2.status, 'OK');
  for (const s of lab.SLEEVES) {
    const after = accountState(dir, s.id);
    assert.equal(after.decisions.length, 8);
    assert.equal(after.lastMerge.decisionsAdded, 0);
    assert.equal(after.lastMerge.duplicateDecisionsSeen, 8);
    assert.equal(after.lastMerge.decisionConflicts, 0);
    assert.equal(after.lastMerge.tradesAdded, 0);
    assert.equal(after.lastMerge.tradeConflicts, 0);
  }
  assert.deepEqual(lab.verifyLabOutputs(dir), []);

  // Existing first-seen decision fields are immutable on conflicting input.
  const merged = lab.mergeDecisions(
    [{ key: 'BTC@x', sym: 'BTC', at: 'x', entryResult: 'LONG', strategy: 'DONCHIAN_4H', accountId: 'DONCHIAN_4H' }],
    [{ key: 'BTC@x', sym: 'BTC', at: 'x', entryResult: 'SHORT', strategy: 'SQUEEZE_BREAKOUT', sleeve: 'SQUEEZE_BREAKOUT' }],
    '2027-01-05T00:00:00.000Z',
    'DONCHIAN_4H',
  );
  assert.equal(merged.added, 0);
  assert.equal(merged.duplicates, 1);
  assert.equal(merged.conflicts, 1);
  assert.equal(merged.decisions.length, 1);
  assert.equal(merged.decisions[0].entryResult, 'LONG');
  assert.equal(merged.decisions[0].strategy, 'DONCHIAN_4H');
  assert.equal(merged.decisions[0].conflict, true);
  assert.ok(merged.decisions[0].conflictFields.includes('entryResult'));

  const mergedTrades = lab.mergeTrades(
    [{ tradeId: 'T1', sym: 'BTC', entryT: 1, pnl: 5 }],
    [{ tradeId: 'T1', sym: 'BTC', entryT: 1, pnl: 9 }],
    '2027-01-05T00:00:00.000Z',
  );
  assert.equal(mergedTrades.added, 0);
  assert.equal(mergedTrades.duplicates, 1);
  assert.equal(mergedTrades.conflicts, 1);
  assert.equal(mergedTrades.trades.length, 1);
  assert.equal(mergedTrades.trades[0].pnl, 5);
  assert.equal(mergedTrades.trades[0].conflict, true);
});

// --- 4. Isolation ----------------------------------------------------------

test('lab accounts stay isolated and production/v4/web/workflow files are untouched', () => {
  const prodRoots = [
    path.join(lab.ROOT, 'data', 'v2'),
    path.join(lab.ROOT, 'web', 'data'),
    path.join(lab.ROOT, 'data', 'v4', 'forward'),
  ];
  const before = prodRoots.map((p) => snapshotTree(p));
  const workflowPath = path.join(lab.ROOT, '.github', 'workflows', 'update.yml');
  const workflowBefore = crypto.createHash('sha256').update(fs.readFileSync(workflowPath)).digest('hex');

  const { dir } = initAt();
  const out = lab.executeLab({ outDir: dir, now: FRESH_NOW, ...makeFeed(FRESH_NOW) });
  assert.equal(out.status, 'OK');

  for (const s of lab.SLEEVES) {
    const other = lab.SLEEVES.find((x) => x.id !== s.id);
    const st = accountState(dir, s.id);
    assert.equal(st.accountId, s.id);
    assert.ok(st.decisions.every((d) => d.accountId === s.id));
    assert.ok(st.closedTrades.every((t) => t.accountId === s.id));
    assert.ok(st.openPositions.every((p) => p.accountId === s.id));
    assert.ok(st.pending.every((p) => p.accountId === s.id));
    assert.ok(readJsonl(lab.accountPaths(dir, s.id).trades).every((t) => t.accountId === s.id));
    assert.ok(readJsonl(lab.accountPaths(dir, s.id).runs).every((r) => r.accountId === s.id && r.sleeve === s.id));
    assert.ok(!JSON.stringify(st).includes(`"accountId":"${other.id}"`));
    assert.ok(path.dirname(lab.accountPaths(dir, s.id).state).includes(s.key));
    for (const row of readJsonl(lab.accountPaths(dir, s.id).runs)) {
      assert.equal(Object.prototype.hasOwnProperty.call(row.merge, 'decisions'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(row.tradeMerge, 'trades'), false);
      assert.ok(JSON.stringify(row).length < 4000, `run row too large: ${JSON.stringify(row).length}`);
    }
  }
  assert.deepEqual(lab.verifyLabOutputs(dir), []);

  const after = prodRoots.map((p) => snapshotTree(p));
  assert.deepEqual(after, before);
  const workflowAfter = crypto.createHash('sha256').update(fs.readFileSync(workflowPath)).digest('hex');
  assert.equal(workflowAfter, workflowBefore);
});

// --- 5. Deterministic execution, logs, costs, blocked setups ---------------

test('late deterministic execution reconciles signals, fills, trades, blocked setups and costs', () => {
  const dirA = initAt().dir;
  const dirB = initAt().dir;
  const feed = makeFeed(LATE_NOW, { n4: 700, nD: 350 });
  const outA = lab.executeLab({ outDir: dirA, now: LATE_NOW, ...feed });
  const outB = lab.executeLab({ outDir: dirB, now: LATE_NOW, ...feed });
  assert.equal(outA.status, 'OK');
  assert.equal(outB.status, 'OK');
  assert.deepEqual(outA.report, outB.report);
  for (const s of lab.SLEEVES) {
    assert.deepEqual(accountState(dirA, s.id), accountState(dirB, s.id));
    assert.deepEqual(readJsonl(lab.accountPaths(dirA, s.id).trades), readJsonl(lab.accountPaths(dirB, s.id).trades));
    assert.deepEqual(readJsonl(lab.accountPaths(dirA, s.id).signals), readJsonl(lab.accountPaths(dirB, s.id).signals));
    assert.deepEqual(readJsonl(lab.accountPaths(dirA, s.id).fills), readJsonl(lab.accountPaths(dirB, s.id).fills));
    assert.deepEqual(readJsonl(lab.accountPaths(dirA, s.id).blocked), readJsonl(lab.accountPaths(dirB, s.id).blocked));
  }
  assert.deepEqual(lab.verifyLabOutputs(dirA), []);

  let totalSignals = 0;
  let totalClosed = 0;
  let totalOpen = 0;
  let totalBlocked = 0;
  let totalBlockedClosed = 0;
  for (const s of lab.SLEEVES) {
    const ap = lab.accountPaths(dirA, s.id);
    const st = accountState(dirA, s.id);
    const signals = readJsonl(ap.signals);
    const blocked = readJsonl(ap.blocked);
    const fills = readJsonl(ap.fills);
    const trades = readJsonl(ap.trades);
    totalSignals += signals.length;
    totalClosed += trades.length;
    totalOpen += st.openPositions.length;
    totalBlocked += blocked.length;
    totalBlockedClosed += blocked.filter((b) => b.hypotheticalOutcome.status === 'CLOSED').length;

    assert.equal(signals.length, st.decisions.filter((d) => d.entryResult === 'LONG' || d.entryResult === 'SHORT').length);
    assert.equal(fills.length, trades.length * 2 + st.openPositions.length);
    assert.equal(blocked.length, st.blockedSetups.length);

    for (const t of trades) {
      assert.ok(t.entryT >= FIRST_DECISION_MS);
      assert.ok(t.exitT >= t.entryT);
      assert.equal(t.accountId, s.id);
      assert.equal(t.strategy, s.id);
      assert.ok(t.fees > 0);
      assert.ok(t.funding >= 0);
      assert.ok(Math.abs(t.pnl - (t.gross - t.fees - t.funding)) < 1e-6);
      assert.equal(t.outcome, t.pnl > 0 ? 'WIN' : 'LOSS');
    }
    for (const f of fills) {
      assert.equal(f.accountId, s.id);
      assert.ok(Date.parse(f.at) >= FIRST_DECISION_MS);
      assert.ok(f.price > 0 && f.qty > 0);
    }
    for (const b of blocked) {
      assert.equal(b.executed, false);
      assert.equal(b.diagnosticOnly, true);
      assert.equal(b.hypotheticalOutcome.hypothetical, true);
      assert.equal(b.hypotheticalOutcome.excludedFromAccountPnl, true);
      // A blocked setup can never be a filled trade in the executable account.
      assert.ok(!trades.some((t) => t.signalKey === b.key));
      assert.ok(!st.openPositions.some((p) => p.signalKey === b.key));
      const h = b.hypotheticalOutcome;
      if (h.status === 'CLOSED') {
        assert.ok(Number.isFinite(h.rMultiple));
        assert.ok(Math.abs(h.pnlUsd - (h.gross - h.fees - h.funding)) < 0.025);
      }
    }
    const ex = st.execution;
    assert.equal(ex.closedTrades, trades.length);
    assert.equal(ex.openPositions, st.openPositions.length);
    assert.equal(ex.pendingEntries, st.pending.length);
    assert.ok(ex.maxDrawdownPct <= 0);
    assert.deepEqual(st.costs, FUT);
  }
  assert.ok(totalSignals > 0, 'feed must produce fired signals');
  assert.ok(totalClosed > 0, 'feed must produce closed trades');
  assert.ok(totalOpen > 0, 'feed must include open positions');
  assert.ok(totalBlocked > 0, 'feed must produce blocked eligible setups');
  assert.ok(totalBlockedClosed > 0, 'blocked setups must resolve to hypothetical outcomes');
  assert.equal(outA.report.summary.totalFiredSignalsAcrossAccounts, totalSignals);
  assert.equal(outA.report.summary.totalBlockedSetupsAcrossAccounts, totalBlocked);
});

// --- 6. Hypothetical blocked simulation unit -------------------------------

test('simulateHypotheticalTrade uses next-open fill, stop, costs and flags hypothetical only', () => {
  const bars = [
    { t: 0, open: 100, high: 101, low: 99, close: 100 },
    { t: H4, open: 100, high: 102, low: 94, close: 96 },
    { t: 2 * H4, open: 97, high: 98, low: 92, close: 95 },
  ];
  const ind = { atr: [2, 2, 2] };
  const rec = {
    i: 0, sym: 'BTC', at: iso(H4), entryDirection: 1, entryResult: 'LONG',
  };
  const h = lab.simulateHypotheticalTrade({
    sleeveId: 'DONCHIAN_4H', sym: 'BTC', bars, ind, rec, equityBefore: 10000,
  });
  assert.equal(h.hypothetical, true);
  assert.equal(h.diagnosticOnly, true);
  assert.equal(h.excludedFromAccountPnl, true);
  assert.equal(h.status, 'CLOSED');
  assert.equal(h.exitReason, 'STOP');
  assert.equal(h.entryAt, iso(H4));
  const entryFill = 100 * (1 + FUT.slipSide);
  const stop = entryFill - 2.5 * 2;
  const exitFill = stop * (1 - FUT.slipSide);
  assert.ok(Math.abs(h.entryFill - entryFill) < 1e-9);
  assert.ok(Math.abs(h.exitFill - exitFill) < 1e-9);
  const qty = Math.min((10000 * 0.0075) / 5, (10000 * 0.60) / entryFill);
  assert.ok(Math.abs(h.qty - qty) < 1e-9);
  const gross = qty * (exitFill - entryFill);
  const fees = FUT.feeSide * qty * (entryFill + exitFill);
  const pnl = gross - fees;
  assert.ok(Math.abs(h.pnlUsd - r2(pnl)) < 0.011);
  assert.ok(Math.abs(h.rMultiple - r2(pnl / (qty * 5))) < 0.011);
});

// --- 7. Stale/failed runs vs genuine observations --------------------------

test('stale data and failed runs are tracked separately and never advance decisions', () => {
  const { dir } = initAt();
  const staleFeed = makeFeed(FRESH_NOW - DAY);
  const stale = lab.executeLab({ outDir: dir, now: FRESH_NOW, ...staleFeed });
  assert.equal(stale.status, 'STALE_DATA');
  assert.equal(stale.report.status, 'STALE_DATA');
  assert.equal(stale.report.dataQuality.dataFailureRuns, 1);
  assert.equal(stale.report.dataQuality.failedRuns, 0);
  for (const s of lab.SLEEVES) {
    const st = accountState(dir, s.id);
    assert.equal(st.lastStatus, 'STALE_DATA');
    assert.deepEqual(st.decisions, []);
    assert.equal(st.lastFailure.status, 'STALE_DATA');
    assert.equal(st.lastFailure.dataFailure, true);
    assert.equal(st.lastFailure.failedRun, false);
    assert.equal(stale.report.accounts[s.id].signalsTotal, 0);
    assert.equal(stale.report.accounts[s.id].dataFailureRuns, 1);
    assert.equal(stale.report.accounts[s.id].failedRuns, 0);
  }
  assert.deepEqual(lab.verifyLabOutputs(dir), []);

  const ok = lab.executeLab({ outDir: dir, now: FRESH_NOW, ...makeFeed(FRESH_NOW) });
  assert.equal(ok.status, 'OK');
  assert.equal(ok.report.dataQuality.dataFailureRuns, 1);
  assert.equal(ok.report.dataQuality.failedRuns, 0);
  assert.equal(ok.report.dataQuality.nonMarketRuns, 1);
  assert.ok(ok.report.dataQuality.lastDataFailure);
  for (const s of lab.SLEEVES) {
    const st = accountState(dir, s.id);
    assert.equal(st.lastStatus, 'OK');
    assert.equal(st.decisions.length, 8);
    assert.equal(st.lastFailure.status, 'STALE_DATA');
    assert.equal(ok.report.accounts[s.id].dataFailureRuns, 1);
  }
  assert.deepEqual(lab.verifyLabOutputs(dir), []);

  const failedDir = initAt().dir;
  const start = lab.readStart(failedDir);
  const failed = lab.recordDataOrRunFailure({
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
  assert.equal(failed.report.dataQuality.lastDataFailure, null);
  for (const s of lab.SLEEVES) {
    const st = accountState(failedDir, s.id);
    assert.equal(st.lastStatus, 'FAILED');
    assert.deepEqual(st.decisions, []);
    assert.equal(st.lastFailure.failedRun, true);
    assert.equal(st.lastFailure.dataFailure, false);
  }
  assert.deepEqual(lab.verifyLabOutputs(failedDir), []);
});

// --- 8. Day metrics separate all fired vs executable signals ----------------

test('day metrics separate all fired signals from executable-only signals and exclude missing days', () => {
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
          entryCheckStatus: signal && signal.blocked ? 'HELD_POSITION' : 'EVALUATED',
          blockedBy: signal && signal.blocked ? 'POSITION' : null,
          shadow: !!(signal && signal.blocked),
          entryResult: signal ? signal.dir : 'NO_SIGNAL',
        };
        if (signal) {
          rec.entryDirection = signal.dir === 'LONG' ? 1 : -1;
          rec.hypothetical = !!signal.blocked;
        }
        out.push(rec);
      }
    }
    return out;
  }
  const day1 = '2027-01-05';
  const day2 = '2027-01-06';
  const day3 = '2027-01-07';
  const decisions = [
    ...dayDecisions(day1, { signals: [{ sym: 'BTC', hour: 4, dir: 'LONG' }] }),
    ...dayDecisions(day2, { signals: [{ sym: 'ETH', hour: 8, dir: 'SHORT', blocked: true }] }),
    ...dayDecisions(day3),
  ];
  const now = Date.parse('2027-01-08T01:00:00Z');
  const all = lab.computeDayMetrics(decisions, { now, mode: 'all' });
  const exec = lab.computeDayMetrics(decisions, { now, mode: 'executable' });
  assert.equal(all.fullUtcDays, 3);
  assert.equal(all.daysWithAnySignal, 2);
  assert.equal(all.daySignalRatePct, 66.67);
  assert.equal(all.totalSignalEvents, 2);
  assert.equal(all.longestDryDays, 1);
  assert.equal(exec.fullUtcDays, 3);
  assert.equal(exec.daysWithAnySignal, 1);
  assert.equal(exec.daySignalRatePct, 33.33);
  assert.equal(exec.totalSignalEvents, 1);

  // One NO_DATA bar makes day3 incomplete: excluded from full days and not a dry day.
  const broken = decisions.map((d) => (d.key === 'BTC@2027-01-07T12:00:00.000Z'
    ? { ...d, dataStatus: 'INSUFFICIENT' }
    : d));
  const mb = lab.computeDayMetrics(broken, { now, mode: 'all' });
  assert.equal(mb.fullUtcDays, 2);
  assert.ok(mb.incompleteExpectedDays.includes(day3));
  assert.equal(mb.longestDryDays, 0);
});

// --- 9. Verifier rejects tampering -----------------------------------------

test('verifier rejects historical leakage, duplicate keys/rows and cross-account records', () => {
  const { dir } = initAt();
  const out = lab.executeLab({ outDir: dir, now: FRESH_NOW, ...makeFeed(FRESH_NOW) });
  assert.equal(out.status, 'OK');
  assert.deepEqual(lab.verifyLabOutputs(dir), []);

  // Historical decision leakage.
  const tamperA = tmpDir();
  fs.cpSync(dir, tamperA, { recursive: true });
  const stateFileA = lab.accountPaths(tamperA, 'DONCHIAN_4H').state;
  const stateA = readJson(stateFileA);
  stateA.decisions[0].at = '2026-12-31T00:00:00.000Z';
  stateA.decisions[0].key = `${stateA.decisions[0].sym}@2026-12-31T00:00:00.000Z`;
  fs.writeFileSync(stateFileA, JSON.stringify(stateA, null, 2) + '\n');
  assert.ok(lab.verifyLabOutputs(tamperA).some((f) => /historical decision/.test(f)));

  // Cross-account record inside one sleeve state and log.
  const tamperB = tmpDir();
  fs.cpSync(dir, tamperB, { recursive: true });
  const apB = lab.accountPaths(tamperB, 'RANGE_FADE');
  const stateB = readJson(apB.state);
  stateB.accountId = 'DONCHIAN_4H';
  fs.writeFileSync(apB.state, JSON.stringify(stateB, null, 2) + '\n');
  assert.ok(lab.verifyLabOutputs(tamperB).some((f) => /accountId/.test(f)));

  // Duplicate signal log row.
  const tamperC = tmpDir();
  fs.cpSync(dir, tamperC, { recursive: true });
  const apC = lab.accountPaths(tamperC, 'DONCHIAN_4H');
  const sigRows = readJsonl(apC.signals);
  if (sigRows.length) {
    fs.writeFileSync(apC.signals, [...sigRows, sigRows[0]].map((r) => JSON.stringify(r)).join('\n') + '\n');
    assert.ok(lab.verifyLabOutputs(tamperC).some((f) => /duplicate signal id/.test(f)));
  } else {
    // Ensure the feed produced a signal somewhere else if this sleeve had none.
    const other = lab.accountPaths(tamperC, 'SQUEEZE_BREAKOUT');
    const otherRows = readJsonl(other.signals);
    assert.ok(otherRows.length > 0, 'feed must produce at least one signal for tamper test');
    fs.writeFileSync(other.signals, [...otherRows, otherRows[0]].map((r) => JSON.stringify(r)).join('\n') + '\n');
    assert.ok(lab.verifyLabOutputs(tamperC).some((f) => /duplicate signal id/.test(f)));
  }
});

// --- 10. First-seen bar archive keeps replay continuous when data/live rolls ---

test('first-seen bar archive keeps replay continuous when the live window rolls; stale runs do not touch it', () => {
  const metaKeys = new Set(['firstSeenAt', 'lastSeenAt', 'processedInRun', 'conflict', 'conflictFields']);
  const stripMeta = (v) => {
    if (Array.isArray(v)) return v.map(stripMeta);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) {
        if (metaKeys.has(k)) continue;
        out[k] = stripMeta(v[k]);
      }
      return out;
    }
    return v;
  };

  // Reference: one run at LATE_NOW with a long live window.
  const refDir = initAt().dir;
  const fullFeed = makeFeed(LATE_NOW, { n4: 700, nD: 350 });
  const refOut = lab.executeLab({ outDir: refDir, now: LATE_NOW, ...fullFeed });
  assert.equal(refOut.status, 'OK');
  assert.equal(refOut.barArchive.seeded, true);
  assert.equal(refOut.barArchive.conflicts, 0);
  assert.deepEqual(lab.verifyLabOutputs(refDir), []);

  // Rolling feed: seed the archive at the first close with 500 warmup bars,
  // then present a later 300-bar live window that no longer contains them.
  const seedFeed = makeFeed(FRESH_NOW);
  const rollDir = initAt().dir;
  const firstOut = lab.executeLab({ outDir: rollDir, now: FRESH_NOW, ...seedFeed });
  assert.equal(firstOut.status, 'OK');
  assert.equal(firstOut.barArchive.seeded, true);
  const archiveBefore = snapshotTree(lab.labPaths(rollDir).barsDir);
  assert.equal(Object.keys(archiveBefore).length, 4);

  // A stale run at LATE_NOW must not modify the archive or decisions.
  const staleOut = lab.executeLab({ outDir: rollDir, now: LATE_NOW, ...makeFeed(FRESH_NOW - DAY) });
  assert.equal(staleOut.status, 'STALE_DATA');
  assert.deepEqual(snapshotTree(lab.labPaths(rollDir).barsDir), archiveBefore);
  for (const s of lab.SLEEVES) {
    assert.equal(accountState(rollDir, s.id).decisions.length, 8);
  }
  assert.deepEqual(lab.verifyLabOutputs(rollDir), []);

  const rolledFeed = makeFeed(LATE_NOW, { n4: 300, nD: 250 });
  assert.ok(rolledFeed.barsBySym.BTC[0].t > seedFeed.barsBySym.BTC[0].t,
    'rolled live window no longer contains the original warmup bars');
  const rollOut = lab.executeLab({ outDir: rollDir, now: LATE_NOW, ...rolledFeed });
  assert.equal(rollOut.status, 'OK');
  assert.equal(rollOut.barArchive.seeded, false);
  assert.ok(rollOut.barArchive.added > 0, 'later closed bars are appended');
  assert.ok(rollOut.barArchive.duplicates > 0, 'overlapping bars are de-duplicated');
  assert.equal(rollOut.barArchive.conflicts, 0);
  assert.deepEqual(lab.verifyLabOutputs(rollDir), []);

  // The rolled-window account must match the uninterrupted reference run
  // (bar-index fields and merge bookkeeping are intentionally excluded).
  const decisionCore = (ds) => ds.map((d) => ({
    key: d.key,
    at: d.at,
    sym: d.sym,
    utcDay: d.utcDay,
    utcHour: d.utcHour,
    dataStatus: d.dataStatus,
    strategy: d.strategy,
    ownerStrategy: d.ownerStrategy,
    tradeOwner: d.tradeOwner,
    entryResult: d.entryResult,
    entryDirection: d.entryDirection,
    entryCheckStatus: d.entryCheckStatus,
    blockedBy: d.blockedBy,
    shadow: d.shadow,
    entryEvaluated: d.entryEvaluated,
    atrAvailable: d.atrAvailable,
    hypothetical: d.hypothetical,
    setup: d.setupMeta
      ? Object.fromEntries(Object.entries(d.setupMeta)
        .filter(([k]) => !/At$|From$|To$/.test(k))
        .sort(([a], [b]) => a.localeCompare(b)))
      : null,
  }));
  const tradeCore = (ts) => ts.map((t) => {
    const o = stripMeta(t);
    delete o.entryBar;
    delete o.exitBar;
    return o;
  });
  const blockedCore = (bs) => bs.map((b) => ({
    setupId: b.setupId,
    key: b.key,
    accountId: b.accountId,
    sleeve: b.sleeve,
    sym: b.sym,
    at: b.at,
    utcDay: b.utcDay,
    utcHour: b.utcHour,
    direction: b.direction,
    entryResult: b.entryResult,
    blockedBy: b.blockedBy,
    entryCheckStatus: b.entryCheckStatus,
    shadowEvaluated: b.shadowEvaluated,
    executed: b.executed,
    diagnosticOnly: b.diagnosticOnly,
    outcome: stripMeta(b.hypotheticalOutcome),
  }));
  for (const s of lab.SLEEVES) {
    const ref = accountState(refDir, s.id);
    const roll = accountState(rollDir, s.id);
    assert.deepEqual(decisionCore(roll.decisions), decisionCore(ref.decisions));
    assert.deepEqual(roll.execution, ref.execution);
    assert.deepEqual(tradeCore(roll.closedTrades), tradeCore(ref.closedTrades));
    assert.deepEqual(blockedCore(roll.blockedSetups), blockedCore(ref.blockedSetups));
    assert.deepEqual(
      readJsonl(lab.accountPaths(rollDir, s.id).signals),
      readJsonl(lab.accountPaths(refDir, s.id).signals),
    );
    assert.deepEqual(
      readJsonl(lab.accountPaths(rollDir, s.id).fills),
      readJsonl(lab.accountPaths(refDir, s.id).fills),
    );
  }

  // Tampering with the archive (duplicate bar) must fail verification.
  const tamperD = tmpDir();
  fs.cpSync(rollDir, tamperD, { recursive: true });
  const barFile = lab.labPaths(tamperD).bars.BTC_4h;
  const rows = readJsonl(barFile);
  fs.writeFileSync(barFile, [...rows, rows[0]].map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.ok(lab.verifyLabOutputs(tamperD).some((f) => /duplicate\/unsorted bar/.test(f)));
});

// Tests for the read-only website Strategy Lab widget exporter.
// Run: node --test test/strategy_lab_export_widget.test.mjs
//
// Pinned properties:
//   1. the exporter reads only verified Strategy Lab outputs and keeps the
//      paper-only / diagnostic / not-live-trading labels;
//   2. waiting state exports five isolated sleeves at $10,000 with no signals;
//   3. fired signals and blocked setups stay separated, with blocked outcomes
//      marked hypothetical and excluded from account P&L;
//   4. tampered/unverified lab output is refused and no widget file is written.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const lab = require('../scripts/strategy_lab.js');
const widget = require('../scripts/strategy_lab_export_widget.js');

const H4 = 144e5;
const DAY = 864e5;
const FIRST_CLOSE = '2027-01-04T00:00:00.000Z';
const FIRST_DECISION_MS = Date.parse(FIRST_CLOSE);
const INIT_NOW = FIRST_DECISION_MS - H4;
const LATE_NOW = Date.parse('2027-02-15T12:05:00Z');
const ANCHOR_DAY = Date.UTC(2027, 0, 1);

const iso = (ms) => new Date(ms).toISOString();
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'strategy-lab-widget-'));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function mkBar(t, close, open, rangePct) {
  return {
    t,
    open,
    high: Math.max(open, close) * (1 + rangePct),
    low: Math.min(open, close) * (1 - rangePct),
    close,
  };
}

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

test('waiting lab exports paper-only widget with five flat $10,000 sleeves and no signals', () => {
  const dir = tmpDir();
  lab.initializeLab({ outDir: dir, now: INIT_NOW });
  const outDir = tmpDir();
  const outFile = path.join(outDir, 'strategy_lab.json');
  const payload = widget.exportWidget({
    outDir: dir,
    outFile,
    exportedAt: '2026-12-25T12:30:00.000Z',
  });

  assert.equal(payload.schema, 1);
  assert.equal(payload.paperOnly, true);
  assert.equal(payload.diagnosticOnly, true);
  assert.equal(payload.notLiveTrading, true);
  assert.match(payload.label, /DIAGNOSTIC ONLY - NOT LIVE TRADING/);
  assert.equal(payload.status, 'WAITING_FOR_START');
  assert.equal(payload.generatedAt, '2026-12-25T12:30:00.000Z');
  assert.equal(payload.start.registeredAt, iso(INIT_NOW));
  assert.equal(payload.start.firstEligibleDecisionClose, FIRST_CLOSE);
  assert.equal(payload.start.startEquity, 10000);
  assert.equal(payload.start.reviewCheckpoints.primary.at, '2027-07-04T00:00:00.000Z');
  assert.equal(payload.summary.totalFiredSignalsAcrossAccounts, 0);
  assert.equal(payload.summary.totalClosedTradesAcrossAccounts, 0);
  assert.deepEqual(payload.recentSignals, []);
  assert.deepEqual(payload.recentBlockedSetups, []);
  assert.deepEqual(payload.recentDecisions, []);

  assert.equal(payload.sleeves.length, 5);
  assert.deepEqual(payload.sleeves.map((a) => a.accountId), lab.SLEEVE_IDS);
  for (const a of payload.sleeves) {
    assert.equal(a.lastStatus, 'WAITING_FOR_START');
    assert.equal(a.signalsTotal, 0);
    assert.equal(a.execution.finalRealizedEquity, 10000);
    assert.equal(a.execution.mtmEquity, 10000);
    assert.equal(a.execution.sampleStatus, 'insufficient');
    assert.equal(a.blockedSetups.hypotheticalOnly, true);
    assert.deepEqual(a.open, []);
    assert.deepEqual(a.pending, []);
  }

  assert.deepEqual(readJson(outFile), payload);
  assert.deepEqual(fs.readdirSync(outDir), ['strategy_lab.json']);
});

test('active lab exports fired signals and marks blocked setups hypothetical-only', () => {
  const dir = tmpDir();
  lab.initializeLab({ outDir: dir, now: INIT_NOW });
  const run = lab.executeLab({ outDir: dir, now: LATE_NOW, ...makeFeed(LATE_NOW) });
  assert.equal(run.status, 'OK');
  assert.ok(lab.verifyLabOutputs(dir).length === 0);

  const outFile = path.join(tmpDir(), 'strategy_lab.json');
  const payload = widget.exportWidget({ outDir: dir, outFile, exportedAt: '2027-02-15T12:10:00.000Z' });
  assert.equal(payload.status, 'OK');
  assert.equal(payload.sleeves.length, 5);

  const sum = (fn) => payload.sleeves.reduce((total, a) => total + fn(a), 0);
  assert.equal(payload.summary.totalFiredSignalsAcrossAccounts, sum((a) => a.signalsTotal));
  assert.equal(payload.summary.totalExecutableSignalsAcrossAccounts, sum((a) => a.executableSignals));
  assert.equal(payload.summary.totalBlockedSignalsAcrossAccounts, sum((a) => a.blockedSignals));
  assert.equal(payload.summary.totalClosedTradesAcrossAccounts, sum((a) => a.closedTrades));
  assert.equal(payload.summary.totalBlockedSetupsAcrossAccounts, sum((a) => a.blockedSetups.total));
  assert.ok(sum((a) => a.signalsTotal) > 0, 'fixture must produce fired sleeve signals');
  assert.ok(payload.recentSignals.length > 0);

  const sleeveIds = new Set(payload.sleeves.map((a) => a.accountId));
  for (const sig of payload.recentSignals) {
    assert.ok(sleeveIds.has(sig.sleeve));
    assert.equal(sig.accountId, sig.sleeve);
    assert.ok(sig.direction === 'LONG' || sig.direction === 'SHORT');
    assert.ok(Date.parse(sig.at) >= FIRST_DECISION_MS);
    if (sig.hypothetical) {
      assert.ok(sig.blockedBy === 'POSITION' || sig.blockedBy === 'PORTFOLIO');
    }
  }

  assert.ok(payload.summary.totalBlockedSetupsAcrossAccounts > 0, 'fixture must produce blocked setups');
  assert.ok(payload.recentBlockedSetups.length > 0);
  for (const b of payload.recentBlockedSetups) {
    assert.ok(sleeveIds.has(b.sleeve));
    assert.equal(b.accountId, b.sleeve);
    assert.equal(b.executed, false);
    assert.equal(b.diagnosticOnly, true);
    assert.equal(b.hypotheticalOutcome.hypothetical, true);
    assert.equal(b.hypotheticalOutcome.excludedFromAccountPnl, true);
    assert.equal(b.hypotheticalOutcome.diagnosticOnly, true);
    assert.ok(Date.parse(b.at) >= FIRST_DECISION_MS);
  }

  for (const d of payload.recentDecisions) {
    assert.ok(sleeveIds.has(d.sleeve));
    assert.equal(d.accountId, d.sleeve);
    assert.ok(Date.parse(d.at) >= FIRST_DECISION_MS);
  }
  assert.deepEqual(readJson(outFile), payload);
});

test('exporter refuses unverified or non-paper lab output and writes nothing', () => {
  const dir = tmpDir();
  lab.initializeLab({ outDir: dir, now: INIT_NOW });
  const reportFile = lab.labPaths(dir).report;
  const report = readJson(reportFile);
  report.paperOnly = false;
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n', 'utf8');

  const outDir = tmpDir();
  const outFile = path.join(outDir, 'strategy_lab.json');
  assert.throws(
    () => widget.exportWidget({ outDir: dir, outFile, exportedAt: '2027-01-05T00:00:00.000Z' }),
    /refusing to export: Strategy Lab failed verification/,
  );
  assert.equal(fs.existsSync(outFile), false);
  assert.deepEqual(fs.readdirSync(outDir), []);
});

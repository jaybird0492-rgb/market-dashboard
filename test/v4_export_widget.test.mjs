// Tests for the read-only website V4 paper-test widget exporter.
// Run: node --test test/v4_export_widget.test.mjs
//
// Pinned properties:
//   1. the exporter reads only the isolated v4 paper state and refuses any
//      non-v4 or non-paper source;
//   2. the widget payload keeps the paper-only / not-live-trading labels and
//      preserves the registered start and review checkpoints;
//   3. first-choice signals are separated from runner-up signals;
//   4. latest per-symbol decisions, open paper positions and pending entries
//      are exposed for the compact website widget;
//   5. stale/failed run metadata is carried through without turning it into a
//      no-signal candle;
//   6. the atomic export writes the expected JSON file.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const widget = require('../scripts/v4_export_widget.js');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'v4-widget-'));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');

const START = {
  registeredAt: '2026-12-20T15:34:32.330Z',
  firstEligibleDecisionClose: '2026-12-21T00:00:00.000Z',
  firstEligibleBarOpen: '2026-12-20T20:00:00.000Z',
  startEquity: 10000,
  reviewCheckpoint: {
    primaryMonths: 6,
    primaryAt: '2027-06-21T00:00:00.000Z',
    finalMonths: 12,
    finalAt: '2027-12-21T00:00:00.000Z',
  },
};

function baseState(overrides = {}) {
  return {
    schema: 1,
    accountId: 'v4',
    paperOnly: true,
    experimental: true,
    label: 'V4-RUNNER-UP EXPERIMENTAL PAPER ACCOUNT - separate state, paper only',
    start: { ...START },
    createdAt: '2026-12-20T15:38:58.612Z',
    updatedAt: '2026-12-21T00:25:54.402Z',
    lastAttemptAt: '2026-12-21T00:25:54.402Z',
    lastGoodAt: '2026-12-21T00:25:54.402Z',
    lastStatus: 'OK',
    processedCloses: { BTC: '2026-12-21T00:00:00.000Z', ETH: '2026-12-21T00:00:00.000Z' },
    decisions: [],
    closedTrades: [],
    openPositions: [],
    pending: [],
    execution: {
      closedTrades: 0,
      openPositions: 0,
      pendingEntries: 0,
      wins: 0,
      losses: 0,
      winRatePct: null,
      totalClosedR: 0,
      netRealizedPnlUsd: 0,
      netRealizedPct: 0,
      openUnrealizedPnlUsd: 0,
      netMtmPnlUsd: 0,
      netMtmPct: 0,
      finalRealizedEquity: 10000,
      mtmEquity: 10000,
      maxDrawdownPct: 0,
    },
    ...overrides,
  };
}

function baseComparison(overrides = {}) {
  return {
    schema: 1,
    paperOnly: true,
    notLiveTrading: true,
    generatedAt: '2026-12-21T00:25:54.402Z',
    status: 'OK',
    start: { ...START },
    note: 'Early forward sample: do not claim success from the first extra signal.',
    currentRun: { at: '2026-12-21T00:25:54.402Z', status: 'OK' },
    accounts: {
      v3: {
        lastStatus: 'OK',
        processedCloses: { BTC: '2026-12-21T00:00:00.000Z', ETH: '2026-12-21T00:00:00.000Z' },
        signalsTotal: 0,
        fillsTotal: 0,
        dayMetrics: { fullUtcDays: 0, daysWithAnySignal: 0, longestDryDays: 0, perSymbol: {} },
      },
      v4: {
        lastStatus: 'OK',
        processedCloses: { BTC: '2026-12-21T00:00:00.000Z', ETH: '2026-12-21T00:00:00.000Z' },
        signalsTotal: 0,
        firstChoiceSignals: 0,
        runnerUpSignals: 0,
        fillsTotal: 0,
        dayMetrics: {
          fullUtcDays: 0,
          daysWithAnySignal: 0,
          daySignalRatePct: null,
          longestDryDays: 0,
          perSymbol: {
            BTC: { signalDays: 0, signalDayRatePct: null },
            ETH: { signalDays: 0, signalDayRatePct: null },
          },
        },
      },
    },
    comparison: {
      pairedDays: {
        commonFullDays: 0,
        signalInBoth: 0,
        v3Only: 0,
        v4Only: 0,
        neither: 0,
        v4MinusV3SignalDays: 0,
      },
    },
    dataQuality: {
      dataFailureRuns: 0,
      failedRuns: 0,
      lastDataFailure: null,
      lastFailedRun: null,
    },
    ...overrides,
  };
}

test('waiting payload keeps the paper-only labels and registered start', () => {
  const payload = widget.buildV4WidgetPayload({
    state: baseState({ lastStatus: 'WAITING_FOR_START', processedCloses: {} }),
    comparison: baseComparison({ status: 'WAITING_FOR_START' }),
    exportedAt: '2026-12-20T16:00:00.000Z',
  });
  assert.equal(payload.paperOnly, true);
  assert.equal(payload.notLiveTrading, true);
  assert.equal(payload.experimental, true);
  assert.equal(payload.status, 'WAITING_FOR_START');
  assert.equal(payload.start.registeredAt, START.registeredAt);
  assert.equal(payload.start.firstEligibleDecisionClose, START.firstEligibleDecisionClose);
  assert.equal(payload.start.reviewCheckpoint.primaryAt, START.reviewCheckpoint.primaryAt);
  assert.equal(payload.summary.signalsTotal, 0);
  assert.equal(payload.summary.fillsTotal, 0);
  assert.equal(payload.summary.dayMetrics.fullUtcDays, 0);
  assert.equal(payload.symbols.BTC.latest, null);
  assert.equal(payload.symbols.ETH.position, null);
  assert.deepEqual(payload.recentSignals, []);
  assert.deepEqual(payload.recentDecisions, []);
});

test('active payload separates first-choice and runner-up signals and exposes latest state', () => {
  const decisions = [
    {
      key: 'BTC@2026-12-21T00:00:00.000Z', sym: 'BTC', at: '2026-12-21T00:00:00.000Z',
      dataStatus: 'OK', strategy: 'DONCHIAN_4H', topChoice: 'DONCHIAN_4H', chosenScore: 92,
      entryResult: 'LONG', entryCheckStatus: 'EVALUATED', fallbackUsed: false,
      ownerStrategy: 'DONCHIAN_4H', tradeOwner: 'DONCHIAN_4H', reason_code: 'TREND_ALIGNED',
    },
    {
      key: 'ETH@2026-12-21T00:00:00.000Z', sym: 'ETH', at: '2026-12-21T00:00:00.000Z',
      dataStatus: 'OK', strategy: 'DONCHIAN_4H', topChoice: 'DONCHIAN_4H', chosenScore: 90,
      entryResult: 'SHORT', entryCheckStatus: 'EVALUATED', fallbackUsed: true,
      ownerStrategy: 'FAILED_BREAKOUT_REVERSAL', tradeOwner: 'FAILED_BREAKOUT_REVERSAL',
      reason_code: 'TREND_ALIGNED',
    },
    {
      key: 'BTC@2026-12-21T04:00:00.000Z', sym: 'BTC', at: '2026-12-21T04:00:00.000Z',
      dataStatus: 'OK', strategy: 'PULLBACK_TREND', topChoice: 'PULLBACK_TREND', chosenScore: 88,
      entryResult: 'NO_SIGNAL', entryCheckStatus: 'EVALUATED', fallbackUsed: false,
      ownerStrategy: null, tradeOwner: null, reason_code: 'PULLBACK',
    },
  ];
  const state = baseState({
    decisions,
    openPositions: [{
      sym: 'BTC', dir: 1, strategy: 'DONCHIAN_4H', entryFill: 90000, stop: 88000,
      unrealR: 0.5, unrealPnl: 75, entryT: Date.parse('2026-12-21T00:00:00.000Z'),
      fallbackUsed: false, ownerStrategy: 'DONCHIAN_4H', topChoice: 'DONCHIAN_4H',
    }],
    pending: [{
      sym: 'ETH', dir: -1, strategy: 'FAILED_BREAKOUT_REVERSAL',
      nextOpenT: Date.parse('2026-12-21T04:00:00.000Z'),
    }],
    execution: {
      ...baseState().execution,
      closedTrades: 1, openPositions: 1, pendingEntries: 1,
      netRealizedPnlUsd: 120.5, netRealizedPct: 1.205,
      netMtmPnlUsd: 195.5, netMtmPct: 1.955, maxDrawdownPct: -2.5,
      finalRealizedEquity: 10120.5, mtmEquity: 10195.5,
    },
  });
  const comparison = baseComparison();
  comparison.accounts.v4 = {
    ...comparison.accounts.v4,
    signalsTotal: 2,
    firstChoiceSignals: 1,
    runnerUpSignals: 1,
    fillsTotal: 1,
    dayMetrics: {
      fullUtcDays: 1,
      daysWithAnySignal: 1,
      daySignalRatePct: 100,
      longestDryDays: 0,
      perSymbol: {
        BTC: { signalDays: 1, signalDayRatePct: 100 },
        ETH: { signalDays: 1, signalDayRatePct: 100 },
      },
    },
  };
  const payload = widget.buildV4WidgetPayload({ state, comparison, exportedAt: '2026-12-21T04:05:00.000Z' });

  assert.equal(payload.summary.signalsTotal, 2);
  assert.equal(payload.summary.firstChoiceSignals, 1);
  assert.equal(payload.summary.runnerUpSignals, 1);
  assert.equal(payload.summary.fillsTotal, 1);
  assert.equal(payload.summary.execution.netRealizedPnlUsd, 120.5);
  assert.equal(payload.summary.execution.maxDrawdownPct, -2.5);
  assert.equal(payload.recentSignals.length, 2);
  assert.equal(payload.recentSignals.find((d) => d.sym === 'ETH').isRunnerUp, true);
  assert.equal(payload.recentSignals.find((d) => d.sym === 'BTC').isRunnerUp, false);
  assert.equal(payload.recentDecisions.length, 3);
  assert.equal(payload.symbols.BTC.latest.at, '2026-12-21T04:00:00.000Z');
  assert.equal(payload.symbols.BTC.latest.entryResult, 'NO_SIGNAL');
  assert.equal(payload.symbols.BTC.position.side, 'LONG');
  assert.equal(payload.symbols.BTC.position.unrealR, 0.5);
  assert.equal(payload.symbols.ETH.pending.side, 'SHORT');
  assert.equal(payload.symbols.ETH.pending.nextOpenAt, '2026-12-21T04:00:00.000Z');
});

test('stale and failed metadata is carried without masquerading as a no-signal day', () => {
  const staleAt = '2026-12-21T08:00:00.000Z';
  const state = baseState({
    lastStatus: 'STALE_DATA',
    lastFailure: { status: 'STALE_DATA', at: staleAt, reasons: ['BTC 4h bar is stale'] },
  });
  const comparison = baseComparison({
    status: 'STALE_DATA',
    dataQuality: {
      dataFailureRuns: 1,
      failedRuns: 0,
      lastDataFailure: { status: 'STALE_DATA', at: staleAt, reasons: ['BTC 4h bar is stale'] },
      lastFailedRun: null,
    },
  });
  const payload = widget.buildV4WidgetPayload({ state, comparison, exportedAt: staleAt });
  assert.equal(payload.status, 'STALE_DATA');
  assert.equal(payload.summary.dataFailureRuns, 1);
  assert.equal(payload.summary.failedRuns, 0);
  assert.equal(payload.lastFailure.status, 'STALE_DATA');
  assert.deepEqual(payload.lastFailure.reasons, ['BTC 4h bar is stale']);
  assert.equal(payload.summary.signalsTotal, 0);
  assert.equal(payload.summary.dayMetrics.daysWithAnySignal, 0);
});

test('exporter refuses non-v4 or non-paper sources', () => {
  assert.throws(
    () => widget.buildV4WidgetPayload({ state: baseState({ accountId: 'v3' }), comparison: baseComparison() }),
    /not the isolated v4 account/,
  );
  assert.throws(
    () => widget.buildV4WidgetPayload({ state: baseState({ paperOnly: false }), comparison: baseComparison() }),
    /paper-only experimental/,
  );
  assert.throws(
    () => widget.buildV4WidgetPayload({
      state: baseState(),
      comparison: baseComparison({ notLiveTrading: false }),
    }),
    /paper-only \/ not-live-trading/,
  );
  assert.throws(
    () => widget.buildV4WidgetPayload({
      state: baseState(),
      comparison: baseComparison({ start: { ...START, registeredAt: '2026-12-20T16:00:00.000Z' } }),
    }),
    /does not match the v4 account start/,
  );
});

test('exportWidget writes the widget JSON atomically', () => {
  const dir = tmpDir();
  const stateFile = path.join(dir, 'state.json');
  const comparisonFile = path.join(dir, 'comparison.json');
  const outFile = path.join(dir, 'web', 'data', 'v4_forward.json');
  writeJson(stateFile, baseState({ lastStatus: 'WAITING_FOR_START', processedCloses: {} }));
  writeJson(comparisonFile, baseComparison({ status: 'WAITING_FOR_START' }));

  const payload = widget.exportWidget({
    stateFile,
    comparisonFile,
    outFile,
    exportedAt: '2026-12-20T16:30:00.000Z',
  });
  assert.equal(fs.existsSync(outFile), true);
  assert.equal(fs.existsSync(outFile + '.tmp'), false);
  const onDisk = readJson(outFile);
  assert.deepEqual(onDisk, payload);
  assert.equal(onDisk.status, 'WAITING_FOR_START');
  assert.equal(onDisk.generatedAt, '2026-12-20T16:30:00.000Z');
});

// Export the isolated Strategy Lab into a small read-only website widget.
//
// Reads ONLY the verified Strategy Lab outputs under data/strategy_lab/ and
// writes web/data/strategy_lab.json. It never touches production v3 state,
// the frozen v4 comparison, web/data/chooser.json, or sends orders.
//
// Usage:
//   node scripts/strategy_lab_export_widget.js
const fs = require('fs');
const path = require('path');
const lab = require('./strategy_lab');

const ROOT = path.join(__dirname, '..');
const DEFAULT_OUT = path.join(ROOT, 'web', 'data', 'strategy_lab.json');
const DEFAULT_LAB_DIR = path.join(ROOT, 'data', 'strategy_lab');
const RECENT_SIGNALS = 30;
const RECENT_BLOCKED = 12;
const RECENT_DECISIONS = 20;
const SLEEVE_IDS = lab.SLEEVE_IDS;

const arr = (v) => (Array.isArray(v) ? v : []);
const finiteOrNull = (v) => (Number.isFinite(v) ? v : null);
const finiteOrZero = (v) => (Number.isFinite(v) ? v : 0);

function readJson(file, label) {
  if (!fs.existsSync(file)) throw new Error(`missing ${label}: ${file}`);
  const raw = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`invalid ${label} JSON (${file}): ${e.message}`);
  }
}

function readJsonl(file, label) {
  if (!fs.existsSync(file)) throw new Error(`missing ${label}: ${file}`);
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line, i) => {
    try {
      return JSON.parse(line);
    } catch (e) {
      throw new Error(`invalid ${label} JSONL line ${i + 1} (${file}): ${e.message}`);
    }
  });
}

function trimFailure(f) {
  if (!f) return null;
  return {
    at: f.at || f.checkedAt || null,
    status: f.status || null,
    dataFailure: f.dataFailure === true,
    failedRun: f.failedRun === true,
    reasons: arr(f.reasons),
    error: f.error || null,
  };
}

function trimCurrentRun(r) {
  if (!r) return null;
  return {
    at: r.at || null,
    status: r.status || null,
    dataFailure: r.dataFailure === true,
    failedRun: r.failedRun === true,
    firstEligibleDecisionClose: r.firstEligibleDecisionClose || null,
    reasons: arr(r.reasons),
    error: r.error || null,
    barArchive: r.barArchive && typeof r.barArchive === 'object'
      ? {
        seeded: r.barArchive.seeded === true,
        added: finiteOrZero(r.barArchive.added),
        duplicates: finiteOrZero(r.barArchive.duplicates),
        conflicts: finiteOrZero(r.barArchive.conflicts),
      }
      : null,
  };
}

function trimExecution(e = {}) {
  return {
    closedTrades: finiteOrZero(e.closedTrades),
    openPositions: finiteOrZero(e.openPositions),
    pendingEntries: finiteOrZero(e.pendingEntries),
    wins: finiteOrZero(e.wins),
    losses: finiteOrZero(e.losses),
    winRatePct: finiteOrNull(e.winRatePct),
    totalClosedR: finiteOrZero(e.totalClosedR),
    expectancyR: finiteOrNull(e.expectancyR),
    profitFactor: finiteOrNull(e.profitFactor),
    netRealizedPnlUsd: finiteOrZero(e.netRealizedPnlUsd),
    netRealizedPct: finiteOrZero(e.netRealizedPct),
    openUnrealizedPnlUsd: finiteOrZero(e.openUnrealizedPnlUsd),
    netMtmPnlUsd: finiteOrZero(e.netMtmPnlUsd),
    netMtmPct: finiteOrZero(e.netMtmPct),
    finalRealizedEquity: finiteOrNull(e.finalRealizedEquity),
    mtmEquity: finiteOrNull(e.mtmEquity),
    maxDrawdownPct: finiteOrZero(e.maxDrawdownPct),
    sampleStatus: e.sampleStatus || 'insufficient',
    lastTradeAt: e.lastTradeAt || null,
  };
}

function trimDayMetrics(d = {}) {
  const per = d.perSymbol && typeof d.perSymbol === 'object' ? d.perSymbol : {};
  const dry = d.dryWindow && typeof d.dryWindow === 'object' ? d.dryWindow : {};
  const dryWindow = {};
  for (const key of ['5', '10']) {
    const w = dry[key] && typeof dry[key] === 'object' ? dry[key] : {};
    dryWindow[key] = {
      dryWindows: finiteOrZero(w.dryWindows),
      totalWindows: finiteOrZero(w.totalWindows),
      ratePct: finiteOrNull(w.ratePct),
    };
  }
  const perSym = {};
  for (const sym of ['BTC', 'ETH']) {
    const s = per[sym] && typeof per[sym] === 'object' ? per[sym] : {};
    perSym[sym] = {
      signalDays: finiteOrZero(s.signalDays),
      signalDayRatePct: finiteOrNull(s.signalDayRatePct),
      signalEventsAllBars: finiteOrZero(s.signalEventsAllBars),
      signalEventsOnFullDays: finiteOrZero(s.signalEventsOnFullDays),
    };
  }
  return {
    mode: d.mode || null,
    fullUtcDays: finiteOrZero(d.fullUtcDays),
    firstFullDay: d.firstFullDay || null,
    lastFullDay: d.lastFullDay || null,
    expectedFullDaysToDate: finiteOrZero(d.expectedFullDaysToDate),
    daysWithAnySignal: finiteOrZero(d.daysWithAnySignal),
    daySignalRatePct: finiteOrNull(d.daySignalRatePct),
    daySignalRateWilson95: d.daySignalRateWilson95 || null,
    perSymbol: perSym,
    bothSymbolsSameDay: finiteOrZero(d.bothSymbolsSameDay),
    bothSymbolsSameDayRatePct: finiteOrNull(d.bothSymbolsSameDayRatePct),
    longestDryDays: finiteOrZero(d.longestDryDays),
    dryWindow,
  };
}

function trimBlockedSummary(b = {}) {
  return {
    total: finiteOrZero(b.total),
    positionBlocked: finiteOrZero(b.positionBlocked),
    portfolioBlocked: finiteOrZero(b.portfolioBlocked),
    closed: finiteOrZero(b.closed),
    open: finiteOrZero(b.open),
    pendingExit: finiteOrZero(b.pendingExit),
    pendingNextOpen: finiteOrZero(b.pendingNextOpen),
    unresolved: finiteOrZero(b.unresolved),
    closedWins: finiteOrZero(b.closedWins),
    closedWinRatePct: finiteOrNull(b.closedWinRatePct),
    closedExpectancyR: finiteOrNull(b.closedExpectancyR),
    closedTotalR: finiteOrZero(b.closedTotalR),
    closedTotalPnlUsd: finiteOrZero(b.closedTotalPnlUsd),
    hypotheticalOnly: b.hypotheticalOnly === true,
    note: b.note || null,
  };
}

function trimAccount(a = {}) {
  return {
    accountId: a.accountId || null,
    sleeve: a.sleeve || null,
    name: a.name || null,
    key: a.key || null,
    role: a.role || null,
    label: a.label || null,
    version: a.version || null,
    lastStatus: a.lastStatus || null,
    lastGoodAt: a.lastGoodAt || null,
    lastAttemptAt: a.lastAttemptAt || null,
    processedCloses: a.processedCloses && typeof a.processedCloses === 'object' ? a.processedCloses : {},
    signalsTotal: finiteOrZero(a.signalsTotal),
    executableSignals: finiteOrZero(a.executableSignals),
    blockedSignals: finiteOrZero(a.blockedSignals),
    fillsTotal: finiteOrZero(a.fillsTotal),
    fillEventsTotal: finiteOrZero(a.fillEventsTotal),
    closedTrades: finiteOrZero(a.closedTrades),
    openPositions: finiteOrZero(a.openPositions),
    pendingEntries: finiteOrZero(a.pendingEntries),
    unfilledSignals: finiteOrZero(a.unfilledSignals),
    wins: finiteOrZero(a.wins),
    losses: finiteOrZero(a.losses),
    winRatePct: finiteOrNull(a.winRatePct),
    totalClosedR: finiteOrZero(a.totalClosedR),
    expectancyR: finiteOrNull(a.expectancyR),
    profitFactor: finiteOrNull(a.profitFactor),
    openUnrealizedPnlUsd: finiteOrZero(a.openUnrealizedPnlUsd),
    execution: trimExecution(a.execution || {}),
    dayMetrics: trimDayMetrics(a.dayMetrics || {}),
    firedDayMetrics: trimDayMetrics(a.firedDayMetrics || {}),
    blockedSetups: trimBlockedSummary(a.blockedSetups || {}),
    open: arr(a.open).map((p) => ({
      sym: p.sym || null,
      side: p.side || null,
      strategy: p.strategy || null,
      openedAt: p.openedAt || null,
      entry: finiteOrNull(p.entry),
      stop: finiteOrNull(p.stop),
      mark: finiteOrNull(p.mark),
      unrealPnlUsd: finiteOrNull(p.unrealPnlUsd),
      unrealR: finiteOrNull(p.unrealR),
      signalKey: p.signalKey || null,
    })),
    pending: arr(a.pending).map((p) => ({
      sym: p.sym || null,
      side: p.side || null,
      signalAt: p.signalAt || null,
      nextOpenAt: p.nextOpenAt || null,
      signalKey: p.signalKey || null,
    })),
    dataFailureRuns: finiteOrZero(a.dataFailureRuns),
    failedRuns: finiteOrZero(a.failedRuns),
  };
}

function trimSignal(s = {}) {
  return {
    signalId: s.signalId || s.key || null,
    key: s.key || null,
    accountId: s.accountId || null,
    sleeve: s.sleeve || null,
    sym: s.sym || null,
    at: s.at || null,
    barOpenT: s.barOpenT || null,
    utcDay: s.utcDay || null,
    utcHour: Number.isFinite(s.utcHour) ? s.utcHour : null,
    strategy: s.strategy || null,
    direction: s.direction || null,
    entryDirection: s.entryDirection === 1 || s.entryDirection === -1 ? s.entryDirection : null,
    source: s.source || null,
    shadowEvaluated: s.shadowEvaluated === true,
    executableAtDetection: s.executableAtDetection === true,
    blockedBy: s.blockedBy || null,
    fillStatus: s.fillStatus || null,
    outcomeStatus: s.outcomeStatus || null,
    outcomeR: finiteOrNull(s.outcomeR),
    outcomePnlUsd: finiteOrNull(s.outcomePnlUsd),
    exitReason: s.exitReason || null,
    tradeId: s.tradeId || null,
    signalKey: s.signalKey || null,
    hypothetical: s.hypothetical === true,
    note: s.note || null,
  };
}

function trimHypotheticalOutcome(h = {}) {
  return {
    hypothetical: h.hypothetical === true,
    diagnosticOnly: h.diagnosticOnly === true,
    excludedFromAccountPnl: h.excludedFromAccountPnl === true,
    sleeve: h.sleeve || null,
    sym: h.sym || null,
    signalAt: h.signalAt || null,
    direction: h.direction || null,
    status: h.status || null,
    reason: h.reason || null,
    pendingExitReason: h.pendingExitReason || null,
    entryAt: h.entryAt || null,
    entryFill: finiteOrNull(h.entryFill),
    stop: finiteOrNull(h.stop),
    qty: finiteOrNull(h.qty),
    riskUsd: finiteOrNull(h.riskUsd),
    equityBefore: finiteOrNull(h.equityBefore),
    exitAt: h.exitAt || null,
    exitFill: finiteOrNull(h.exitFill),
    exitReason: h.exitReason || null,
    barsHeld: finiteOrNull(h.barsHeld),
    holdHours: finiteOrNull(h.holdHours),
    gross: finiteOrNull(h.gross),
    fees: finiteOrNull(h.fees),
    funding: finiteOrNull(h.funding),
    pnlUsd: finiteOrNull(h.pnlUsd),
    rMultiple: finiteOrNull(h.rMultiple),
    outcome: h.outcome || null,
    mfeR: finiteOrNull(h.mfeR),
    maeR: finiteOrNull(h.maeR),
    mark: finiteOrNull(h.mark),
    markAt: h.markAt || null,
    mtmPnlUsd: finiteOrNull(h.mtmPnlUsd),
    mtmR: finiteOrNull(h.mtmR),
    note: h.note || null,
  };
}

function trimBlockedSetup(b = {}) {
  return {
    setupId: b.setupId || b.key || null,
    key: b.key || null,
    accountId: b.accountId || null,
    sleeve: b.sleeve || null,
    sym: b.sym || null,
    at: b.at || null,
    utcDay: b.utcDay || null,
    utcHour: Number.isFinite(b.utcHour) ? b.utcHour : null,
    direction: b.direction || null,
    entryResult: b.entryResult || null,
    blockedBy: b.blockedBy || null,
    entryCheckStatus: b.entryCheckStatus || null,
    shadowEvaluated: b.shadowEvaluated === true,
    executed: b.executed === true,
    diagnosticOnly: b.diagnosticOnly === true,
    note: b.note || null,
    hypotheticalOutcome: trimHypotheticalOutcome(b.hypotheticalOutcome || {}),
  };
}

function trimDecision(d = {}) {
  return {
    key: d.key || null,
    accountId: d.accountId || null,
    sleeve: d.sleeve || null,
    sym: d.sym || null,
    at: d.at || null,
    utcDay: d.utcDay || null,
    utcHour: Number.isFinite(d.utcHour) ? d.utcHour : null,
    dataStatus: d.dataStatus || null,
    entryResult: d.entryResult || null,
    entryCheckStatus: d.entryCheckStatus || null,
    blockedBy: d.blockedBy || null,
    shadow: d.shadow === true,
    entryDirection: d.entryDirection === 1 || d.entryDirection === -1 ? d.entryDirection : null,
    entryEvaluated: d.entryEvaluated === true,
    atrAvailable: d.atrAvailable === true,
    ownerStrategy: d.ownerStrategy || null,
    tradeOwner: d.tradeOwner || null,
    hypothetical: d.hypothetical === true,
  };
}

function sortDesc(rows, atKey, tieKeys) {
  return rows.slice().sort((a, b) => {
    const dt = (Date.parse(b[atKey] || '') || 0) - (Date.parse(a[atKey] || '') || 0);
    if (dt) return dt;
    for (const k of tieKeys) {
      const c = String(a[k] == null ? '' : a[k]).localeCompare(String(b[k] == null ? '' : b[k]));
      if (c) return c;
    }
    return 0;
  });
}

function buildStrategyLabWidgetPayload({
  outDir = DEFAULT_LAB_DIR,
  exportedAt = new Date().toISOString(),
} = {}) {
  const failures = lab.verifyLabOutputs(outDir);
  if (failures.length) {
    throw new Error(`refusing to export: Strategy Lab failed verification: ${failures.slice(0, 5).join('; ')}`);
  }

  const paths = lab.labPaths(outDir);
  const start = readJson(paths.start, 'lab start registration');
  const report = readJson(paths.report, 'lab report');
  if (start.paperOnly !== true || start.diagnosticOnly !== true || start.notLiveTrading !== true) {
    throw new Error('refusing to export: start registration is not paper-only / diagnostic / not-live-trading');
  }
  if (report.paperOnly !== true || report.diagnosticOnly !== true || report.notLiveTrading !== true) {
    throw new Error('refusing to export: lab report is not paper-only / diagnostic / not-live-trading');
  }
  if (report.label !== lab.LABEL) {
    throw new Error('refusing to export: lab report label mismatch');
  }
  if (!report.start || report.start.registeredAt !== start.registeredAt
    || report.start.firstEligibleDecisionClose !== start.firstEligibleDecisionClose) {
    throw new Error('refusing to export: report start does not match start registration');
  }
  if (report.firstEligibleDecisionClose !== start.firstEligibleDecisionClose
    || report.firstEligibleBarOpen !== start.firstEligibleBarOpen) {
    throw new Error('refusing to export: first eligible close mismatch');
  }

  const reportAccounts = report.accounts && typeof report.accounts === 'object' ? report.accounts : {};
  const sleeves = [];
  const allSignals = [];
  const allBlocked = [];
  const allDecisions = [];
  for (const s of lab.SLEEVES) {
    const ap = lab.accountPaths(outDir, s.id);
    const state = readJson(ap.state, `account state ${s.id}`);
    if (!state || state.accountId !== s.id || state.sleeve !== s.id
      || state.paperOnly !== true || state.diagnosticOnly !== true) {
      throw new Error(`refusing to export: account ${s.id} is not a marked isolated Strategy Lab account`);
    }
    const a = reportAccounts[s.id];
    if (!a || a.accountId !== s.id) {
      throw new Error(`refusing to export: report is missing account ${s.id}`);
    }
    if (!a.blockedSetups || a.blockedSetups.hypotheticalOnly !== true) {
      throw new Error(`refusing to export: blocked outcomes for ${s.id} are not marked hypothetical-only`);
    }
    const trimmed = trimAccount(a);
    trimmed.stateFile = `data/strategy_lab/accounts/${s.key}/state.json`;
    trimmed.signalLog = `data/strategy_lab/accounts/${s.key}/signals.jsonl`;
    trimmed.blockedLog = `data/strategy_lab/accounts/${s.key}/blocked_setups.jsonl`;
    sleeves.push(trimmed);

    for (const row of readJsonl(ap.signals, `signals log ${s.id}`)) {
      if (row.accountId !== s.id || row.sleeve !== s.id) {
        throw new Error(`refusing to export: cross-account signal log row for ${s.id}`);
      }
      allSignals.push(trimSignal(row));
    }
    for (const row of readJsonl(ap.blocked, `blocked setups log ${s.id}`)) {
      if (row.accountId !== s.id || row.sleeve !== s.id) {
        throw new Error(`refusing to export: cross-account blocked setup row for ${s.id}`);
      }
      if (row.executed !== false || row.diagnosticOnly !== true
        || !row.hypotheticalOutcome || row.hypotheticalOutcome.hypothetical !== true
        || row.hypotheticalOutcome.excludedFromAccountPnl !== true) {
        throw new Error(`refusing to export: blocked setup ${row.setupId || '?'} is not marked hypothetical-only`);
      }
      allBlocked.push(trimBlockedSetup(row));
    }
    for (const d of arr(state.decisions)) {
      if (d.accountId !== s.id || d.sleeve !== s.id) {
        throw new Error(`refusing to export: cross-account decision for ${s.id}`);
      }
      allDecisions.push(trimDecision(d));
    }
  }

  const reportSummary = report.summary || {};
  const union = reportSummary.unionCoverage || {};
  const dq = report.dataQuality || {};
  const activeIds = new Set(SLEEVE_IDS);
  if (sleeves.length !== lab.SLEEVES.length || sleeves.some((a) => !activeIds.has(a.accountId))) {
    throw new Error('refusing to export: sleeve account set is incomplete');
  }

  return {
    schema: 1,
    label: report.label || lab.LABEL,
    experiment: report.experiment || start.experiment || null,
    paperOnly: true,
    diagnosticOnly: true,
    notLiveTrading: true,
    generatedAt: exportedAt,
    status: report.status || 'UNAVAILABLE',
    preRegistration: report.preRegistration || start.preRegistration || null,
    note: report.note || null,
    start: {
      registeredAt: start.registeredAt,
      firstEligibleDecisionClose: start.firstEligibleDecisionClose,
      firstEligibleBarOpen: start.firstEligibleBarOpen,
      startEquity: finiteOrNull(start.startEquity),
      startState: start.startState || null,
      reviewCheckpoints: start.reviewCheckpoints || null,
      costs: start.costs || null,
      sizing: start.sizing || null,
      maxHoldBars: finiteOrNull(start.maxHoldBars),
    },
    currentRun: trimCurrentRun(report.currentRun),
    dataQuality: {
      runEvents: finiteOrZero(dq.runEvents),
      statusCounts: dq.statusCounts && typeof dq.statusCounts === 'object' ? dq.statusCounts : {},
      dataFailureRuns: finiteOrZero(dq.dataFailureRuns),
      failedRuns: finiteOrZero(dq.failedRuns),
      nonMarketRuns: finiteOrZero(dq.nonMarketRuns),
      lastDataFailure: trimFailure(dq.lastDataFailure),
      lastFailedRun: trimFailure(dq.lastFailedRun),
      note: dq.note || null,
    },
    summary: {
      sleeves: finiteOrZero(reportSummary.sleeves),
      sleevesWithSignals: arr(reportSummary.sleevesWithSignals),
      sleevesWithClosedTrades: arr(reportSummary.sleevesWithClosedTrades),
      totalFiredSignalsAcrossAccounts: finiteOrZero(reportSummary.totalFiredSignalsAcrossAccounts),
      totalExecutableSignalsAcrossAccounts: finiteOrZero(reportSummary.totalExecutableSignalsAcrossAccounts),
      totalBlockedSignalsAcrossAccounts: finiteOrZero(reportSummary.totalBlockedSignalsAcrossAccounts),
      totalClosedTradesAcrossAccounts: finiteOrZero(reportSummary.totalClosedTradesAcrossAccounts),
      totalOpenPositionsAcrossAccounts: finiteOrZero(reportSummary.totalOpenPositionsAcrossAccounts),
      totalBlockedSetupsAcrossAccounts: finiteOrZero(reportSummary.totalBlockedSetupsAcrossAccounts),
      unionCoverage: {
        commonFullUtcDays: finiteOrZero(union.commonFullUtcDays),
        anyFiredSignalDays: finiteOrZero(union.anyFiredSignalDays),
        anyFiredSignalDayRatePct: finiteOrNull(union.anyFiredSignalDayRatePct),
        anyExecutableSignalDays: finiteOrZero(union.anyExecutableSignalDays),
        anyExecutableSignalDayRatePct: finiteOrNull(union.anyExecutableSignalDayRatePct),
        hypotheticalOnly: union.hypotheticalOnly === true,
        note: union.note || null,
      },
      note: reportSummary.note || null,
    },
    sleeves,
    recentSignals: sortDesc(allSignals, 'at', ['accountId', 'sym', 'signalId']).slice(0, RECENT_SIGNALS),
    recentBlockedSetups: sortDesc(allBlocked, 'at', ['accountId', 'sym', 'setupId']).slice(0, RECENT_BLOCKED),
    recentDecisions: sortDesc(allDecisions, 'at', ['accountId', 'sym', 'key']).slice(0, RECENT_DECISIONS),
  };
}

function exportWidget({
  outDir = DEFAULT_LAB_DIR,
  outFile = DEFAULT_OUT,
  exportedAt = new Date().toISOString(),
} = {}) {
  const payload = buildStrategyLabWidgetPayload({ outDir, exportedAt });
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = `${outFile}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, outFile);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore cleanup failure */ }
    throw e;
  }
  return payload;
}

if (require.main === module) {
  try {
    const payload = exportWidget();
    console.log(`Strategy Lab widget exported: ${path.relative(ROOT, DEFAULT_OUT)} (status ${payload.status}, ${payload.summary.totalFiredSignalsAcrossAccounts} fired signals across 5 sleeves)`);
  } catch (e) {
    console.error(`Strategy Lab widget export failed: ${e.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  DEFAULT_OUT,
  DEFAULT_LAB_DIR,
  ACTIVE_SLEEVE_IDS: SLEEVE_IDS,
  buildStrategyLabWidgetPayload,
  exportWidget,
  trimDecision,
  trimSignal,
  trimBlockedSetup,
};

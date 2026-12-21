// Export the isolated V4 paper comparison into a small read-only website widget.
//
// Reads ONLY the verified forward comparison outputs under data/v4/forward/ and
// writes web/data/v4_forward.json. It never touches the production v3 chooser
// state or web/data/chooser.json, and it never sends orders.
//
// Usage:
//   node scripts/v4_export_widget.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DEFAULT_OUT = path.join(ROOT, 'web', 'data', 'v4_forward.json');
const DEFAULT_STATE = path.join(ROOT, 'data', 'v4', 'forward', 'accounts', 'v4', 'state.json');
const DEFAULT_COMPARISON = path.join(ROOT, 'data', 'v4', 'forward', 'comparison.json');
const SYMS = ['BTC', 'ETH'];
const RECENT_SIGNALS = 8;
const RECENT_DECISIONS = 10;

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const arr = (v) => (Array.isArray(v) ? v : []);
const atMs = (v) => {
  const ms = Date.parse(v || '');
  return Number.isFinite(ms) ? ms : -Infinity;
};
const round2 = (v) => (Number.isFinite(v) ? +v.toFixed(2) : null);
const isSignal = (d) => !!d && (d.entryResult === 'LONG' || d.entryResult === 'SHORT');

function readJson(file, label) {
  if (!fs.existsSync(file)) throw new Error(`missing ${label}: ${file}`);
  const raw = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`invalid ${label} JSON (${file}): ${e.message}`);
  }
}

function trimDecision(d) {
  if (!d) return null;
  const key = d.key || `${d.sym}@${d.at}`;
  return {
    key,
    sym: d.sym || null,
    at: d.at || null,
    barOpenT: d.barOpenT || null,
    dataStatus: d.dataStatus || null,
    strategy: d.strategy || null,
    topChoice: d.topChoice || d.strategy || null,
    chosenScore: Number.isFinite(d.chosenScore) ? d.chosenScore : null,
    minScore: Number.isFinite(d.minScore) ? d.minScore : null,
    entryResult: d.entryResult || null,
    entryCheckStatus: d.entryCheckStatus || null,
    blockedBy: d.blockedBy || null,
    fallbackUsed: d.fallbackUsed === true,
    ownerStrategy: d.ownerStrategy || null,
    tradeOwner: d.tradeOwner || null,
    reasonCode: d.reason_code || null,
    reason: d.reason || null,
    scores: d.scores && typeof d.scores === 'object' ? d.scores : null,
  };
}

function trimPosition(p) {
  if (!p) return null;
  const dir = Number.isFinite(p.dir) ? p.dir : null;
  return {
    sym: p.sym || null,
    dir,
    side: dir === 1 ? 'LONG' : dir === -1 ? 'SHORT' : null,
    strategy: p.strategy || null,
    ownerStrategy: p.ownerStrategy || p.strategy || null,
    topChoice: p.topChoice || null,
    fallbackUsed: p.fallbackUsed === true,
    entry: Number.isFinite(p.entryFill) ? p.entryFill : (Number.isFinite(p.entry) ? p.entry : null),
    stop: Number.isFinite(p.stop) ? p.stop : null,
    mark: Number.isFinite(p.mark) ? p.mark : null,
    openedAt: p.openedAt || iso(p.entryT),
    unrealR: Number.isFinite(p.unrealR) ? p.unrealR : null,
    unrealPnl: Number.isFinite(p.unrealPnl) ? p.unrealPnl : null,
  };
}

function trimPending(p) {
  if (!p) return null;
  const dir = Number.isFinite(p.dir) ? p.dir : null;
  return {
    sym: p.sym || null,
    side: dir === 1 ? 'LONG' : dir === -1 ? 'SHORT' : null,
    strategy: p.strategy || null,
    signalAt: p.signalAt || p.signalAtDecision || null,
    nextOpenAt: p.nextOpenAt || iso(p.nextOpenT),
  };
}

function pickLatestBySymbol(decisions) {
  const out = {};
  for (const sym of SYMS) {
    const list = decisions.filter((d) => d && d.sym === sym);
    if (!list.length) {
      out[sym] = null;
      continue;
    }
    const latest = list.slice().sort((a, b) => (atMs(a.at) - atMs(b.at)) || String(a.key).localeCompare(String(b.key))).at(-1);
    out[sym] = trimDecision(latest);
  }
  return out;
}

function trimDayMetrics(day = {}) {
  const per = day.perSymbol && typeof day.perSymbol === 'object' ? day.perSymbol : {};
  return {
    fullUtcDays: Number.isFinite(day.fullUtcDays) ? day.fullUtcDays : 0,
    daysWithAnySignal: Number.isFinite(day.daysWithAnySignal) ? day.daysWithAnySignal : 0,
    daySignalRatePct: Number.isFinite(day.daySignalRatePct) ? day.daySignalRatePct : null,
    longestDryDays: Number.isFinite(day.longestDryDays) ? day.longestDryDays : 0,
    perSymbol: {
      BTC: {
        signalDays: per.BTC && Number.isFinite(per.BTC.signalDays) ? per.BTC.signalDays : 0,
        signalDayRatePct: per.BTC && Number.isFinite(per.BTC.signalDayRatePct) ? per.BTC.signalDayRatePct : null,
      },
      ETH: {
        signalDays: per.ETH && Number.isFinite(per.ETH.signalDays) ? per.ETH.signalDays : 0,
        signalDayRatePct: per.ETH && Number.isFinite(per.ETH.signalDayRatePct) ? per.ETH.signalDayRatePct : null,
      },
    },
  };
}

function buildV4WidgetPayload({ state, comparison, exportedAt = new Date().toISOString() }) {
  if (!state || state.accountId !== 'v4') throw new Error('refusing to export: state is not the isolated v4 account');
  if (state.paperOnly !== true || state.experimental !== true) {
    throw new Error('refusing to export: v4 state is not marked paper-only experimental');
  }
  if (!state.start || !state.start.registeredAt || !state.start.firstEligibleDecisionClose) {
    throw new Error('refusing to export: v4 state is missing the registered start');
  }
  if (comparison) {
    if (comparison.paperOnly !== true || comparison.notLiveTrading !== true) {
      throw new Error('refusing to export: comparison is not paper-only / not-live-trading');
    }
    if (comparison.start && comparison.start.registeredAt !== state.start.registeredAt) {
      throw new Error('refusing to export: comparison start does not match the v4 account start');
    }
  }

  const decisions = arr(state.decisions);
  const signals = decisions.filter(isSignal);
  const closedTrades = arr(state.closedTrades);
  const openPositions = arr(state.openPositions);
  const pending = arr(state.pending);
  const latestBySym = pickLatestBySymbol(decisions);
  const compV4 = comparison && comparison.accounts && comparison.accounts.v4 ? comparison.accounts.v4 : {};
  const compV3 = comparison && comparison.accounts && comparison.accounts.v3 ? comparison.accounts.v3 : {};
  const exec = state.execution || compV4.execution || {};
  const paired = comparison && comparison.comparison && comparison.comparison.pairedDays
    ? comparison.comparison.pairedDays
    : {};
  const dq = comparison && comparison.dataQuality ? comparison.dataQuality : {};

  const recentSignals = signals
    .slice()
    .sort((a, b) => (atMs(b.at) - atMs(a.at)) || String(a.key).localeCompare(String(b.key)))
    .slice(0, RECENT_SIGNALS)
    .map((d) => ({ ...trimDecision(d), isRunnerUp: d.fallbackUsed === true }));

  const recentDecisions = decisions
    .slice()
    .sort((a, b) => (atMs(b.at) - atMs(a.at)) || String(a.key).localeCompare(String(b.key)))
    .slice(0, RECENT_DECISIONS)
    .map(trimDecision);

  const openBySym = {};
  for (const sym of SYMS) openBySym[sym] = trimPosition(openPositions.find((p) => p && p.sym === sym));
  const pendingBySym = {};
  for (const sym of SYMS) pendingBySym[sym] = trimPending(pending.find((p) => p && p.sym === sym));

  const stateSignalsTotal = signals.length;
  const summary = {
    signalsTotal: Number.isFinite(compV4.signalsTotal) ? compV4.signalsTotal : stateSignalsTotal,
    firstChoiceSignals: Number.isFinite(compV4.firstChoiceSignals)
      ? compV4.firstChoiceSignals
      : signals.filter((d) => d.fallbackUsed !== true).length,
    runnerUpSignals: Number.isFinite(compV4.runnerUpSignals)
      ? compV4.runnerUpSignals
      : signals.filter((d) => d.fallbackUsed === true).length,
    fillsTotal: Number.isFinite(compV4.fillsTotal) ? compV4.fillsTotal : closedTrades.length + openPositions.length,
    closedTrades: closedTrades.length,
    openPositions: openPositions.length,
    pendingEntries: pending.length,
    execution: {
      closedTrades: Number.isFinite(exec.closedTrades) ? exec.closedTrades : closedTrades.length,
      openPositions: Number.isFinite(exec.openPositions) ? exec.openPositions : openPositions.length,
      pendingEntries: Number.isFinite(exec.pendingEntries) ? exec.pendingEntries : pending.length,
      wins: Number.isFinite(exec.wins) ? exec.wins : null,
      losses: Number.isFinite(exec.losses) ? exec.losses : null,
      winRatePct: Number.isFinite(exec.winRatePct) ? exec.winRatePct : null,
      totalClosedR: Number.isFinite(exec.totalClosedR) ? round2(exec.totalClosedR) : 0,
      netRealizedPnlUsd: Number.isFinite(exec.netRealizedPnlUsd) ? round2(exec.netRealizedPnlUsd) : 0,
      netRealizedPct: Number.isFinite(exec.netRealizedPct) ? round2(exec.netRealizedPct) : 0,
      openUnrealizedPnlUsd: Number.isFinite(exec.openUnrealizedPnlUsd) ? round2(exec.openUnrealizedPnlUsd) : 0,
      netMtmPnlUsd: Number.isFinite(exec.netMtmPnlUsd) ? round2(exec.netMtmPnlUsd) : 0,
      netMtmPct: Number.isFinite(exec.netMtmPct) ? round2(exec.netMtmPct) : 0,
      finalRealizedEquity: Number.isFinite(exec.finalRealizedEquity) ? round2(exec.finalRealizedEquity) : null,
      mtmEquity: Number.isFinite(exec.mtmEquity) ? round2(exec.mtmEquity) : null,
      maxDrawdownPct: Number.isFinite(exec.maxDrawdownPct) ? round2(exec.maxDrawdownPct) : 0,
    },
    dayMetrics: trimDayMetrics(compV4.dayMetrics || {}),
    v3Shadow: {
      signalsTotal: Number.isFinite(compV3.signalsTotal) ? compV3.signalsTotal : null,
      fillsTotal: Number.isFinite(compV3.fillsTotal) ? compV3.fillsTotal : null,
      dayMetrics: trimDayMetrics(compV3.dayMetrics || {}),
    },
    pairedDays: {
      commonFullDays: Number.isFinite(paired.commonFullDays) ? paired.commonFullDays : 0,
      signalInBoth: Number.isFinite(paired.signalInBoth) ? paired.signalInBoth : 0,
      v3Only: Number.isFinite(paired.v3Only) ? paired.v3Only : 0,
      v4Only: Number.isFinite(paired.v4Only) ? paired.v4Only : 0,
      neither: Number.isFinite(paired.neither) ? paired.neither : 0,
      v4MinusV3SignalDays: Number.isFinite(paired.v4MinusV3SignalDays) ? paired.v4MinusV3SignalDays : 0,
    },
    dataFailureRuns: Number.isFinite(dq.dataFailureRuns) ? dq.dataFailureRuns : 0,
    failedRuns: Number.isFinite(dq.failedRuns) ? dq.failedRuns : 0,
  };

  const symbols = {};
  for (const sym of SYMS) {
    symbols[sym] = {
      latest: latestBySym[sym],
      position: openBySym[sym],
      pending: pendingBySym[sym],
    };
  }

  return {
    schema: 1,
    label: 'V4-RUNNER-UP PAPER TEST - NOT LIVE TRADING',
    paperOnly: true,
    notLiveTrading: true,
    experimental: true,
    generatedAt: exportedAt,
    status: state.lastStatus || (comparison && comparison.status) || 'WAITING_FOR_START',
    stateUpdatedAt: state.updatedAt || null,
    lastAttemptAt: state.lastAttemptAt || null,
    lastGoodAt: state.lastGoodAt || null,
    currentRun: comparison && comparison.currentRun ? comparison.currentRun : null,
    start: {
      registeredAt: state.start.registeredAt,
      firstEligibleDecisionClose: state.start.firstEligibleDecisionClose,
      firstEligibleBarOpen: state.start.firstEligibleBarOpen || null,
      startEquity: state.start.startEquity != null ? state.start.startEquity : null,
      reviewCheckpoint: state.start.reviewCheckpoint || null,
    },
    version: state.version || null,
    processedCloses: state.processedCloses || {},
    lastFailure: state.lastFailure || dq.lastDataFailure || dq.lastFailedRun || null,
    note: comparison && comparison.note ? comparison.note : null,
    summary,
    symbols,
    recentSignals,
    recentDecisions,
  };
}

function exportWidget({
  stateFile = DEFAULT_STATE,
  comparisonFile = DEFAULT_COMPARISON,
  outFile = DEFAULT_OUT,
  exportedAt = new Date().toISOString(),
} = {}) {
  const state = readJson(stateFile, 'v4 account state');
  const comparison = fs.existsSync(comparisonFile) ? readJson(comparisonFile, 'forward comparison') : null;
  const payload = buildV4WidgetPayload({ state, comparison, exportedAt });
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = `${outFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, outFile);
  return payload;
}

if (require.main === module) {
  try {
    const payload = exportWidget();
    console.log(`V4 widget exported: ${path.relative(ROOT, DEFAULT_OUT)} (status ${payload.status})`);
  } catch (e) {
    console.error(`V4 widget export failed: ${e.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  DEFAULT_OUT,
  DEFAULT_STATE,
  DEFAULT_COMPARISON,
  buildV4WidgetPayload,
  exportWidget,
  trimDecision,
};

// Exploratory historical side-by-side replay: frozen v3 vs v4-runner-up.
//
// PAPER ONLY / IN-SAMPLE EXPLORATORY. Replays the same closed BTC/ETH 4H and
// daily history CSVs, same costs (FUT), starting equity, sizing and portfolio
// engine. Each version runs its own portfolio state independently; no v3
// position or trade is injected into v4 and vice versa.
//
// Writes only data/v4/replay_v3_vs_v4.json. Never touches data/v2 or web/data.
//
// Usage:
//   node scripts/v4_runner_up_replay.js
//   node scripts/v4_runner_up_replay.js --json
//   node scripts/v4_runner_up_replay.js --no-off-check

const fs = require('fs');
const path = require('path');

const { loadBars } = require('./v2_backtest');
const { runPortfolio, START_EQUITY } = require('./v2_portfolio');
const { makeChooserStrat } = require('./v2_chooser_strat');
const { makeRunnerUpStrat, RUNNER_UP_VERSION, V4_CHOOSER_VERSION } = require('./v4_runner_up_strat');
const { FUT } = require('./v2_timeframes');
const { drawdown } = require('./v2_paperlib');
const { STRATEGIES, MIN_SCORE, TIE_BAND, SCORING_VERSION, DEFAULT_ENABLED } = require('./v2_scores');

const DAY = 864e5;
const H4 = 144e5;
const START_MS = Date.parse('2018-03-05T00:00:00Z');
const MAX_HOLD_BARS = 360;
const OUT_PATH = path.join(__dirname, '..', 'data', 'v4', 'replay_v3_vs_v4.json');
const FULL_HOURS = [0, 4, 8, 12, 16, 20];

const r2 = (v) => (Number.isFinite(v) ? +v.toFixed(2) : null);
const r4 = (v) => (Number.isFinite(v) ? +v.toFixed(4) : null);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

function loadHistoryData() {
  const barsBySym = {};
  const dailyBySym = {};
  for (const sym of ['BTC', 'ETH']) {
    barsBySym[sym] = loadBars(sym, '4h');
    dailyBySym[sym] = loadBars(sym, '1d');
  }
  return { barsBySym, dailyBySym };
}

function runChooser({ version, barsBySym, dailyBySym, startMs = START_MS, fallback = true }) {
  const strategies = {};
  const res = runPortfolio(barsBySym, {
    allowShort: true,
    startMs,
    maxHoldBars: MAX_HOLD_BARS,
    ...FUT,
    makeStrat: (sym, bars, ind) => {
      const s = version === 'v3'
        ? makeChooserStrat(sym, bars, ind, { dailyBars: dailyBySym[sym], scoring: true })
        : makeRunnerUpStrat(sym, bars, ind, { dailyBars: dailyBySym[sym], fallback });
      strategies[sym] = s;
      return s;
    },
  });
  const observations = [];
  for (const sym of ['BTC', 'ETH']) {
    for (const d of strategies[sym].observations || strategies[sym].decisions || []) {
      observations.push({ ...d, sym: d.sym || sym });
    }
  }
  observations.sort((a, b) => (Date.parse(a.at) - Date.parse(b.at)) || String(a.sym).localeCompare(String(b.sym)));
  return { res, strategies, observations };
}

const isSignal = (d) => d.entryResult === 'LONG' || d.entryResult === 'SHORT';
const ownerOf = (d) => (d.ownerStrategy || d.strategy || null);

function wilson(k, n, z = 1.96) {
  if (!n) return null;
  const p = k / n;
  const den = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / den;
  return { lo: r4(Math.max(0, centre - half)), hi: r4(Math.min(1, centre + half)) };
}

function fullUtcDaysFromObservations(observations) {
  const bySymDay = { BTC: new Map(), ETH: new Map() };
  for (const d of observations) {
    if (!bySymDay[d.sym] || !d.utcDay) continue;
    if (!bySymDay[d.sym].has(d.utcDay)) bySymDay[d.sym].set(d.utcDay, new Set());
    bySymDay[d.sym].get(d.utcDay).add(d.utcHour);
  }
  const days = [];
  const allDays = new Set([...bySymDay.BTC.keys(), ...bySymDay.ETH.keys()]);
  for (const day of [...allDays].sort()) {
    const b = bySymDay.BTC.get(day) || new Set();
    const e = bySymDay.ETH.get(day) || new Set();
    if (FULL_HOURS.every((h) => b.has(h) && e.has(h))) days.push(day);
  }
  return days;
}

function dayMetrics(observations, fullDays) {
  const signals = observations.filter(isSignal);
  const countBySymDay = new Map();
  const eventsBySym = { BTC: 0, ETH: 0 };
  const eventsByOwner = {};
  for (const d of signals) {
    const k = `${d.sym}|${d.utcDay}`;
    countBySymDay.set(k, (countBySymDay.get(k) || 0) + 1);
    const owner = ownerOf(d) || 'UNKNOWN';
    eventsByOwner[owner] = (eventsByOwner[owner] || 0) + 1;
  }
  const fullSet = new Set(fullDays);
  const flags = [];
  let unionDays = 0, btcDays = 0, ethDays = 0, bothDays = 0;
  let btcEvents = 0, ethEvents = 0, fullDaySignalEvents = 0;
  for (const day of fullDays) {
    const b = countBySymDay.get(`BTC|${day}`) || 0;
    const e = countBySymDay.get(`ETH|${day}`) || 0;
    const hasB = b > 0, hasE = e > 0;
    if (hasB) btcDays++;
    if (hasE) ethDays++;
    if (hasB || hasE) { unionDays++; flags.push(true); } else flags.push(false);
    if (hasB && hasE) bothDays++;
    btcEvents += b; ethEvents += e; fullDaySignalEvents += b + e;
  }
  const nDays = fullDays.length;
  const unionRate = nDays ? unionDays / nDays : null;
  const ci = wilson(unionDays, nDays);

  // Longest consecutive full UTC days with no signal across BTC/ETH.
  let longestDry = 0, cur = 0;
  for (const f of flags) {
    if (!f) { cur++; if (cur > longestDry) longestDry = cur; } else cur = 0;
  }
  const mid = Math.floor(flags.length / 2);
  let left = 0; for (let i = mid - 1; i >= 0; i--) { if (!flags[i]) left++; else break; }
  let right = 0; for (let i = mid; i < flags.length; i++) { if (!flags[i]) right++; else break; }
  let longestDryMid = 0, run = 0;
  for (const f of flags) { if (!f) { run++; if (run > longestDryMid) longestDryMid = run; } else run = 0; }
  const dryWindows = {};
  for (const w of [5, 10]) {
    let dry = 0;
    const total = Math.max(0, flags.length - w + 1);
    for (let i = 0; i + w <= flags.length; i++) {
      let any = false;
      for (let k = i; k < i + w; k++) if (flags[k]) { any = true; break; }
      if (!any) dry++;
    }
    dryWindows[w] = {
      dryWindows: dry,
      totalWindows: total,
      ratePct: total ? r2((dry / total) * 100) : null,
    };
  }

  const perSym = (sym) => {
    const dayCount = fullDays.filter((d) => (countBySymDay.get(`${sym}|${d}`) || 0) > 0).length;
    return {
      signalDays: dayCount,
      signalDayRatePct: nDays ? r2((dayCount / nDays) * 100) : null,
      signalEventsAllBars: signals.filter((x) => x.sym === sym).length,
      signalEventsOnFullDays: sym === 'BTC' ? btcEvents : ethEvents,
    };
  };

  return {
    fullUtcDays: nDays,
    firstFullDay: fullDays[0] || null,
    lastFullDay: fullDays[nDays - 1] || null,
    daysWithAnySignal: unionDays,
    daySignalRatePct: nDays ? r2(unionRate * 100) : null,
    daySignalRateWilson95: ci ? { loPct: r2(ci.lo * 100), hiPct: r2(ci.hi * 100) } : null,
    perSymbol: { BTC: perSym('BTC'), ETH: perSym('ETH') },
    bothSymbolsSameDay: bothDays,
    bothSymbolsSameDayRatePct: nDays ? r2((bothDays / nDays) * 100) : null,
    fullDaySignalEvents,
    totalSignalEvents: signals.length,
    fallbackSignalEvents: signals.filter((d) => d.fallbackUsed === true).length,
    eventsByOwnerStrategyAllBars: eventsByOwner,
    longestDryDays: longestDry,
    dryWindow: dryWindows,
    _flagsForDebug: { longestDryMid, left, right },
  };
}

function tradeStats(trades) {
  const n = trades.length;
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const rs = trades.map((t) => (Number.isFinite(t.rMultipleActual) ? t.rMultipleActual : t.rMultiple));
  const grossWin = wins.reduce((a, t) => a + t.pnl, 0);
  const grossLoss = -losses.reduce((a, t) => a + t.pnl, 0);
  return {
    trades: n,
    wins: wins.length,
    losses: losses.length,
    winRatePct: n ? r2((wins.length / n) * 100) : null,
    totalR: n ? r2(rs.reduce((a, b) => a + b, 0)) : 0,
    expectancyR: n ? r2(mean(rs)) : null,
    totalPnlUsd: n ? r2(trades.reduce((a, t) => a + t.pnl, 0)) : 0,
    profitFactor: grossLoss > 0 ? r2(grossWin / grossLoss) : null,
  };
}

function summarizeRun(label, run, fullDays) {
  const { res, observations } = run;
  const trades = res.trades;
  const open = res.openPositions;
  const allTrades = [...trades, ...open.map((p) => ({
    strategy: p.strategy || null,
    pnl: p.unrealPnl,
    rMultiple: p.unrealR,
    rMultipleActual: p.unrealR,
    entryT: p.entryT,
    exitT: NaN,
    reason: 'OPEN',
    sym: p.sym,
  }))];
  const fills = trades.length + open.length;
  const signals = observations.filter(isSignal);
  const fillsByStrategy = {};
  const tradesByStrategy = {};
  const signalsByOwner = {};
  const fallbackSignalsByOwner = {};
  for (const s of STRATEGIES) {
    tradesByStrategy[s] = tradeStats(trades.filter((t) => t.strategy === s));
    fillsByStrategy[s] = allTrades.filter((t) => t.strategy === s).length;
    signalsByOwner[s] = signals.filter((d) => ownerOf(d) === s).length;
    fallbackSignalsByOwner[s] = signals.filter((d) => d.fallbackUsed === true && ownerOf(d) === s).length;
  }
  const unmatchedSignals = signals.filter((d) => {
    const at = Date.parse(d.at);
    return !allTrades.some((t) => t.sym === d.sym && t.entryT === at);
  }).length;

  const maxDD = drawdown(res.curve.map((p) => ({ equity: p.eq }))) * 100;
  const realizedNet = res.finalEquity - START_EQUITY;
  const openUnreal = open.reduce((a, p) => a + p.unrealPnl, 0);
  const netEquity = res.finalEquity + openUnreal;
  const reasonsByStrategy = {};
  for (const s of STRATEGIES) {
    const counts = {};
    for (const t of trades.filter((x) => x.strategy === s)) counts[t.reason] = (counts[t.reason] || 0) + 1;
    reasonsByStrategy[s] = counts;
  }

  return {
    label,
    startMs: iso(START_MS),
    startEquity: START_EQUITY,
    costs: { ...FUT },
    maxHoldBars: MAX_HOLD_BARS,
    observations: observations.length,
    observationsBySym: Object.fromEntries(['BTC', 'ETH'].map((s) => [s, observations.filter((d) => d.sym === s).length])),
    signalsTotal: signals.length,
    signalsEvaluated: observations.filter((d) => d.entryEvaluated === true && isSignal(d)).length,
    fillsTotal: fills,
    closedTrades: trades.length,
    openPositions: open.length,
    pendingEntries: res.pending.length,
    signalsWithoutFill: unmatchedSignals,
    fillsByStrategy,
    fallbackSignalEvents: signals.filter((d) => d.fallbackUsed === true).length,
    fallbackFills: allTrades.filter((t) => {
      const at = iso(t.entryT);
      const rec = observations.find((d) => d.sym === t.sym && d.at === at);
      return rec && rec.fallbackUsed === true;
    }).length,
    signalsByOwnerStrategy: signalsByOwner,
    fallbackSignalsByOwnerStrategy: fallbackSignalsByOwner,
    tradesByStrategy,
    exitReasonsByStrategy: reasonsByStrategy,
    finalRealizedEquity: r2(res.finalEquity),
    mtmEquity: r2(res.mtmEquity),
    netRealizedPnlUsd: r2(realizedNet),
    netRealizedPct: r2((realizedNet / START_EQUITY) * 100),
    netMtmPnlUsd: r2(netEquity - START_EQUITY),
    netMtmPct: r2(((netEquity - START_EQUITY) / START_EQUITY) * 100),
    totalClosedR: trades.length ? r2(trades.reduce((a, t) => a + (Number.isFinite(t.rMultipleActual) ? t.rMultipleActual : t.rMultiple), 0)) : 0,
    expectancyR: trades.length ? r2(mean(trades.map((t) => (Number.isFinite(t.rMultipleActual) ? t.rMultipleActual : t.rMultiple)))) : null,
    maxDrawdownPct: r2(maxDD),
    openUnrealizedPnlUsd: r2(openUnreal),
    dayMetrics: dayMetrics(observations, fullDays),
  };
}

function fallbackAndDisplacement({ v3, v4 }) {
  const v4Obs = v4.observations;
  const v3Obs = v3.observations;
  const fallbackSignals = v4Obs.filter((d) => d.fallbackUsed === true && isSignal(d));
  const v4TradesByKey = new Map();
  for (const t of v4.res.trades) v4TradesByKey.set(`${t.sym}@${iso(t.entryT)}`, t);
  for (const p of v4.res.openPositions) v4TradesByKey.set(`${p.sym}@${iso(p.entryT)}`, { ...p, open: true });
  const v3Signals = v3Obs.filter(isSignal);
  const v3TradesByKey = new Map();
  for (const t of v3.res.trades) v3TradesByKey.set(`${t.sym}@${iso(t.entryT)}`, t);
  for (const p of v3.res.openPositions) v3TradesByKey.set(`${p.sym}@${iso(p.entryT)}`, { ...p, open: true });
  const v4SignalsByKey = new Map(v4Obs.filter(isSignal).map((d) => [`${d.sym}@${d.at}`, d]));
  const v3SignalsByKey = new Map(v3Signals.map((d) => [`${d.sym}@${d.at}`, d]));

  // v4 held-observation timestamps per symbol so displacement uses the exact
  // bars where v4 skipped entry evaluation.
  const heldAtsBySym = { BTC: new Set(), ETH: new Set() };
  for (const d of v4Obs) {
    if (d.entryCheckStatus === 'HELD_POSITION') heldAtsBySym[d.sym].add(d.at);
  }

  const pairs = {};
  const byOwner = {};
  const byTop = {};
  const details = [];
  for (const sig of fallbackSignals) {
    const key = `${sig.sym}@${sig.at}`;
    const trade = v4TradesByKey.get(key) || null;
    const pair = `${sig.strategy} -> ${sig.ownerStrategy}`;
    pairs[pair] = (pairs[pair] || 0) + 1;
    byOwner[sig.ownerStrategy] = (byOwner[sig.ownerStrategy] || 0) + 1;
    byTop[sig.strategy] = (byTop[sig.strategy] || 0) + 1;

    const entryT = Date.parse(sig.at); // next-bar open fill time, same instant as decision
    const exitT = trade && Number.isFinite(trade.exitT) ? trade.exitT : Infinity;
    const displacedSignals = [];
    for (const s3 of v3Signals) {
      if (s3.sym !== sig.sym) continue;
      const t = Date.parse(s3.at);
      if (t < entryT || t > exitT) continue;
      if (s3.at === sig.at) continue; // same bar; v3 top was NO_SIGNAL
      if (!heldAtsBySym[sig.sym].has(s3.at)) continue;
      const tr3 = v3TradesByKey.get(`${s3.sym}@${s3.at}`) || null;
      displacedSignals.push({
        signalAt: s3.at,
        topChoiceAtV3: s3.strategy,
        ownerAtV3: ownerOf(s3),
        direction: s3.entryResult,
        v3Trade: tr3 ? {
          strategy: tr3.strategy,
          entryT: iso(tr3.entryT),
          exitT: iso(tr3.exitT),
          r: Number.isFinite(tr3.rMultipleActual) ? r2(tr3.rMultipleActual) : null,
          pnlUsd: r2(tr3.pnl),
          reason: tr3.reason,
        } : null,
      });
    }
    details.push({
      sym: sig.sym,
      signalAt: sig.at,
      fillAt: iso(entryT),
      topChoice: sig.strategy,
      topScore: sig.chosenScore,
      ownerStrategy: sig.ownerStrategy,
      ownerScore: (sig.eligibleCandidates || []).find((c) => c.strategy === sig.ownerStrategy)?.score ?? null,
      direction: sig.entryResult,
      checked: (sig.candidateChecks || []).map((c) => `${c.strategy}:${c.result}`),
      v4Trade: trade ? {
        entryT: iso(trade.entryT),
        exitT: iso(trade.exitT),
        r: Number.isFinite(trade.rMultipleActual) ? r2(trade.rMultipleActual) : null,
        pnlUsd: r2(trade.pnl),
        reason: trade.reason || 'OPEN',
      } : null,
      displacedV3Signals: displacedSignals,
    });
  }

  const fallbackKeys = new Set(fallbackSignals.map((d) => `${d.sym}@${d.at}`));
  const v3TradeKeys = new Set([...v3TradesByKey.keys()]);
  const v4TradeKeys = new Set([...v4TradesByKey.keys()]);
  const missingFromV4 = [...v3TradeKeys].filter((k) => !v4TradeKeys.has(k));
  const newInV4 = [...v4TradeKeys].filter((k) => !v3TradeKeys.has(k));
  const missingFromV4Signals = v3Signals.filter((d) => !v4SignalsByKey.has(`${d.sym}@${d.at}`));
  const newV4Signals = v4Obs.filter((d) => isSignal(d) && !v3SignalsByKey.has(`${d.sym}@${d.at}`));

  // Count displaced v3 trades matched to fallback holding windows and their
  // results; also note displaced trades that are themselves one of the
  // fallback-new signals? (not possible, v3 top didn't fire there).
  const displacedEntries = details.flatMap((d) => d.displacedV3Signals.map((s) => ({
    fallback: `${d.sym}@${d.signalAt}`,
    ...s,
  })));
  const fallbackTradesWithDisplacement = details.filter((d) => d.displacedV3Signals.length > 0).length;
  const displacedV3TradesWithResult = displacedEntries.filter((x) => x.v3Trade);

  // v4 trades that fall inside any v3 holding window? not needed.
  const pnlOf = (arr) => arr.reduce((a, x) => a + (x.v3Trade ? (x.v3Trade.pnlUsd || 0) : 0), 0);
  const rOf = (arr) => arr.reduce((a, x) => a + (x.v3Trade ? (x.v3Trade.r || 0) : 0), 0);

  return {
    fallbackSignals: fallbackSignals.length,
    fallbackFills: details.filter((d) => d.v4Trade).length,
    fallbackByOwner: byOwner,
    fallbackByTopChoice: byTop,
    fallbackPairs: pairs,
    fallbackSignalDetails: details,
    displacementSummary: {
      fallbackTradesWithDisplacedV3Entries: fallbackTradesWithDisplacement,
      displacedV3Entries: displacedEntries.length,
      displacedV3ClosedTrades: displacedV3TradesWithResult.length,
      displacedV3TotalR: r2(rOf(displacedEntries)),
      displacedV3TotalPnlUsd: r2(pnlOf(displacedEntries)),
      v3TradesNotInV4: missingFromV4.length,
      v3TradesNotInV4ByStrategy: missingFromV4.reduce((m, k) => {
        const t = v3TradesByKey.get(k);
        const s = t.strategy || 'UNKNOWN';
        m[s] = (m[s] || 0) + 1;
        return m;
      }, {}),
      newV4TradesNotInV3: newInV4.length,
      newV4TradesNotInV3ByStrategy: newInV4.reduce((m, k) => {
        const t = v4TradesByKey.get(k);
        const s = t.strategy || 'UNKNOWN';
        m[s] = (m[s] || 0) + 1;
        return m;
      }, {}),
      v4SignalKeysThatAreFallback: fallbackKeys.size,
      v3SignalEventsMissingFromV4: missingFromV4Signals.length,
      newV4SignalEvents: newV4Signals.length,
    },
  };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const withOffCheck = !args.has('--no-off-check');
  const printJson = args.has('--json');
  const { barsBySym, dailyBySym } = loadHistoryData();

  const v3 = runChooser({ version: 'v3', barsBySym, dailyBySym });
  const v4 = runChooser({ version: 'v4', barsBySym, dailyBySym, fallback: true });
  const v4off = withOffCheck
    ? runChooser({ version: 'v4', barsBySym, dailyBySym, fallback: false })
    : null;

  const fullDays = fullUtcDaysFromObservations(v3.observations);
  const v4FullDays = fullUtcDaysFromObservations(v4.observations);
  if (JSON.stringify(fullDays) !== JSON.stringify(v4FullDays)) {
    throw new Error('full UTC day universe differs between v3 and v4');
  }

  let offCheck = null;
  if (v4off) {
    const sameTrades = JSON.stringify(v4off.res.trades) === JSON.stringify(v3.res.trades);
    const sameEquity = v4off.res.finalEquity === v3.res.finalEquity && v4off.res.mtmEquity === v3.res.mtmEquity;
    const sameObsCount = v4off.observations.length === v3.observations.length;
    let decisionMismatches = 0;
    const fields = ['strategy', 'outcome', 'scores', 'scoreDetails', 'chosenScore', 'minScore', 'nearTie', 'runnerUp', 'reason_code', 'reason', 'entryEvaluated', 'entryResult', 'entryCheckStatus', 'blockedBy', 'entryDirection', 'fillsAt'];
    for (let i = 0; i < Math.min(v3.observations.length, v4off.observations.length); i++) {
      const a = v3.observations[i], b = v4off.observations[i];
      for (const f of fields) {
        if (JSON.stringify(a[f]) !== JSON.stringify(b[f])) { decisionMismatches++; break; }
      }
    }
    offCheck = {
      sameTrades,
      sameEquity,
      sameObservationsCount: sameObsCount,
      decisionFieldMismatches: decisionMismatches,
      identical: sameTrades && sameEquity && sameObsCount && decisionMismatches === 0,
    };
  }

  const v3Summary = summarizeRun('v3', v3, fullDays);
  const v4Summary = summarizeRun('v4-runner-up', v4, fullDays);
  const fallbackInfo = fallbackAndDisplacement({ v3, v4 });

  const report = {
    schema: 1,
    label: 'EXPLORATORY IN-SAMPLE HISTORICAL REPLAY - NOT INDEPENDENT VALIDATION - PAPER ONLY',
    generatedAt: new Date().toISOString(),
    registration: 'analysis/STRATEGY_CHOOSER_V4_RUNNER_UP.md',
    versions: {
      v3: { chooserVersion: 'chooser@2026-12-07-v3', scoringVersion: SCORING_VERSION },
      v4: {
        chooserVersion: V4_CHOOSER_VERSION,
        runnerUpVersion: RUNNER_UP_VERSION,
        baseChooserVersion: 'chooser@2026-12-07-v3',
        scoringVersion: SCORING_VERSION,
      },
    },
    parameters: {
      startMs: iso(START_MS),
      startEquity: START_EQUITY,
      costs: { ...FUT },
      maxHoldBars: MAX_HOLD_BARS,
      minScore: MIN_SCORE,
      tieBand: TIE_BAND,
      enabled: { ...DEFAULT_ENABLED },
      data: ['data/history/BTC_4h_binance.csv', 'data/history/ETH_4h_binance.csv', 'data/history/BTC_1d_binance.csv', 'data/history/ETH_1d_binance.csv'],
      noLookahead: 'closed 4H+daily bars at each decision close; fill at next bar open',
      positions: 'each version carries its own positions/trades forward; no hypothetical v3 or v4 entries injected',
    },
    fallbackDisabledCheck: offCheck,
    sideBySide: { v3: v3Summary, v4: v4Summary },
    fallbackAndDisplacement: fallbackInfo,
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), 'utf8');

  if (printJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const pick = (s) => ({
    'full UTC days': s.dayMetrics.fullUtcDays,
    'days with >=1 signal (BTC/ETH)': `${s.dayMetrics.daysWithAnySignal} (${s.dayMetrics.daySignalRatePct}%)`,
    'BTC signal days': `${s.dayMetrics.perSymbol.BTC.signalDays} (${s.dayMetrics.perSymbol.BTC.signalDayRatePct}%)`,
    'ETH signal days': `${s.dayMetrics.perSymbol.ETH.signalDays} (${s.dayMetrics.perSymbol.ETH.signalDayRatePct}%)`,
    'both same day': `${s.dayMetrics.bothSymbolsSameDay} (${s.dayMetrics.bothSymbolsSameDayRatePct}%)`,
    'signals total / full-day events': `${s.signalsTotal} / ${s.dayMetrics.fullDaySignalEvents}`,
    'fills (closed/open/pending)': `${s.fillsTotal} (${s.closedTrades}/${s.openPositions}/${s.pendingEntries})`,
    'longest dry spell (days)': s.dayMetrics.longestDryDays,
    '5-day dry windows': `${s.dayMetrics.dryWindow[5].dryWindows}/${s.dayMetrics.dryWindow[5].totalWindows} (${s.dayMetrics.dryWindow[5].ratePct}%)`,
    '10-day dry windows': `${s.dayMetrics.dryWindow[10].dryWindows}/${s.dayMetrics.dryWindow[10].totalWindows} (${s.dayMetrics.dryWindow[10].ratePct}%)`,
    'final mtm equity': `$${s.finalRealizedEquity}`,
    'net realized / mtm': `${s.netRealizedPnlUsd} (${s.netRealizedPct}%) / ${s.netMtmPnlUsd} (${s.netMtmPct}%)`,
    'total closed R': s.totalClosedR,
    'max drawdown %': s.maxDrawdownPct,
    'fallback signals/fills': `${s.fallbackSignalEvents} / ${s.fallbackFills}`,
  });
  console.log('EXPLORATORY IN-SAMPLE REPLAY (NOT INDEPENDENT VALIDATION)');
  console.log('fallback-disabled equals v3:', JSON.stringify(offCheck));
  console.log('--- v3 ---');
  console.log(pick(v3Summary));
  console.log('--- v4-runner-up ---');
  console.log(pick(v4Summary));
  console.log('--- fallback summary ---');
  console.log(JSON.stringify({
    fallbackSignals: fallbackInfo.fallbackSignals,
    fallbackFills: fallbackInfo.fallbackFills,
    fallbackByOwner: fallbackInfo.fallbackByOwner,
    fallbackByTopChoice: fallbackInfo.fallbackByTopChoice,
    fallbackPairs: fallbackInfo.fallbackPairs,
    displacement: fallbackInfo.displacementSummary,
  }, null, 2));
  console.log(`wrote ${OUT_PATH}`);
}

if (require.main === module) main();

module.exports = {
  START_MS,
  OUT_PATH,
  loadHistoryData,
  runChooser,
  fullUtcDaysFromObservations,
  dayMetrics,
  summarizeRun,
  fallbackAndDisplacement,
};

// Experimental Strategy Chooser — isolated paper runner + dashboard exporter.
//
// PAPER ONLY. EXPERIMENTAL. UNVALIDATED. This script never places an order,
// never calls a model/API, and never touches the existing daily/4H Donchian
// accounts or their state files.
//
// What it does on every run:
//   1. reads closed BTC/ETH 4H and daily candles from data/live/;
//   2. refuses to make a decision on stale/gapped candles and publishes
//      STALE_DATA (distinct from a market NO_TRADE);
//   3. replays the chooser from CHOOSER_START over closed bars only, so every
//      missed 4H close is processed in time order with only the data that was
//      available at that close;
//   4. scores every selectable strategy 0-100 from the same context, records
//      the choice (scores, reason, chooser version) BEFORE the chosen
//      strategy's entry check, then only that strategy runs;
//   5. keys decisions by symbol + close timestamp, so reruns cannot duplicate
//      a decision;
//   6. persists decisions + paper state to data/v2/chooser_state.json and
//      publishes web/data/chooser.json for the dashboard;
//   7. marks fills reconstructed after their close as catch-up simulations.
//
// Pre-registration: analysis/STRATEGY_CHOOSER_V2.md (v2 scoring + pullback);
// analysis/STRATEGY_CHOOSER.md (v1 binary rules, archived).
//
// Usage:
//   node scripts/v2_chooser_paper.js            # run scored, persist, publish
//   node scripts/v2_chooser_paper.js --binary   # run the v1 binary chooser
//   node scripts/v2_chooser_paper.js --check    # freshness check only
//   node scripts/v2_chooser_paper.js --no-write # run and print, no writes
//   node scripts/v2_chooser_paper.js --json     # print the published payload
//   node scripts/v2_chooser_paper.js --now 2026-11-29T12:03:00Z
//   node scripts/v2_chooser_paper.js --verify   # verify web/data/chooser.json

const fs = require('fs');
const path = require('path');

const { runPortfolio } = require('./v2_portfolio');
const { buildPayload, START_EQUITY } = require('./v2_paperlib');
const { FUT } = require('./v2_timeframes');
const {
  loadLiveBars,
  liveFileMtime,
  closedBars,
  freshnessReport,
  H4,
  DAY,
} = require('./v2_paper_rev');
const {
  CHOOSER_VERSION,
  RULES,
  buildChooserContext,
  chooserContextSummary,
} = require('./v2_chooser');
const { MIN_SCORE, TIE_BAND, SCORING_VERSION, DEFAULT_ENABLED, STRATEGIES } = require('./v2_scores');
const { makeChooserStrat, CHOOSER_STRATEGIES, normalizeEnabled } = require('./v2_chooser_strat');

const LIVE_DIR = path.join(__dirname, '..', 'data', 'live');
const STATE_PATH = path.join(__dirname, '..', 'data', 'v2', 'chooser_state.json');
const RUN_LOG_PATH = path.join(__dirname, '..', 'data', 'v2', 'chooser_runs.jsonl');
const VIEW_PATH = path.join(__dirname, '..', 'web', 'data', 'chooser.json');

// Pre-registered 2026-11-29 in analysis/STRATEGY_CHOOSER.md before the first
// chooser forward decision. The first 4H bar evaluated opens at 00:00Z; its
// decision is made at the 04:00Z close.
const CHOOSER_START_MS = Date.parse('2026-11-29T00:00:00Z');
const CHOOSER_START_ISO = new Date(CHOOSER_START_MS).toISOString();

const MAX_HOLD_BARS = 360;
const RECENT_LIMIT = 40;
const PER_SYMBOL_LIMIT = 8;

const REFERENCE = {
  label: 'Rejected historical selector benchmark (analysis/MARKET_FIRST_SELECTOR.md); not a chooser result',
  note: 'The chooser is a new rule set. It has no forward record yet. Judge only on the pre-registered forward test, not on this reference.',
  marketFirst: { fullPeriodNetRetPct: 136.1, fullPeriodAvgR: 0.38, y2023NetRetPct: 15.0, y2023AvgR: 0.16 },
  donchianAlone: { fullPeriodNetRetPct: 511.5, fullPeriodAvgR: 0.44, y2023NetRetPct: 100.8, y2023AvgR: 0.39 },
};

const r2 = (v) => (Number.isFinite(v) ? +v.toFixed(2) : null);
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const decisionKey = (sym, at) => `${sym}@${at}`;

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function appendRunLog(entry, logPath = RUN_LOG_PATH) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\n', 'utf8');
}

// Merge by symbol + close timestamp. The first-seen choice is immutable; a
// later replay that disagrees is flagged as a conflict instead of silently
// rewriting history.
function mergeDecisions(prior = [], incoming = [], now = Date.now()) {
  const map = new Map();
  for (const d of prior) {
    const key = d.key || decisionKey(d.sym, d.at);
    map.set(key, { ...d, key });
  }
  let added = 0;
  for (const d of incoming) {
    const key = d.key || decisionKey(d.sym, d.at);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, { ...d, key, firstSeenAt: iso(now), processedInRun: true });
      added++;
    } else {
      const conflict = existing.entryResult !== d.entryResult
        || existing.strategy !== d.strategy
        || existing.reason_code !== d.reason_code;
      const merged = {
        ...existing,
        processedInRun: false,
        conflict: conflict || existing.conflict === true,
        lastSeenAt: iso(now),
      };
      // Add fields that older records did not carry (observation/entry-check
      // metadata). Never overwrite the first-seen choice.
      for (const k of ['dataStatus', 'entryEvaluated', 'entryCheckStatus', 'blockedBy', 'fillsAt', 'entryDirection', 'scoringVersion', 'scores', 'scoreDetails', 'chosenScore', 'minScore', 'nearTie', 'runnerUp']) {
        if (merged[k] === undefined && d[k] !== undefined) merged[k] = d[k];
      }
      map.set(key, merged);
    }
  }
  const decisions = [...map.values()].sort((a, b) => {
    const dt = Date.parse(a.at) - Date.parse(b.at);
    return dt !== 0 ? dt : String(a.sym).localeCompare(String(b.sym));
  });
  return { decisions, added };
}

function maxCloseBySym(decisions) {
  const out = {};
  for (const d of decisions) {
    if (!out[d.sym] || Date.parse(d.at) > Date.parse(out[d.sym])) out[d.sym] = d.at;
  }
  return out;
}

// HELD / PENDING / FILLED / BLOCKED / NO_SIGNAL / WAIT / NO_DATA for one
// observation. A market observation is not an entry signal. nextOpen ==
// decision.at: a decision at a bar's close fills at the next open, which is the
// same instant. The paper engine processes that open when the next bar is
// present in the closed-bar replay.
function inferSignalState(decision, { pending = [], open = [], closed = [], hasNextBar = false }) {
  // Data problem is surfaced separately; it is not a market NO_TRADE.
  if (decision.outcome === 'NO_DATA' || (decision.dataStatus && decision.dataStatus !== 'OK')) return 'NO_DATA';
  // A held observation records the market choice but no entry evaluation.
  if (decision.blockedBy === 'POSITION' || decision.entryCheckStatus === 'HELD_POSITION') return 'HELD';
  if (decision.blockedBy === 'PENDING_ENTRY' || decision.entryCheckStatus === 'HELD_PENDING') return 'PENDING';
  if (decision.strategy === 'NO_TRADE') return 'WAIT';
  if (decision.entryResult === 'NO_SIGNAL' || decision.entryResult === null) return 'NO_SIGNAL';
  const fillAt = decision.at;
  const filledOpen = open.some((p) => p.sym === decision.sym && p.openedAt === fillAt);
  const filledClosed = closed.some((t) => t.sym === decision.sym && t.openedAt === fillAt);
  if (filledOpen || filledClosed) return 'FILLED';
  const isPending = pending.some((p) => p.sym === decision.sym && p.signalAt === decision.barOpenT);
  if (isPending) return 'PENDING';
  if (hasNextBar) return 'BLOCKED';
  return 'PENDING';
}

function decorateDecisions(decisions, { payload, barsBySym, now }) {
  const pending = payload.pending || [];
  const open = payload.open || [];
  const closed = payload.closed || [];
  return decisions.map((d) => {
    const bars = barsBySym[d.sym] || [];
    const nextOpenMs = Date.parse(d.at);
    const hasNextBar = bars.some((b) => b.t === nextOpenMs);

    // Normalise legacy records written before the observation split. A record
    // with an entryResult was an entry check; a NO_TRADE had no detector.
    const dataStatus = d.dataStatus || (d.outcome === 'NO_DATA' ? 'INSUFFICIENT' : 'OK');
    const entryEvaluated = d.entryEvaluated !== undefined
      ? d.entryEvaluated
      : (d.strategy && d.strategy !== 'NO_TRADE' && d.entryResult !== null);
    const blockedBy = d.blockedBy || null;
    const entryCheckStatus = d.entryCheckStatus || (
      dataStatus !== 'OK' ? 'NO_DATA'
        : blockedBy === 'POSITION' ? 'HELD_POSITION'
          : blockedBy === 'PENDING_ENTRY' ? 'HELD_PENDING'
            : d.strategy === 'NO_TRADE' ? 'NO_TRADE'
              : entryEvaluated ? 'EVALUATED' : 'PENDING_EVALUATION'
    );
    const normalised = {
      ...d,
      dataStatus,
      entryEvaluated,
      entryCheckStatus,
      blockedBy,
    };
    const signalState = inferSignalState(normalised, { pending, open, closed, hasNextBar });
    return {
      ...normalised,
      chooserVersion: d.chooserVersion || CHOOSER_VERSION,
      signalState,
      catchUp: Date.parse(d.at) < now - H4,
      side: d.entryResult === 'LONG' ? 'LONG' : d.entryResult === 'SHORT' ? 'SHORT' : null,
      // The market choice is kept separate from the entry result in the view.
      marketChoice: d.strategy === null || d.strategy === undefined
        ? null
        : { strategy: d.strategy, outcome: d.outcome || null, reason_code: d.reason_code || null },
    };
  });
}

function symbolSummary(sym, { barsBySym, dailyBySym, now, decisions, payload }) {
  const bars = barsBySym[sym] || [];
  const daily = dailyBySym[sym] || [];
  const last = bars.length ? bars[bars.length - 1] : null;
  let context = null;
  if (last) {
    context = buildChooserContext({ sym, bars4h: bars, bars1d: daily, utcMs: last.t + H4 });
  }
  const symDecisions = decisions.filter((d) => d.sym === sym);
  const latest = symDecisions.length ? symDecisions[symDecisions.length - 1] : null;
  const position = (payload.open || []).find((p) => p.sym === sym) || null;
  const pending = (payload.pending || []).find((p) => p.sym === sym) || null;
  const status = !context || !context.sufficient
    ? 'NO_DATA'
    : latest
      ? latest.signalState
      : 'WAIT';
  const entryCheck = latest ? {
    status: latest.entryCheckStatus,
    evaluated: latest.entryEvaluated === true,
    result: latest.entryResult,
    blockedBy: latest.blockedBy || null,
    note: latest.blockedBy === 'POSITION'
      ? 'No new entry evaluated: a position is already open.'
      : latest.blockedBy === 'PENDING_ENTRY'
        ? 'No new entry evaluated: an entry is pending.'
        : latest.dataStatus !== 'OK'
          ? 'No entry evaluated: stale or insufficient closed-candle data.'
          : latest.strategy === 'NO_TRADE'
            ? 'Market choice is NO_TRADE; no entry detector ran.'
            : latest.entryEvaluated
              ? 'Chosen strategy was checked against its own entry rules.'
              : 'Entry check has not run yet.',
  } : null;
  const marketChoiceNow = latest ? {
    at: latest.at,
    strategy: latest.strategy,
    outcome: latest.outcome,
    reason_code: latest.reason_code,
    reason: latest.reason,
    dataStatus: latest.dataStatus,
    catchUp: latest.catchUp,
    scores: latest.scores || null,
    scoreDetails: latest.scoreDetails || null,
    chosenScore: Number.isFinite(latest.chosenScore) ? latest.chosenScore : null,
    minScore: Number.isFinite(latest.minScore) ? latest.minScore : null,
    nearTie: latest.nearTie === true,
    runnerUp: latest.runnerUp || null,
    selectionMode: latest.scoringVersion ? 'scored' : 'binary',
  } : null;
  return {
    sym,
    status,
    lastCandle: context ? {
      closeT: context.closeT,
      close: context.close,
      asOf: context.asOf,
      h4Bars: context.freshness.h4Bars,
      dailyBars: context.freshness.dailyBars,
      h4AsOf: context.freshness.h4AsOf,
      dailyAsOf: context.freshness.dailyAsOf,
      h4AgeHours: context.freshness.h4AgeHours,
      d1AgeHours: context.freshness.d1AgeHours,
      h4Stale: context.freshness.h4Stale,
      dailyStale: context.freshness.dailyStale,
    } : null,
    context: chooserContextSummary(context),
    // Latest market observation (kept under `decision` for older clients).
    decision: latest ? {
      key: latest.key,
      at: latest.at,
      strategy: latest.strategy,
      outcome: latest.outcome,
      reason_code: latest.reason_code,
      reason: latest.reason,
      entryResult: latest.entryResult,
      entryEvaluated: latest.entryEvaluated,
      entryCheckStatus: latest.entryCheckStatus,
      blockedBy: latest.blockedBy || null,
      dataStatus: latest.dataStatus,
      side: latest.side,
      signalState: latest.signalState,
      catchUp: latest.catchUp,
      chooserVersion: latest.chooserVersion,
      scoringVersion: latest.scoringVersion || null,
      scores: latest.scores || null,
      chosenScore: Number.isFinite(latest.chosenScore) ? latest.chosenScore : null,
      minScore: Number.isFinite(latest.minScore) ? latest.minScore : null,
      nearTie: latest.nearTie === true,
    } : null,
    latestObservation: marketChoiceNow,
    marketChoiceNow,
    entryCheck,
    position,
    openTradeManagedBy: position ? (position.strategy || null) : null,
    pending,
    recent: symDecisions.slice(-PER_SYMBOL_LIMIT).map((d) => ({
      key: d.key,
      at: d.at,
      strategy: d.strategy,
      outcome: d.outcome,
      reason_code: d.reason_code,
      entryResult: d.entryResult,
      entryEvaluated: d.entryEvaluated,
      entryCheckStatus: d.entryCheckStatus,
      blockedBy: d.blockedBy || null,
      dataStatus: d.dataStatus,
      side: d.side,
      signalState: d.signalState,
      catchUp: d.catchUp,
      scores: d.scores || null,
      chosenScore: Number.isFinite(d.chosenScore) ? d.chosenScore : null,
      minScore: Number.isFinite(d.minScore) ? d.minScore : null,
      nearTie: d.nearTie === true,
    })),
  };
}

function observationProgressBySym(decisions) {
  const out = {};
  for (const d of decisions) {
    const p = out[d.sym] || (out[d.sym] = {
      sym: d.sym,
      observations: 0,
      entryEvaluated: 0,
      held: 0,
      noData: 0,
      latestAt: null,
      latestStrategy: null,
      latestSignalState: null,
    });
    p.observations++;
    if (d.entryEvaluated) p.entryEvaluated++;
    if (d.blockedBy === 'POSITION' || d.entryCheckStatus === 'HELD_POSITION') p.held++;
    if (d.dataStatus && d.dataStatus !== 'OK') p.noData++;
    if (!p.latestAt || Date.parse(d.at) >= Date.parse(p.latestAt)) {
      p.latestAt = d.at;
      p.latestStrategy = d.strategy;
      p.latestSignalState = d.signalState;
    }
  }
  return out;
}

function buildChooserPayload({
  res,
  decisions,
  freshness,
  barsBySym,
  dailyBySym,
  now,
  startMs,
  processedCloses,
  added,
  runMeta = {},
  scoring = true,
  minScore = MIN_SCORE,
  enabled = DEFAULT_ENABLED,
  decisionLogReset = null,
}) {
  const payload = buildPayload(res, {
    strategy: 'Experimental Strategy Chooser — scored: DONCHIAN_4H vs PULLBACK_TREND vs FAILED_BREAKOUT_REVERSAL vs SQUEEZE_BREAKOUT vs RANGE_FADE vs NO_TRADE (paper only)',
    rules: 'Chooser v3: closed 4H + completed daily context only; score every selectable strategy 0-100 from the same context; pick the highest score at or above the minimum threshold (default 65, configurable); record the choice before any entry check; run only the chosen strategy; no fallback. A score does not create a trade - the chosen strategy\'s own entry rules must fire. DONCHIAN_4H = 4H Donchian 20/10 + dual daily gate + native 4H SMA200. PULLBACK_TREND = intact 4H/daily trend, pullback touch of 4H SMA20, reclaim close with a rejection wick, 2.5xATR stop, opposite 10-bar channel exit. FAILED_BREAKOUT_REVERSAL = close outside prior 20-bar range then back inside within 3 bars + dual daily gate. SQUEEZE_BREAKOUT = 6 closed bars of ATR%/bandwidth compression then close beyond the prior 10-bar range; exit on opposite 10-bar channel or 180 bars. RANGE_FADE = weak trend + close near a 40-60 bar range edge + rejection candle; exit at range midpoint or 120 bars. Otherwise NO_TRADE. 0.75% risk/trade; max 2 positions; max hold 360 4H bars; futures costs.',
    paperStart: new Date(startMs).toISOString(),
    startEquity: START_EQUITY,
    killRule: 'Experimental, unvalidated. Review at 30 closed trades; halt if drawdown > 25% or 15 consecutive losers. No retuning on forward results.',
    reference: REFERENCE,
    now,
    daysTotal: 90,
    extra: {
      status: 'OK',
      experimental: true,
      paperOnly: true,
      unvalidated: true,
      chooserVersion: CHOOSER_VERSION,
      chooserRules: { ...RULES },
      scoring: {
        version: scoring ? SCORING_VERSION : null,
        mode: scoring ? 'scored' : 'binary',
        minScore: scoring ? minScore : null,
        tieBand: TIE_BAND,
        strategies: scoring ? STRATEGIES.filter((s) => enabled[s] !== false) : null,
        note: 'Every selectable strategy is scored 0-100 from the same closed-bar context. The highest score at or above minScore is selected; near-ties are published. A score only makes a strategy eligible - its own entry rules still have to fire.',
      },
      decisionLogReset,
      preRegistration: scoring ? 'analysis/STRATEGY_CHOOSER_V3.md' : 'analysis/STRATEGY_CHOOSER.md',
      universe: ['BTC', 'ETH'],
      timeframe: '4H',
      costs: { ...FUT },
      sizing: { riskFrac: 0.0075, maxPositions: 2, totalRiskCap: 0.015, notionalCap: 0.60, maxHoldBars: MAX_HOLD_BARS },
      freshness,
      processedCloses,
      decisionsAddedThisRun: added,
      observationsAddedThisRun: added,
      observationStart: new Date(startMs).toISOString(),
      executionStart: new Date(startMs).toISOString(),
      observationPolicy: {
        cadence: 'one observation per symbol per completed 4H bar',
        runsWhileOpen: true,
        entryDetectorWhileOpen: false,
        note: 'A market observation is not an entry signal. When a position is open or an entry is pending, the choice is recorded but the entry check is not evaluated and no fill is queued. Observation progress is derived from this log; execution still replays every closed bar in order.',
      },
      observationProgress: observationProgressBySym(decisions),
      execution: {
        openPositions: (res.openPositions || []).length,
        closedTrades: (res.trades || []).length,
        pendingEntries: (res.pending || []).length,
        finalEquity: r2(res.finalEquity),
        mtmEquity: r2(res.mtmEquity),
        note: 'Execution checkpoint is separate from observation progress.',
      },
      decisions,
      recentDecisions: decisions.slice(-RECENT_LIMIT),
      catchUp: {
        observations: (decisions || []).filter((d) => Date.parse(d.at) < now - H4).length,
        count: (res.trades || []).filter((t) => t.entryT < now - H4).length
          + (res.openPositions || []).filter((p) => p.entryT < now - H4).length,
        note: 'An observation or fill whose timestamp is older than the latest completed 4H close was reconstructed by the closed-bar replay after its close. Reconstructed fills are catch-up simulations, not live fills.',
      },
      runMeta,
    },
  });

  // Mark reconstructed fills on the published trade rows.
  payload.open = (payload.open || []).map((p) => ({
    ...p,
    catchUpSimulation: Date.parse(p.openedAt) < now - H4,
  }));
  payload.closed = (payload.closed || []).map((t) => ({
    ...t,
    catchUpSimulation: Date.parse(t.openedAt) < now - H4,
  }));

  payload.dataCurrent = true;
  payload.symbols = {};
  for (const sym of ['BTC', 'ETH']) {
    payload.symbols[sym] = symbolSummary(sym, { barsBySym, dailyBySym, now, decisions, payload });
  }
  payload.lastObservations = Object.fromEntries(
    Object.entries(payload.symbols).map(([sym, s]) => [sym, s.marketChoiceNow]),
  );
  return payload;
}

function buildStaleView({ freshness, now, previousState }) {
  const prev = previousState && previousState.payload ? previousState.payload : null;
  const symbols = {};
  for (const sym of ['BTC', 'ETH']) {
    const s = prev && prev.symbols ? prev.symbols[sym] : null;
    symbols[sym] = {
      ...(s || { sym, lastCandle: null, context: null, decision: null, position: null, pending: null, recent: [] }),
      stale: true,
      status: 'STALE',
      marketChoiceNow: s && s.marketChoiceNow ? { ...s.marketChoiceNow, current: false } : null,
      entryCheck: s && s.entryCheck ? { ...s.entryCheck, current: false } : null,
    };
  }
  return {
    schema: 1,
    status: 'STALE_DATA',
    dataCurrent: false,
    experimental: true,
    paperOnly: true,
    unvalidated: true,
    chooserVersion: CHOOSER_VERSION,
    updatedAt: iso(now),
    lastGoodAt: previousState ? previousState.lastGoodAt || null : null,
    freshness,
    reasons: freshness.reasons,
    note: 'STALE_DATA is not NO_TRADE. No chooser decision was made this run because the closed candle feed is stale, missing, or gapped. The last good snapshot is shown read-only and must not be read as current.',
    symbols,
    recentDecisions: prev ? prev.recentDecisions || [] : [],
    decisions: prev ? prev.decisions || [] : [],
    equity: prev ? prev.equity ?? null : null,
  };
}

// Full run over supplied bars. Used by the CLI, tests, and the demo harness.
function runChooser({
  now = Date.now(),
  barsBySym,
  dailyBySym,
  fileMtimes = null,
  startMs = CHOOSER_START_MS,
  previousState = null,
  strategyFactory = null,
  scoring = true,
  enabled = DEFAULT_ENABLED,
  minScore = MIN_SCORE,
  runMeta = {},
} = {}) {
  const freshness = freshnessReport({ barsBySym, dailyBySym, now, fileMtimes });
  if (freshness.status !== 'OK') return { status: 'STALE_DATA', freshness };

  // A caller-supplied factory owns its own selection logic, so do not claim the
  // built-in scoring mode in the published metadata unless we built the
  // strategies ourselves.
  const effectiveScoring = strategyFactory ? false : scoring;

  // A chooser version change is a rule change, not a silent rewrite. Start a
  // new decision log for this version and keep the previous log in the state
  // file under `supersededDecisionLog` for audit.
  const priorVersion = previousState ? previousState.chooserVersion || null : null;
  const versionChanged = !!(priorVersion && priorVersion !== CHOOSER_VERSION);
  const priorDecisions = versionChanged ? [] : ((previousState && previousState.decisions) || []);
  const supersededDecisionLog = versionChanged
    ? { from: priorVersion, to: CHOOSER_VERSION, at: iso(now), decisions: previousState.decisions || [] }
    : null;
  const decisionLogReset = versionChanged
    ? {
      from: priorVersion,
      to: CHOOSER_VERSION,
      at: iso(now),
      archivedDecisions: (previousState.decisions || []).length,
      reason: 'chooser rule set changed; the previous decision log is archived in state and not rewritten',
    }
    : null;

  const strategies = {};
  const makeStrat = strategyFactory
    ? (sym, bars, ind) => {
      const s = strategyFactory(sym, bars, ind, { dailyBars: dailyBySym[sym] });
      strategies[sym] = s;
      return s;
    }
    : (sym, bars, ind) => {
      const s = makeChooserStrat(sym, bars, ind, {
        dailyBars: dailyBySym[sym],
        scoring: effectiveScoring,
        enabled,
        minScore,
      });
      strategies[sym] = s;
      return s;
    };

  const res = runPortfolio(barsBySym, {
    allowShort: true,
    startMs,
    makeStrat,
    maxHoldBars: MAX_HOLD_BARS,
    ...FUT,
  });

  const incoming = [];
  for (const sym of Object.keys(strategies)) {
    // observations is the canonical log; decisions is kept for compatibility
    // with strategy factories that predate the observation split.
    for (const d of strategies[sym].observations || strategies[sym].decisions || []) {
      incoming.push({ ...d, key: decisionKey(sym, d.at), chooserVersion: CHOOSER_VERSION });
    }
  }
  const merged = mergeDecisions(priorDecisions, incoming, now);
  // The latest processed candle is what this replay actually saw, not a union
  // with older stored observations. Observation progress still uses the merged
  // log, so a gap can be caught up without losing history.
  const processedCloses = maxCloseBySym(incoming);

  // Build once to know the fills, then decorate the decisions with the states.
  const draft = buildChooserPayload({
    res, decisions: merged.decisions, freshness, barsBySym, dailyBySym, now,
    startMs, processedCloses, added: merged.added, runMeta, scoring: effectiveScoring, decisionLogReset,
  });
  const decorated = decorateDecisions(merged.decisions, { payload: draft, barsBySym, now });
  const payload = buildChooserPayload({
    res, decisions: decorated, freshness, barsBySym, dailyBySym, now,
    startMs, processedCloses, added: merged.added, runMeta, scoring: effectiveScoring, decisionLogReset,
  });

  return {
    status: 'OK',
    freshness,
    res,
    payload,
    decisions: decorated,
    processedCloses,
    added: merged.added,
    supersededDecisionLog,
  };
}

function summarize(payload) {
  const s = payload.stats || {};
  return {
    status: payload.status,
    asOf: payload.updatedAt,
    paperStart: payload.paperStart,
    chooserVersion: payload.chooserVersion,
    equity: payload.equity,
    closed: s.closed,
    open: s.open,
    netR: s.totalR,
    expectancyR: s.expectancyR,
    maxDDPct: s.maxDDPct,
    halted: payload.halted,
    decisions: (payload.decisions || []).length,
    observations: (payload.decisions || []).length,
    symbols: Object.fromEntries(Object.entries(payload.symbols || {}).map(([k, v]) => [k, {
      status: v.status,
      strategy: v.decision ? v.decision.strategy : null,
      reason_code: v.decision ? v.decision.reason_code : null,
      entryResult: v.decision ? v.decision.entryResult : null,
      entryCheckStatus: v.entryCheck ? v.entryCheck.status : null,
      signalState: v.decision ? v.decision.signalState : null,
      closeT: v.lastCandle ? v.lastCandle.closeT : null,
      openTradeManagedBy: v.openTradeManagedBy || null,
      chosenScore: v.decision && Number.isFinite(v.decision.chosenScore) ? v.decision.chosenScore : null,
      scores: v.decision ? v.decision.scores || null : null,
    }])),
  };
}

function writeOutputs({ payload, decisions, processedCloses, now, supersededDecisionLog = null, statePath = STATE_PATH, viewPath = VIEW_PATH }) {
  const prior = readJson(statePath, null);
  const state = {
    schema: 1,
    chooserVersion: CHOOSER_VERSION,
    paperStart: payload.paperStart,
    updatedAt: iso(now),
    lastRunAt: iso(now),
    lastStatus: 'OK',
    lastGoodAt: iso(now),
    processedCloses,
    observationProgress: payload.observationProgress || null,
    execution: payload.execution || null,
    decisions,
    payload,
  };
  const previousArchive = prior && Array.isArray(prior.supersededDecisionLog)
    ? prior.supersededDecisionLog
    : [];
  const archive = supersededDecisionLog ? [...previousArchive, supersededDecisionLog] : previousArchive;
  if (archive.length) state.supersededDecisionLog = archive;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.mkdirSync(path.dirname(viewPath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  fs.writeFileSync(viewPath, JSON.stringify(payload, null, 2), 'utf8');
  return state;
}

function writeStaleOutputs({ freshness, now, statePath = STATE_PATH, viewPath = VIEW_PATH }) {
  const previousState = readJson(statePath, null);
  const view = buildStaleView({ freshness, now, previousState });
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.mkdirSync(path.dirname(viewPath), { recursive: true });
  if (previousState) {
    const nextState = {
      ...previousState,
      lastRunAt: iso(now),
      lastStatus: 'STALE_DATA',
      staleSince: previousState.staleSince || iso(now),
      freshness,
    };
    fs.writeFileSync(statePath, JSON.stringify(nextState, null, 2), 'utf8');
  }
  fs.writeFileSync(viewPath, JSON.stringify(view, null, 2), 'utf8');
  return view;
}

function verifyPayload(payload) {
  const failures = [];
  const fail = (msg) => failures.push(msg);
  if (!payload || typeof payload !== 'object') return ['payload is not an object'];
  if (payload.chooserVersion !== CHOOSER_VERSION) fail(`chooserVersion ${payload.chooserVersion} != ${CHOOSER_VERSION}`);
  if (!['OK', 'STALE_DATA'].includes(payload.status)) fail(`bad status ${payload.status}`);
  if (!payload.symbols || !payload.symbols.BTC || !payload.symbols.ETH) fail('symbols must contain BTC and ETH');
  const decisions = payload.decisions || [];
  const keys = new Set();
  const allowedStrategies = [...CHOOSER_STRATEGIES, null];
  const allowedEntryResults = ['LONG', 'SHORT', 'NO_SIGNAL', null];
  const allowedSignalStates = ['WAIT', 'NO_SIGNAL', 'PENDING', 'FILLED', 'BLOCKED', 'HELD', 'NO_DATA'];
  const allowedEntryCheck = ['EVALUATED', 'NO_TRADE', 'HELD_POSITION', 'HELD_PENDING', 'NO_DATA', 'PENDING_EVALUATION'];
  for (const d of decisions) {
    if (!d.key) fail(`decision missing key: ${d.sym} ${d.at}`);
    if (!d.sym || !d.at) fail(`decision missing sym/at: ${d.key}`);
    if (keys.has(d.key)) fail(`duplicate decision key ${d.key}`);
    keys.add(d.key);
    if (!allowedStrategies.includes(d.strategy)) fail(`bad strategy ${d.strategy} at ${d.key}`);
    if (!allowedEntryResults.includes(d.entryResult)) fail(`bad entryResult ${d.entryResult} at ${d.key}`);
    if (!allowedSignalStates.includes(d.signalState)) fail(`bad signalState ${d.signalState} at ${d.key}`);
    if (d.entryCheckStatus && !allowedEntryCheck.includes(d.entryCheckStatus)) fail(`bad entryCheckStatus ${d.entryCheckStatus} at ${d.key}`);
    if (d.dataStatus && !['OK', 'STALE', 'INSUFFICIENT'].includes(d.dataStatus)) fail(`bad dataStatus ${d.dataStatus} at ${d.key}`);
    if (d.strategy === 'NO_TRADE' && !['NO_SIGNAL', null].includes(d.entryResult)) fail(`NO_TRADE must not carry an entry at ${d.key}`);
    if (d.scores !== null && d.scores !== undefined) {
      if (typeof d.scores !== 'object' || Array.isArray(d.scores)) fail(`scores must be an object at ${d.key}`);
      else {
        for (const [name, value] of Object.entries(d.scores)) {
          if (!CHOOSER_STRATEGIES.includes(name) || name === 'NO_TRADE') fail(`unknown scored strategy ${name} at ${d.key}`);
          if (!Number.isFinite(value) || value < 0 || value > 100) fail(`score ${name}=${value} out of 0..100 at ${d.key}`);
        }
      }
    }
    if (d.chosenScore !== null && d.chosenScore !== undefined && (!Number.isFinite(d.chosenScore) || d.chosenScore < 0 || d.chosenScore > 100)) {
      fail(`chosenScore ${d.chosenScore} out of 0..100 at ${d.key}`);
    }
    if (d.strategy === null && d.outcome !== 'NO_DATA') fail(`null strategy must be NO_DATA at ${d.key}`);
    if (d.strategy === null && d.entryResult !== null) fail(`NO_DATA observation must not carry an entry at ${d.key}`);
    if (d.strategy !== null && d.strategy !== 'NO_TRADE' && d.entryResult !== null && !['LONG', 'SHORT', 'NO_SIGNAL'].includes(d.entryResult)) fail(`bad selected entryResult at ${d.key}`);
    if (d.entryEvaluated === true && d.entryResult === null) fail(`evaluated observation missing entryResult at ${d.key}`);
    if ((d.blockedBy === 'POSITION' || d.blockedBy === 'PENDING_ENTRY' || String(d.entryCheckStatus || '').startsWith('HELD')) && d.entryEvaluated === true) {
      fail(`held observation must not mark entry evaluated at ${d.key}`);
    }
  }
  if (payload.status === 'OK') {
    if (!payload.stats) fail('OK payload missing stats');
    if (!Number.isFinite(payload.equity)) fail('OK payload missing finite equity');
    if (!payload.updatedAt || !payload.paperStart) fail('OK payload missing timestamps');
    if (payload.dataCurrent !== true) fail('OK payload must set dataCurrent=true');
    if (!payload.processedCloses || !payload.processedCloses.BTC || !payload.processedCloses.ETH) fail('OK payload missing processedCloses for BTC/ETH');
    if (!payload.observationProgress || !payload.observationProgress.BTC || !payload.observationProgress.ETH) fail('OK payload missing observationProgress for BTC/ETH');
  }
  if (payload.status === 'STALE_DATA') {
    if (!payload.freshness || !Array.isArray(payload.reasons)) fail('STALE_DATA payload must carry freshness + reasons');
  }
  const walk = (obj, p = '') => {
    if (obj === null || typeof obj !== 'object') {
      if (typeof obj === 'number' && !Number.isFinite(obj)) fail(`non-finite number at ${p}`);
      return;
    }
    for (const [k, v] of Object.entries(obj)) walk(v, `${p}.${k}`);
  };
  walk(payload);
  return failures;
}

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : null;
}

function printFreshness(f) {
  console.log(`freshness ${f.status} at ${f.checkedAt}`);
  for (const [sym, s] of Object.entries(f.symbols)) {
    console.log(`  ${sym} 4H:    rows=${s.h4.rows} latest=${s.h4.latest} expected=${s.h4.expected} file=${s.h4.fileMtime || 'n/a'} ${s.h4.stale ? 'STALE' : 'OK'}`);
    console.log(`  ${sym} daily: rows=${s.daily.rows} latest=${s.daily.latest} expected=${s.daily.expected} file=${s.daily.fileMtime || 'n/a'} ${s.daily.stale ? 'STALE' : 'OK'}`);
  }
  for (const r of f.reasons) console.log(`  - ${r}`);
}

function printSummary(s) {
  console.log(`CHOOSER_PAPER ${s.status} ${s.asOf}`);
  console.log(`  chooser ${s.chooserVersion} | start ${s.paperStart} | equity $${s.equity} | closed ${s.closed} | open ${s.open}`);
  console.log(`  net R ${s.netR} | avg R ${s.expectancyR} | max DD ${s.maxDDPct}% | decisions ${s.decisions}`);
  for (const [sym, v] of Object.entries(s.symbols || {})) {
    const scoreText = v.scores ? ` | scores ${Object.entries(v.scores).map(([k, x]) => `${k} ${x}`).join(' ')}` : '';
    console.log(`  ${sym}: ${v.status} | ${v.strategy || '—'} ${v.reason_code || ''} | entry ${v.entryResult || '—'} | last close ${v.closeT || '—'}${scoreText}`);
  }
  if (s.halted) console.log('  HALTED — review required (kill rule)');
  console.log('  state data/v2/chooser_state.json | view web/data/chooser.json');
}

function main() {
  const nowArg = argValue('--now');
  const now = nowArg ? Date.parse(nowArg) : Date.now();
  if (!Number.isFinite(now)) {
    console.error(`STALE_DATA: invalid --now value: ${nowArg}`);
    process.exitCode = 2;
    return;
  }
  const checkOnly = process.argv.includes('--check');
  const noWrite = process.argv.includes('--no-write');
  const printJson = process.argv.includes('--json');
  const verify = process.argv.includes('--verify');

  if (verify) {
    const view = readJson(VIEW_PATH, null);
    if (!view) {
      console.error(`FAIL: missing ${VIEW_PATH}`);
      process.exitCode = 1;
      return;
    }
    const failures = verifyPayload(view);
    if (failures.length) {
      for (const f of failures) console.error(`FAIL ${f}`);
      process.exitCode = 1;
    } else {
      console.log(`OK: ${VIEW_PATH} passes chooser checks (${view.status}, ${(view.decisions || []).length} decisions)`);
    }
    return;
  }

  const barsBySym = {};
  const dailyBySym = {};
  const fileMtimes = {};
  try {
    for (const sym of ['BTC', 'ETH']) {
      barsBySym[sym] = closedBars(loadLiveBars(sym, '4h'), H4, now);
      dailyBySym[sym] = closedBars(loadLiveBars(sym, '1d'), DAY, now);
      fileMtimes[sym] = { h4: liveFileMtime(sym, '4h'), daily: liveFileMtime(sym, '1d') };
    }
  } catch (e) {
    console.error(`STALE_DATA: cannot load local live candles: ${e.message}`);
    console.error('No decision made. Refresh data/live with:');
    console.error('  node scripts/fetch_history.js --live --intervals 4h');
    console.error('  node scripts/fetch_history.js --live --intervals 1d');
    if (!noWrite && !checkOnly) {
      const freshness = {
        status: 'STALE_DATA',
        checkedAt: iso(now),
        symbols: {},
        reasons: [`cannot load local live candles: ${e.message}`],
      };
      writeStaleOutputs({ freshness, now });
      appendRunLog({ at: iso(now), status: 'STALE_DATA', freshness });
    }
    process.exitCode = 2;
    return;
  }

  const freshness = freshnessReport({ barsBySym, dailyBySym, now, fileMtimes });
  if (freshness.status !== 'OK') {
    console.error('STALE_DATA');
    printFreshness(freshness);
    console.error('No decision made; STALE_DATA is not NO_TRADE.');
    console.error('Refresh data/live with:');
    console.error('  node scripts/fetch_history.js --live --intervals 4h');
    console.error('  node scripts/fetch_history.js --live --intervals 1d');
    if (!noWrite && !checkOnly) {
      writeStaleOutputs({ freshness, now });
      appendRunLog({ at: iso(now), status: 'STALE_DATA', freshness });
    }
    process.exitCode = 2;
    return;
  }

  if (checkOnly) {
    printFreshness(freshness);
    console.log('OK: closed candles are fresh.');
    return;
  }

  const previousState = readJson(STATE_PATH, null);
  const scoring = !process.argv.includes('--binary');
  const enabledOverride = process.argv.includes('--enable-all')
    ? DEFAULT_ENABLED
    : (() => {
      const next = { ...DEFAULT_ENABLED };
      const raw = argValue('--disable');
      if (raw) for (const s of raw.split(',').map((x) => x.trim()).filter(Boolean)) next[s] = false;
      const rawAll = argValue('--enable');
      if (rawAll) for (const s of STRATEGIES) next[s] = rawAll.split(',').map((x) => x.trim()).includes(s);
      const rawOnly = argValue('--only');
      if (rawOnly) for (const s of STRATEGIES) next[s] = rawOnly.split(',').map((x) => x.trim()).includes(s);
      return next;
    })();
  const minScoreOverride = argValue('--min-score');
  const out = runChooser({
    now,
    barsBySym,
    dailyBySym,
    fileMtimes,
    previousState,
    scoring,
    enabled: enabledOverride,
    minScore: minScoreOverride !== null ? Number(minScoreOverride) : MIN_SCORE,
  });
  if (out.status !== 'OK') {
    console.error('STALE_DATA');
    printFreshness(out.freshness);
    if (!noWrite) {
      writeStaleOutputs({ freshness: out.freshness, now });
      appendRunLog({ at: iso(now), status: 'STALE_DATA', freshness: out.freshness });
    }
    process.exitCode = 2;
    return;
  }

  const summary = summarize(out.payload);
  if (printJson) console.log(JSON.stringify(out.payload, null, 2));
  else {
    printFreshness(out.freshness);
    printSummary(summary);
  }

  if (!noWrite) {
    writeOutputs({
      payload: out.payload,
      decisions: out.decisions,
      processedCloses: out.processedCloses,
      now,
      supersededDecisionLog: out.supersededDecisionLog,
    });
    appendRunLog({ at: iso(now), ...summary });
    console.log('state data/v2/chooser_state.json | view web/data/chooser.json | run log data/v2/chooser_runs.jsonl');
  }
}

if (require.main === module) main();

module.exports = {
  H4,
  DAY,
  CHOOSER_START_MS,
  CHOOSER_START_ISO,
  STATE_PATH,
  RUN_LOG_PATH,
  VIEW_PATH,
  MAX_HOLD_BARS,
  REFERENCE,
  decisionKey,
  mergeDecisions,
  maxCloseBySym,
  inferSignalState,
  decorateDecisions,
  buildChooserPayload,
  buildStaleView,
  runChooser,
  summarize,
  writeOutputs,
  writeStaleOutputs,
  verifyPayload,
  appendRunLog,
};

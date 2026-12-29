// Prospective forward paper comparison: frozen v3 vs experimental v4-runner-up.
//
// PAPER ONLY. This script never places orders, never calls a broker/model, and
// never writes production v3 state or web/data. It runs two isolated matched
// forward-only comparison accounts under data/v4/forward/:
//   - v3 shadow comparison: frozen production v3 rules (not the production
//     account; production v3 keeps its own state and open positions);
//   - v4 experimental paper account: v4-runner-up rules.
//
// Both accounts start flat at $10,000 at the first eligible closed 4H decision
// bar at or after 2026-12-21T00:00:00Z, warm indicators on historical closed
// bars, and count only prospective decisions from that first close onward.
//
// Pre-registration: analysis/STRATEGY_CHOOSER_V4_RUNNER_UP.md (section 2).
//
// Usage:
//   node scripts/v4_forward_compare.js --init          # register start + empty states
//   node scripts/v4_forward_compare.js                 # advance both accounts
//   node scripts/v4_forward_compare.js --summary       # print latest comparison
//   node scripts/v4_forward_compare.js --verify        # verify state/log identities
//   node scripts/v4_forward_compare.js --now 2026-12-21T04:05:00Z
//   node scripts/v4_forward_compare.js --json

const fs = require('fs');
const path = require('path');

const { runPortfolio, START_EQUITY } = require('./v2_portfolio');
const { makeChooserStrat } = require('./v2_chooser_strat');
const { makeRunnerUpStrat, RUNNER_UP_VERSION, V4_CHOOSER_VERSION } = require('./v4_runner_up_strat');
const { FUT } = require('./v2_timeframes');
const { drawdown } = require('./v2_paperlib');
const {
  H4,
  DAY,
  loadLiveBars,
  liveFileMtime,
  closedBars,
  freshnessReport,
} = require('./v2_paper_rev');
const { CHOOSER_VERSION } = require('./v2_chooser');
const { SCORING_VERSION, STRATEGIES } = require('./v2_scores');

const ROOT = path.join(__dirname, '..');
const DEFAULT_OUT_DIR = path.join(ROOT, 'data', 'v4', 'forward');

const FIRST_DECISION_MS = Date.parse('2026-12-21T00:00:00.000Z');
const FIRST_BAR_OPEN_MS = Date.parse('2026-12-20T20:00:00.000Z');
const FIRST_DECISION_ISO = new Date(FIRST_DECISION_MS).toISOString();
const FIRST_BAR_OPEN_ISO = new Date(FIRST_BAR_OPEN_MS).toISOString();
const PRIMARY_CHECKPOINT_MS = Date.parse('2027-06-21T00:00:00.000Z');
const FINAL_CHECKPOINT_MS = Date.parse('2027-12-21T00:00:00.000Z');
const MAX_HOLD_BARS = 360;
const FULL_HOURS = [0, 4, 8, 12, 16, 20];
const PRE_REGISTRATION = 'analysis/STRATEGY_CHOOSER_V4_RUNNER_UP.md';
const LABEL = 'PROSPECTIVE FORWARD PAPER COMPARISON - v3 frozen vs v4-runner-up experiment - NOT LIVE TRADING';

const r2 = (v) => (Number.isFinite(v) ? +v.toFixed(2) : null);
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const mean = (xs) => (xs.length ? sum(xs) / xs.length : null);

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = rows.length ? rows.map((r) => JSON.stringify(r)).join('\n') + '\n' : '';
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, body, 'utf8');
  fs.renameSync(tmp, file);
}

function appendJsonl(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function accountPaths(outDir, version) {
  const dir = path.join(outDir, 'accounts', version);
  return {
    dir,
    state: path.join(dir, 'state.json'),
    trades: path.join(dir, 'trades.jsonl'),
    runs: path.join(dir, 'runs.jsonl'),
  };
}

function comparisonPaths(outDir) {
  return {
    start: path.join(outDir, 'start.json'),
    comparison: path.join(outDir, 'comparison.json'),
    report: path.join(outDir, 'report.md'),
    runs: path.join(outDir, 'runs.jsonl'),
  };
}

function makeStartRecord(registeredAt = iso(Date.now())) {
  return {
    schema: 1,
    experiment: 'v4-runner-up forward paper comparison vs frozen production v3 rules',
    status: 'REGISTERED_WAITING_FOR_FIRST_CLOSE',
    registeredAt,
    preRegistration: PRE_REGISTRATION,
    startRule: 'first closed 4H decision bar at or after 2026-12-21T00:00:00.000Z',
    firstEligibleDecisionClose: FIRST_DECISION_ISO,
    firstEligibleBarOpen: FIRST_BAR_OPEN_ISO,
    startEquity: START_EQUITY,
    startState: 'both matched forward-only comparison accounts start flat; production v3 account positions untouched',
    universe: ['BTC', 'ETH'],
    timeframe: '4H',
    versions: {
      v3: { chooserVersion: CHOOSER_VERSION, scoringVersion: SCORING_VERSION },
      v4: {
        chooserVersion: V4_CHOOSER_VERSION,
        runnerUpVersion: RUNNER_UP_VERSION,
        baseChooserVersion: CHOOSER_VERSION,
        scoringVersion: SCORING_VERSION,
      },
    },
    reviewCheckpoint: {
      primaryMonths: 6,
      primaryAt: iso(PRIMARY_CHECKPOINT_MS),
      finalMonths: 12,
      finalAt: iso(FINAL_CHECKPOINT_MS),
    },
    accounts: {
      v3: {
        role: 'FROZEN V3 SHADOW COMPARISON - matched forward-only; not the production account',
        stateFile: 'data/v4/forward/accounts/v3/state.json',
        tradeLog: 'data/v4/forward/accounts/v3/trades.jsonl',
        runLog: 'data/v4/forward/accounts/v3/runs.jsonl',
      },
      v4: {
        role: 'V4 RUNNER-UP EXPERIMENTAL PAPER ACCOUNT - paper only',
        stateFile: 'data/v4/forward/accounts/v4/state.json',
        tradeLog: 'data/v4/forward/accounts/v4/trades.jsonl',
        runLog: 'data/v4/forward/accounts/v4/runs.jsonl',
      },
    },
  };
}

function readStart(outDir) {
  const { start } = comparisonPaths(outDir);
  const s = readJson(start, null);
  if (!s) throw new Error(`missing start registration: ${start}; run --init before processing results`);
  if (s.firstEligibleDecisionClose !== FIRST_DECISION_ISO || s.firstEligibleBarOpen !== FIRST_BAR_OPEN_ISO) {
    throw new Error(`start registration mismatch in ${start}; frozen first close is ${FIRST_DECISION_ISO}`);
  }
  if (!(Date.parse(s.registeredAt) < FIRST_DECISION_MS)) {
    throw new Error(`start registration time ${s.registeredAt} is not before the first eligible close ${FIRST_DECISION_ISO}`);
  }
  return s;
}

function accountMeta(version, start) {
  const isV4 = version === 'v4';
  return {
    schema: 1,
    accountId: version,
    accountKind: isV4 ? 'v4_experimental_paper' : 'v3_shadow_comparison',
    role: start.accounts[version].role,
    label: isV4
      ? 'V4-RUNNER-UP EXPERIMENTAL PAPER ACCOUNT - separate state, paper only'
      : 'FROZEN V3 SHADOW COMPARISON ACCOUNT - matched forward-only, not production',
    paperOnly: true,
    experimental: true,
    preRegistration: start.preRegistration,
    version: isV4
      ? {
        chooserVersion: V4_CHOOSER_VERSION,
        runnerUpVersion: RUNNER_UP_VERSION,
        baseChooserVersion: CHOOSER_VERSION,
        scoringVersion: SCORING_VERSION,
        fallbackEnabled: true,
      }
      : {
        chooserVersion: CHOOSER_VERSION,
        scoringVersion: SCORING_VERSION,
        fallbackEnabled: false,
      },
  };
}

function emptyExecution(startEquity = START_EQUITY) {
  return {
    closedTrades: 0,
    openPositions: 0,
    pendingEntries: 0,
    wins: 0,
    losses: 0,
    winRatePct: null,
    totalClosedR: 0,
    expectancyR: null,
    profitFactor: null,
    totalPnlUsd: 0,
    finalRealizedEquity: r2(startEquity),
    openUnrealizedPnlUsd: 0,
    mtmEquity: r2(startEquity),
    netRealizedPnlUsd: 0,
    netRealizedPct: 0,
    netMtmPnlUsd: 0,
    netMtmPct: 0,
    maxDrawdownPct: 0,
    sampleStatus: 'insufficient',
    lastTradeAt: null,
  };
}

function makeEmptyState(version, start, now = Date.now(), status = 'WAITING_FOR_START') {
  const nowIso = iso(now);
  return {
    ...accountMeta(version, start),
    start: {
      registeredAt: start.registeredAt,
      firstEligibleDecisionClose: start.firstEligibleDecisionClose,
      firstEligibleBarOpen: start.firstEligibleBarOpen,
      startEquity: start.startEquity,
      startState: start.startState,
      reviewCheckpoint: start.reviewCheckpoint,
    },
    createdAt: nowIso,
    updatedAt: nowIso,
    lastRunAt: null,
    lastAttemptAt: null,
    lastGoodAt: null,
    lastStatus: status,
    freshness: null,
    processedCloses: {},
    decisions: [],
    closedTrades: [],
    openPositions: [],
    pending: [],
    execution: emptyExecution(start.startEquity),
    stats: { closed: 0, open: 0, netPnlUsd: 0, maxDDPct: 0, sampleStatus: 'insufficient' },
    lastMerge: null,
  };
}

function initializeForward({ outDir = DEFAULT_OUT_DIR, registeredAt = null, now = Date.now() } = {}) {
  const paths = comparisonPaths(outDir);
  let start = readJson(paths.start, null);
  if (start) {
    start = readStart(outDir);
  } else {
    if (!Number.isFinite(now)) throw new Error('invalid now');
    if (now >= FIRST_DECISION_MS) {
      throw new Error(`cannot register a prospective start after the first eligible close ${FIRST_DECISION_ISO}; refusing to backdate`);
    }
    const regMs = registeredAt ? Date.parse(registeredAt) : now;
    if (!Number.isFinite(regMs) || regMs >= FIRST_DECISION_MS) {
      throw new Error(`invalid registration time ${registeredAt}; must be before ${FIRST_DECISION_ISO}`);
    }
    start = makeStartRecord(iso(regMs));
    writeJsonAtomic(paths.start, start);
  }
  for (const version of ['v3', 'v4']) {
    const ap = accountPaths(outDir, version);
    if (!fs.existsSync(ap.state)) writeJsonAtomic(ap.state, makeEmptyState(version, start, now));
    if (!fs.existsSync(ap.trades)) writeJsonl(ap.trades, []);
    if (!fs.existsSync(ap.runs)) writeJsonl(ap.runs, []);
  }
  if (!fs.existsSync(paths.runs)) writeJsonl(paths.runs, []);
  const states = {
    v3: readJson(accountPaths(outDir, 'v3').state, null),
    v4: readJson(accountPaths(outDir, 'v4').state, null),
  };
  const stateStatuses = [states.v3 && states.v3.lastStatus, states.v4 && states.v4.lastStatus];
  const status = now < FIRST_DECISION_MS
    ? 'WAITING_FOR_START'
    : (stateStatuses.includes('STALE_DATA') ? 'STALE_DATA'
      : stateStatuses.includes('FAILED') ? 'FAILED'
        : (states.v3 && states.v3.lastGoodAt && states.v4 && states.v4.lastGoodAt ? 'OK' : 'INITIALIZED'));
  const report = buildComparisonReport({
    start,
    states,
    runEvents: readJsonl(paths.runs),
    now,
    status,
    currentRun: {
      at: iso(now),
      status,
      firstEligibleDecisionClose: FIRST_DECISION_ISO,
    },
  });
  writeComparisonFiles(outDir, report);
  return { status: report.status, start, states, report };
}

function loadForwardFeed(now) {
  const barsBySym = {};
  const dailyBySym = {};
  const fileMtimes = {};
  for (const sym of ['BTC', 'ETH']) {
    barsBySym[sym] = closedBars(loadLiveBars(sym, '4h'), H4, now);
    dailyBySym[sym] = closedBars(loadLiveBars(sym, '1d'), DAY, now);
    fileMtimes[sym] = { h4: liveFileMtime(sym, '4h'), daily: liveFileMtime(sym, '1d') };
  }
  return { barsBySym, dailyBySym, fileMtimes };
}

function runVersionReplay(version, barsBySym, dailyBySym, { startMs = FIRST_BAR_OPEN_MS } = {}) {
  const strategies = {};
  const res = runPortfolio(barsBySym, {
    allowShort: true,
    startMs,
    maxHoldBars: MAX_HOLD_BARS,
    ...FUT,
    makeStrat: (sym, bars, ind) => {
      const s = version === 'v3'
        ? makeChooserStrat(sym, bars, ind, { dailyBars: dailyBySym[sym], scoring: true })
        : makeRunnerUpStrat(sym, bars, ind, { dailyBars: dailyBySym[sym], fallback: true });
      strategies[sym] = s;
      return s;
    },
  });
  const observations = [];
  for (const sym of ['BTC', 'ETH']) {
    const strat = strategies[sym];
    for (const d of (strat.observations || strat.decisions || [])) {
      const atMs = Date.parse(d.at);
      if (atMs < FIRST_DECISION_MS) continue; // historical warmup only; never forward results
      observations.push({
        ...d,
        sym: d.sym || sym,
        key: `${d.sym || sym}@${d.at}`,
        accountId: version === 'v3' ? 'v3' : 'v4',
        ...(version === 'v3' ? { chooserVersion: CHOOSER_VERSION } : {}),
      });
    }
  }
  observations.sort((a, b) => (Date.parse(a.at) - Date.parse(b.at)) || String(a.sym).localeCompare(String(b.sym)));
  return { res, observations };
}

const DECISION_COMPARE_FIELDS = [
  'sym', 'at', 'dataStatus', 'strategy', 'outcome', 'chosenScore', 'entryResult',
  'entryCheckStatus', 'blockedBy', 'entryEvaluated', 'ownerStrategy', 'tradeOwner',
  'fallbackUsed', 'topChoice', 'scores', 'candidateChecks', 'eligibleCandidates',
];

function stable(v) {
  return v === undefined ? null : JSON.stringify(v);
}

function mergeDecisions(prior = [], incoming = [], nowIso = iso(Date.now())) {
  const map = new Map();
  for (const d of prior) {
    const key = d.key || `${d.sym}@${d.at}`;
    map.set(key, { ...d, key });
  }
  let added = 0;
  let duplicates = 0;
  let conflicts = 0;
  for (const d of incoming) {
    const key = d.key || `${d.sym}@${d.at}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, { ...d, key, firstSeenAt: nowIso, lastSeenAt: nowIso, processedInRun: true });
      added++;
      continue;
    }
    duplicates++;
    const conflictFields = DECISION_COMPARE_FIELDS.filter((f) => stable(existing[f]) !== stable(d[f]));
    if (conflictFields.length) {
      conflicts++;
      map.set(key, {
        ...existing,
        lastSeenAt: nowIso,
        processedInRun: false,
        conflict: true,
        conflictFields: [...new Set([...(existing.conflictFields || []), ...conflictFields])],
      });
    } else {
      map.set(key, { ...existing, lastSeenAt: nowIso, processedInRun: false });
    }
  }
  const decisions = [...map.values()].sort((a, b) => {
    const dt = Date.parse(a.at) - Date.parse(b.at);
    return dt !== 0 ? dt : String(a.sym).localeCompare(String(b.sym));
  });
  return { decisions, added, duplicates, conflicts };
}

function annotateDecision(rec, trade) {
  return {
    ...trade,
    entryAt: iso(trade.entryT),
    exitAt: iso(trade.exitT),
    signalKey: `${trade.sym}@${iso(trade.entryT)}`,
    fallbackUsed: rec ? rec.fallbackUsed === true : false,
    topChoice: rec ? (rec.topChoice || rec.strategy || null) : null,
    ownerStrategy: rec ? (rec.ownerStrategy || rec.strategy || null) : (trade.strategy || null),
    tradeOwner: trade.strategy || (rec ? (rec.tradeOwner || null) : null),
    signalResult: rec ? rec.entryResult || null : null,
  };
}

function buildTradeRecords(trades = [], observations = [], accountId = null) {
  const byKey = new Map(observations.map((d) => [d.key || `${d.sym}@${d.at}`, d]));
  return trades.map((t) => {
    const rec = byKey.get(`${t.sym}@${iso(t.entryT)}`);
    const annotated = annotateDecision(rec, t);
    annotated.tradeId = `${t.sym}@${t.entryT}`;
    if (accountId) annotated.accountId = accountId;
    return annotated;
  });
}

function mergeTrades(prior = [], incoming = [], nowIso = iso(Date.now())) {
  const map = new Map();
  for (const t of prior) {
    const id = t.tradeId || `${t.sym}@${t.entryT}`;
    map.set(id, { ...t, tradeId: id });
  }
  const ignore = new Set(['firstSeenAt', 'lastSeenAt', 'processedInRun', 'conflict', 'conflictFields']);
  let added = 0;
  let duplicates = 0;
  let conflicts = 0;
  for (const t of incoming) {
    const id = t.tradeId || `${t.sym}@${t.entryT}`;
    const existing = map.get(id);
    if (!existing) {
      map.set(id, { ...t, tradeId: id, firstSeenAt: nowIso, lastSeenAt: nowIso, processedInRun: true });
      added++;
      continue;
    }
    duplicates++;
    const fields = [...new Set([...Object.keys(existing), ...Object.keys(t)])]
      .filter((k) => !ignore.has(k) && stable(existing[k]) !== stable(t[k]));
    if (fields.length) {
      conflicts++;
      map.set(id, {
        ...existing,
        lastSeenAt: nowIso,
        processedInRun: false,
        conflict: true,
        conflictFields: [...new Set([...(existing.conflictFields || []), ...fields])],
      });
    } else {
      map.set(id, { ...existing, lastSeenAt: nowIso, processedInRun: false });
    }
  }
  const trades = [...map.values()].sort((a, b) => (a.entryT - b.entryT) || String(a.sym).localeCompare(String(b.sym)));
  return { trades, added, duplicates, conflicts };
}

function annotateOpenPositions(open = [], observations = [], accountId = null) {
  const byKey = new Map(observations.map((d) => [d.key || `${d.sym}@${d.at}`, d]));
  return open.map((p) => {
    const rec = byKey.get(`${p.sym}@${iso(p.entryT)}`);
    return {
      ...p,
      ...(accountId ? { accountId } : {}),
      openedAt: iso(p.entryT),
      signalKey: `${p.sym}@${iso(p.entryT)}`,
      fallbackUsed: rec ? rec.fallbackUsed === true : false,
      topChoice: rec ? (rec.topChoice || rec.strategy || null) : null,
      ownerStrategy: rec ? (rec.ownerStrategy || rec.strategy || null) : (p.strategy || null),
      tradeOwner: p.strategy || null,
    };
  });
}

function annotatePending(pending = [], accountId = null) {
  return pending.map((p) => {
    const decisionAt = iso(p.nextOpenT);
    return {
      ...p,
      ...(accountId ? { accountId } : {}),
      signalAtDecision: decisionAt,
      nextOpenAt: decisionAt,
      signalKey: `${p.sym}@${decisionAt}`,
    };
  });
}

function maxCloses(decisions = [], prior = {}) {
  const out = { ...prior };
  for (const d of decisions) {
    if (!out[d.sym] || Date.parse(d.at) > Date.parse(out[d.sym])) out[d.sym] = d.at;
  }
  return out;
}

function tradeStats(trades = []) {
  const n = trades.length;
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const rs = trades.map((t) => (Number.isFinite(t.rMultipleActual) ? t.rMultipleActual : t.rMultiple));
  const grossWin = sum(wins.map((t) => t.pnl));
  const grossLoss = -sum(losses.map((t) => t.pnl));
  return {
    trades: n,
    wins: wins.length,
    losses: losses.length,
    winRatePct: n ? r2((wins.length / n) * 100) : null,
    totalR: n ? r2(sum(rs)) : 0,
    expectancyR: n ? r2(mean(rs)) : null,
    totalPnlUsd: n ? r2(sum(trades.map((t) => t.pnl))) : 0,
    profitFactor: grossLoss > 0 ? r2(grossWin / grossLoss) : null,
  };
}

function buildExecution({ res, closedTrades, openPositions, startEquity = START_EQUITY }) {
  const openUnreal = sum(openPositions.map((p) => p.unrealPnl || 0));
  const mtmEquity = res.finalEquity + openUnreal;
  let curve = (res.curve || [])
    .filter((p) => p.t >= FIRST_BAR_OPEN_MS)
    .map((p) => ({ t: p.t, equity: p.eq }));
  if (!curve.length || curve[0].t > FIRST_BAR_OPEN_MS) curve.unshift({ t: FIRST_BAR_OPEN_MS, equity: startEquity });
  if (curve[0].t === FIRST_BAR_OPEN_MS) curve[0].equity = startEquity;
  const maxDD = drawdown(curve.map((p) => ({ equity: p.equity }))) * 100;
  const ts = tradeStats(closedTrades);
  const realizedNet = res.finalEquity - startEquity;
  const mtmNet = mtmEquity - startEquity;
  const lastTradeAt = closedTrades.length
    ? iso(Math.max(...closedTrades.map((t) => t.exitT)))
    : null;
  return {
    closedTrades: closedTrades.length,
    openPositions: openPositions.length,
    pendingEntries: 0,
    wins: ts.wins,
    losses: ts.losses,
    winRatePct: ts.winRatePct,
    totalClosedR: ts.totalR,
    expectancyR: ts.expectancyR,
    profitFactor: ts.profitFactor,
    totalPnlUsd: ts.totalPnlUsd,
    finalRealizedEquity: r2(res.finalEquity),
    openUnrealizedPnlUsd: r2(openUnreal),
    mtmEquity: r2(mtmEquity),
    netRealizedPnlUsd: r2(realizedNet),
    netRealizedPct: r2((realizedNet / startEquity) * 100),
    netMtmPnlUsd: r2(mtmNet),
    netMtmPct: r2((mtmNet / startEquity) * 100),
    maxDrawdownPct: r2(maxDD),
    sampleStatus: closedTrades.length < 10 ? 'insufficient' : closedTrades.length < 30 ? 'building' : 'usable',
    lastTradeAt,
  };
}

function isSignal(d) {
  return d && (d.entryResult === 'LONG' || d.entryResult === 'SHORT');
}

function ownerOf(d) {
  return d.ownerStrategy || d.strategy || null;
}

function classifyObservations(observations = []) {
  const out = {
    total: observations.length,
    signals: 0,
    firstChoiceSignals: 0,
    runnerUpSignals: 0,
    evaluatedNoSignal: 0,
    noTrade: 0,
    held: 0,
    noData: 0,
    other: 0,
  };
  for (const d of observations) {
    if (isSignal(d)) {
      out.signals++;
      if (d.fallbackUsed === true) out.runnerUpSignals++;
      else out.firstChoiceSignals++;
      continue;
    }
    if (d.dataStatus && d.dataStatus !== 'OK') {
      out.noData++;
    } else if (d.blockedBy === 'POSITION' || d.blockedBy === 'PENDING_ENTRY'
      || d.entryCheckStatus === 'HELD_POSITION' || d.entryCheckStatus === 'HELD_PENDING') {
      out.held++;
    } else if (d.strategy === 'NO_TRADE' || d.entryCheckStatus === 'NO_TRADE') {
      out.noTrade++;
    } else if (d.entryCheckStatus === 'EVALUATED' && d.entryResult === 'NO_SIGNAL') {
      out.evaluatedNoSignal++;
    } else {
      out.other++;
    }
  }
  return out;
}

function wilson(k, n, z = 1.96) {
  if (!n) return null;
  const p = k / n;
  const den = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / den;
  return { loPct: r2(Math.max(0, centre - half) * 100), hiPct: r2(Math.min(1, centre + half) * 100) };
}

function dayStart(ms) {
  return Math.floor(ms / DAY) * DAY;
}

function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function computeDayMetrics(observations = [], { now = Date.now(), startMs = FIRST_DECISION_MS } = {}) {
  const forward = observations.filter((d) => Date.parse(d.at) >= startMs);
  const bySymDay = { BTC: new Map(), ETH: new Map() };
  const observedDays = new Set();
  for (const d of forward) {
    if (!bySymDay[d.sym] || !d.utcDay) continue;
    observedDays.add(d.utcDay);
    if (!bySymDay[d.sym].has(d.utcDay)) bySymDay[d.sym].set(d.utcDay, new Map());
    bySymDay[d.sym].get(d.utcDay).set(d.utcHour, d);
  }

  const fullDays = [];
  const allObservedDays = [...observedDays].sort();
  for (const day of allObservedDays) {
    const b = bySymDay.BTC.get(day) || new Map();
    const e = bySymDay.ETH.get(day) || new Map();
    const complete = FULL_HOURS.every((h) => b.has(h) && e.has(h));
    const ok = complete && FULL_HOURS.every((h) => b.get(h).dataStatus === 'OK' && e.get(h).dataStatus === 'OK');
    if (complete && ok) fullDays.push(day);
  }
  fullDays.sort();

  const startDay = dayStart(startMs);
  const lastCompleteDay = dayStart(now) - DAY;
  const expectedFullDays = [];
  for (let t = startDay; t <= lastCompleteDay; t += DAY) expectedFullDays.push(dayKey(t));
  const fullSet = new Set(fullDays);
  const incompleteExpectedDays = expectedFullDays.filter((d) => !fullSet.has(d));
  const notYetCompleteDays = allObservedDays.filter((d) => !fullSet.has(d) && !incompleteExpectedDays.includes(d));

  const countBySymDay = new Map();
  const eventsBySym = { BTC: 0, ETH: 0 };
  const eventsByOwner = {};
  const eventsByOwnerFirst = {};
  const eventsByOwnerRunnerUp = {};
  const signals = forward.filter(isSignal);
  for (const d of signals) {
    const k = `${d.sym}|${d.utcDay}`;
    countBySymDay.set(k, (countBySymDay.get(k) || 0) + 1);
    const owner = ownerOf(d) || 'UNKNOWN';
    eventsByOwner[owner] = (eventsByOwner[owner] || 0) + 1;
    if (d.fallbackUsed === true) eventsByOwnerRunnerUp[owner] = (eventsByOwnerRunnerUp[owner] || 0) + 1;
    else eventsByOwnerFirst[owner] = (eventsByOwnerFirst[owner] || 0) + 1;
  }

  const flags = [];
  let unionDays = 0;
  let btcDays = 0;
  let ethDays = 0;
  let bothDays = 0;
  let btcEvents = 0;
  let ethEvents = 0;
  let fullDaySignalEvents = 0;
  for (const day of fullDays) {
    const b = countBySymDay.get(`BTC|${day}`) || 0;
    const e = countBySymDay.get(`ETH|${day}`) || 0;
    const hasB = b > 0;
    const hasE = e > 0;
    if (hasB) btcDays++;
    if (hasE) ethDays++;
    if (hasB || hasE) { unionDays++; flags.push(true); } else flags.push(false);
    if (hasB && hasE) bothDays++;
    btcEvents += b;
    ethEvents += e;
    fullDaySignalEvents += b + e;
  }
  const nDays = fullDays.length;
  const rate = nDays ? (unionDays / nDays) * 100 : null;
  const ci = wilson(unionDays, nDays);
  let longestDry = 0;
  let cur = 0;
  for (const f of flags) {
    if (!f) { cur++; if (cur > longestDry) longestDry = cur; } else cur = 0;
  }
  const dryWindow = {};
  for (const w of [5, 10]) {
    let dry = 0;
    const total = Math.max(0, flags.length - w + 1);
    for (let i = 0; i + w <= flags.length; i++) {
      let any = false;
      for (let k = i; k < i + w; k++) if (flags[k]) { any = true; break; }
      if (!any) dry++;
    }
    dryWindow[w] = {
      dryWindows: dry,
      totalWindows: total,
      ratePct: total ? r2((dry / total) * 100) : null,
    };
  }
  const perSym = (sym) => {
    const signalDays = fullDays.filter((d) => (countBySymDay.get(`${sym}|${d}`) || 0) > 0).length;
    return {
      signalDays,
      signalDayRatePct: nDays ? r2((signalDays / nDays) * 100) : null,
      signalEventsAllBars: signals.filter((x) => x.sym === sym).length,
      signalEventsOnFullDays: sym === 'BTC' ? btcEvents : ethEvents,
    };
  };

  return {
    fullUtcDays: nDays,
    firstFullDay: fullDays[0] || null,
    lastFullDay: fullDays[nDays - 1] || null,
    expectedFullDaysToDate: expectedFullDays.length,
    incompleteExpectedDays,
    notYetCompleteDays,
    daysWithAnySignal: unionDays,
    daySignalRatePct: rate === null ? null : r2(rate),
    daySignalRateWilson95: ci,
    perSymbol: { BTC: perSym('BTC'), ETH: perSym('ETH') },
    bothSymbolsSameDay: bothDays,
    bothSymbolsSameDayRatePct: nDays ? r2((bothDays / nDays) * 100) : null,
    fullDaySignalEvents,
    totalSignalEvents: signals.length,
    firstChoiceSignalEvents: signals.filter((d) => d.fallbackUsed !== true).length,
    runnerUpSignalEvents: signals.filter((d) => d.fallbackUsed === true).length,
    eventsByOwnerStrategyAllBars: eventsByOwner,
    firstChoiceEventsByOwner: eventsByOwnerFirst,
    runnerUpEventsByOwner: eventsByOwnerRunnerUp,
    longestDryDays: longestDry,
    dryWindow,
  };
}

function daySignalFlags(observations = [], { now = Date.now(), startMs = FIRST_DECISION_MS } = {}) {
  const forward = observations.filter((d) => Date.parse(d.at) >= startMs);
  const bySymDay = { BTC: new Map(), ETH: new Map() };
  const observedDays = new Set();
  const signalDays = new Set();
  for (const d of forward) {
    if (!bySymDay[d.sym] || !d.utcDay) continue;
    observedDays.add(d.utcDay);
    if (!bySymDay[d.sym].has(d.utcDay)) bySymDay[d.sym].set(d.utcDay, new Map());
    bySymDay[d.sym].get(d.utcDay).set(d.utcHour, d);
    if (isSignal(d)) signalDays.add(`${d.sym}|${d.utcDay}`);
  }
  const fullDays = [];
  for (const day of [...observedDays].sort()) {
    const b = bySymDay.BTC.get(day) || new Map();
    const e = bySymDay.ETH.get(day) || new Map();
    const complete = FULL_HOURS.every((h) => b.has(h) && e.has(h));
    const ok = complete && FULL_HOURS.every((h) => b.get(h).dataStatus === 'OK' && e.get(h).dataStatus === 'OK');
    if (ok) fullDays.push(day);
  }
  const flags = {};
  for (const day of fullDays) {
    flags[day] = signalDays.has(`BTC|${day}`) || signalDays.has(`ETH|${day}`);
  }
  return { fullDays, flags };
}

function pairedDayComparison(v3Decisions = [], v4Decisions = [], { now = Date.now(), startMs = FIRST_DECISION_MS } = {}) {
  const a = daySignalFlags(v3Decisions, { now, startMs });
  const b = daySignalFlags(v4Decisions, { now, startMs });
  const bSet = new Set(b.fullDays);
  const common = a.fullDays.filter((d) => bSet.has(d));
  let both = 0;
  let v3Only = 0;
  let v4Only = 0;
  let neither = 0;
  for (const day of common) {
    const f3 = a.flags[day] === true;
    const f4 = b.flags[day] === true;
    if (f3 && f4) both++;
    else if (f3) v3Only++;
    else if (f4) v4Only++;
    else neither++;
  }
  return {
    v3FullDays: a.fullDays.length,
    v4FullDays: b.fullDays.length,
    commonFullDays: common.length,
    signalInBoth: both,
    v3Only,
    v4Only,
    neither,
    v3DaysWithSignal: both + v3Only,
    v4DaysWithSignal: both + v4Only,
    v4MinusV3SignalDays: v4Only - v3Only,
    firstCommonDay: common[0] || null,
    lastCommonDay: common[common.length - 1] || null,
    note: 'Paired full UTC days where both accounts have all six OK 4H closes for BTC and ETH. Days and windows overlap and are dependent; descriptive only, not an independent-sample test.',
  };
}

function strategyBreakdown(trades = [], open = []) {
  const out = {};
  for (const s of STRATEGIES) {
    const closed = trades.filter((t) => t.strategy === s);
    const openFor = open.filter((p) => p.strategy === s);
    out[s] = {
      ...tradeStats(closed),
      fills: closed.length + openFor.length,
      closedFirstChoice: closed.filter((t) => t.fallbackUsed !== true).length,
      closedRunnerUp: closed.filter((t) => t.fallbackUsed === true).length,
      open: openFor.length,
    };
  }
  return out;
}

function summarizeAccount(version, state, { now = Date.now(), runEvents = [] } = {}) {
  const decisions = state.decisions || [];
  const closed = state.closedTrades || [];
  const open = state.openPositions || [];
  const pending = state.pending || [];
  const day = computeDayMetrics(decisions, { now });
  const obs = classifyObservations(decisions);
  const accountRuns = runEvents.filter((r) => r.version === version || (r.accountId === version));
  const pairedDataFailureRuns = runEvents.filter((r) => r.dataFailure === true).length;
  const pairedFailedRuns = runEvents.filter((r) => r.failedRun === true || r.status === 'FAILED').length;
  const dataFailureRuns = Math.max(pairedDataFailureRuns, accountRuns.filter((r) => r.dataFailure === true).length);
  const failedRuns = Math.max(pairedFailedRuns, accountRuns.filter((r) => r.failedRun === true || r.status === 'FAILED').length);
  const closedFillKeys = new Set(closed.map((t) => t.signalKey));
  const openFillKeys = new Set(open.map((p) => p.signalKey));
  const pendingKeys = new Set(pending.map((p) => p.signalKey));
  const fillKeys = new Set([...closedFillKeys, ...openFillKeys]);
  const signals = decisions.filter(isSignal);
  const fillsFirst = signals.filter((d) => fillKeys.has(d.key) && d.fallbackUsed !== true).length;
  const fillsRunner = signals.filter((d) => fillKeys.has(d.key) && d.fallbackUsed === true).length;
  const unfilled = signals.filter((d) => !fillKeys.has(d.key) && !pendingKeys.has(d.key)).length;
  const openUnreal = sum(open.map((p) => p.unrealPnl || 0));
  return {
    accountId: version,
    role: state.role,
    label: state.label,
    version: state.version,
    stateFile: `data/v4/forward/accounts/${version}/state.json`,
    tradeLog: `data/v4/forward/accounts/${version}/trades.jsonl`,
    runLog: `data/v4/forward/accounts/${version}/runs.jsonl`,
    lastStatus: state.lastStatus,
    lastGoodAt: state.lastGoodAt || null,
    lastAttemptAt: state.lastAttemptAt || null,
    processedCloses: state.processedCloses || {},
    observations: obs,
    signalsTotal: signals.length,
    firstChoiceSignals: obs.firstChoiceSignals,
    runnerUpSignals: obs.runnerUpSignals,
    fillsTotal: closed.length + open.length,
    fillsFirstChoice: fillsFirst,
    fillsRunnerUp: fillsRunner,
    closedTrades: closed.length,
    closedFirstChoice: closed.filter((t) => t.fallbackUsed !== true).length,
    closedRunnerUp: closed.filter((t) => t.fallbackUsed === true).length,
    openPositions: open.length,
    pendingEntries: pending.length,
    signalsWithoutFillOrPending: unfilled,
    execution: state.execution,
    dayMetrics: day,
    tradesByStrategy: strategyBreakdown(closed, open),
    observationsBreakdown: obs,
    dataFailureRuns,
    failedRuns,
    openUnrealizedPnlUsd: r2(openUnreal),
    open: open.map((p) => ({
      sym: p.sym,
      side: p.dir === 1 ? 'LONG' : 'SHORT',
      strategy: p.strategy || null,
      openedAt: p.openedAt || iso(p.entryT),
      entry: r2(p.entryFill),
      stop: r2(p.stop),
      mark: r2(p.mark),
      unrealPnlUsd: r2(p.unrealPnl),
      unrealR: r2(p.unrealR),
      fallbackUsed: p.fallbackUsed === true,
      ownerStrategy: p.ownerStrategy || p.strategy || null,
    })),
  };
}

function computeForwardDisplacement(v3State, v4State) {
  const v3Signals = (v3State.decisions || []).filter(isSignal);
  const v4Signals = (v4State.decisions || []).filter(isSignal);
  const v4TradesByKey = new Map();
  for (const t of v4State.closedTrades || []) v4TradesByKey.set(t.signalKey, t);
  for (const p of v4State.openPositions || []) v4TradesByKey.set(p.signalKey, p);
  const v3TradesByKey = new Map((v3State.closedTrades || []).map((t) => [t.signalKey, t]));
  const heldAts = new Set((v4State.decisions || [])
    .filter((d) => d.blockedBy === 'POSITION' || d.entryCheckStatus === 'HELD_POSITION')
    .map((d) => `${d.sym}@${d.at}`));
  const details = [];
  for (const sig of v4Signals.filter((d) => d.fallbackUsed === true)) {
    const trade = v4TradesByKey.get(sig.key) || null;
    const entryT = Date.parse(sig.at);
    const exitT = trade && Number.isFinite(trade.exitT) ? trade.exitT : Infinity;
    const displaced = [];
    for (const s3 of v3Signals) {
      if (s3.sym !== sig.sym || s3.key === sig.key) continue;
      const t = Date.parse(s3.at);
      if (t < entryT || t > exitT) continue;
      if (!heldAts.has(`${s3.sym}@${s3.at}`)) continue;
      const tr3 = v3TradesByKey.get(s3.key) || null;
      displaced.push({
        signalAt: s3.at,
        key: s3.key,
        v3Trade: tr3 ? {
          strategy: tr3.strategy,
          r: Number.isFinite(tr3.rMultipleActual) ? r2(tr3.rMultipleActual) : null,
          pnlUsd: r2(tr3.pnl),
          reason: tr3.reason,
        } : null,
      });
    }
    details.push({
      sym: sig.sym,
      signalAt: sig.at,
      topChoice: sig.topChoice || sig.strategy,
      ownerStrategy: sig.ownerStrategy,
      direction: sig.entryResult,
      v4Trade: trade ? {
        entryAt: iso(trade.entryT),
        exitAt: Number.isFinite(trade.exitT) ? iso(trade.exitT) : null,
        r: r2(Number.isFinite(trade.rMultipleActual) ? trade.rMultipleActual : trade.unrealR),
        pnlUsd: r2(Number.isFinite(trade.pnl) ? trade.pnl : trade.unrealPnl),
        reason: trade.reason || 'OPEN',
      } : null,
      displacedV3Signals: displaced,
    });
  }
  const displaced = details.flatMap((d) => d.displacedV3Signals);
  return {
    fallbackTradesWithDisplacedV3Entries: details.filter((d) => d.displacedV3Signals.length > 0).length,
    displacedV3Entries: displaced.length,
    displacedV3TotalR: displaced.length ? r2(sum(displaced.map((x) => (x.v3Trade ? x.v3Trade.r || 0 : 0)))) : 0,
    displacedV3TotalPnlUsd: displaced.length ? r2(sum(displaced.map((x) => (x.v3Trade ? x.v3Trade.pnlUsd || 0 : 0)))) : 0,
    details,
  };
}

function buildComparisonReport({
  start,
  states,
  runEvents = [],
  now = Date.now(),
  status = 'OK',
  currentRun = null,
}) {
  const v3 = summarizeAccount('v3', states.v3, { now, runEvents });
  const v4 = summarizeAccount('v4', states.v4, { now, runEvents });
  const statusCounts = {};
  for (const r of runEvents) {
    const s = r.status || 'UNKNOWN';
    statusCounts[s] = (statusCounts[s] || 0) + 1;
  }
  const dataFailureRuns = runEvents.filter((r) => r.dataFailure === true).length;
  const failedRuns = runEvents.filter((r) => r.failedRun === true || r.status === 'FAILED').length;
  const lastDataFailure = [...runEvents].reverse().find((r) => r.dataFailure === true) || null;
  const lastFailedRun = [...runEvents].reverse().find((r) => r.failedRun === true || r.status === 'FAILED') || null;
  const pairedDays = pairedDayComparison(states.v3.decisions || [], states.v4.decisions || [], { now });
  const delta = {
    daysWithAnySignal: v4.dayMetrics.daysWithAnySignal - v3.dayMetrics.daysWithAnySignal,
    daySignalRatePp: (v4.dayMetrics.daySignalRatePct !== null && v3.dayMetrics.daySignalRatePct !== null)
      ? r2(v4.dayMetrics.daySignalRatePct - v3.dayMetrics.daySignalRatePct) : null,
    signalsTotal: v4.signalsTotal - v3.signalsTotal,
    fillsTotal: v4.fillsTotal - v3.fillsTotal,
    longestDryDays: v4.dayMetrics.longestDryDays - v3.dayMetrics.longestDryDays,
    netRealizedPnlUsd: r2((v4.execution.netRealizedPnlUsd || 0) - (v3.execution.netRealizedPnlUsd || 0)),
    netMtmPnlUsd: r2((v4.execution.netMtmPnlUsd || 0) - (v3.execution.netMtmPnlUsd || 0)),
    maxDrawdownPct: r2((v4.execution.maxDrawdownPct || 0) - (v3.execution.maxDrawdownPct || 0)),
  };
  return {
    schema: 1,
    label: LABEL,
    paperOnly: true,
    notLiveTrading: true,
    generatedAt: iso(now),
    status,
    start,
    preRegistration: start.preRegistration,
    firstEligibleDecisionClose: start.firstEligibleDecisionClose,
    firstEligibleBarOpen: start.firstEligibleBarOpen,
    reviewCheckpoint: start.reviewCheckpoint,
    currentRun,
    accounts: { v3, v4 },
    comparison: {
      ...delta,
      pairedDays,
      signalDayRateWilson95: {
        v3: v3.dayMetrics.daySignalRateWilson95,
        v4: v4.dayMetrics.daySignalRateWilson95,
        note: 'Descriptive marginal Wilson intervals; paired days are dependent because BTC/ETH share regimes and positions span days.',
      },
    },
    dataQuality: {
      runEvents: runEvents.length,
      statusCounts,
      dataFailureRuns,
      failedRuns,
      nonMarketRuns: dataFailureRuns + failedRuns,
      lastDataFailure,
      lastFailedRun,
      incompleteExpectedDays: {
        v3: v3.dayMetrics.incompleteExpectedDays,
        v4: v4.dayMetrics.incompleteExpectedDays,
      },
      note: 'Stale/missed-data runs and failed runs are tracked separately from genuine NO_SIGNAL / NO_TRADE observations and are not counted as signal days. Day-rate, paired-day and dry-spell metrics use only common full UTC days with OK data for both symbols and both versions.',
    },
    v4FallbackDisplacement: computeForwardDisplacement(states.v3, states.v4),
    note: 'Early forward sample: do not claim success from the first extra signal or first few trades. Read only at pre-registered checkpoints; no retuning.',
  };
}

function fmtPct(v) {
  return v === null || v === undefined ? '—' : `${v}%`;
}

function fmtUsd(v) {
  if (v === null || v === undefined) return '—';
  return `${v < 0 ? '-' : '+'}$${Math.abs(v).toFixed(2)}`;
}

function renderReportMarkdown(r) {
  const a = r.accounts;
  const rows = [
    ['Account status', a.v3.lastStatus, a.v4.lastStatus],
    ['First eligible decision close', r.firstEligibleDecisionClose, r.firstEligibleDecisionClose],
    ['Start equity', `$${r.start.startEquity}`, `$${r.start.startEquity}`],
    ['Full UTC days analysed', a.v3.dayMetrics.fullUtcDays, a.v4.dayMetrics.fullUtcDays],
    ['Days with ≥1 signal (BTC/ETH)', `${a.v3.dayMetrics.daysWithAnySignal} (${fmtPct(a.v3.dayMetrics.daySignalRatePct)})`, `${a.v4.dayMetrics.daysWithAnySignal} (${fmtPct(a.v4.dayMetrics.daySignalRatePct)})`],
    ['BTC signal days', `${a.v3.dayMetrics.perSymbol.BTC.signalDays} (${fmtPct(a.v3.dayMetrics.perSymbol.BTC.signalDayRatePct)})`, `${a.v4.dayMetrics.perSymbol.BTC.signalDays} (${fmtPct(a.v4.dayMetrics.perSymbol.BTC.signalDayRatePct)})`],
    ['ETH signal days', `${a.v3.dayMetrics.perSymbol.ETH.signalDays} (${fmtPct(a.v3.dayMetrics.perSymbol.ETH.signalDayRatePct)})`, `${a.v4.dayMetrics.perSymbol.ETH.signalDays} (${fmtPct(a.v4.dayMetrics.perSymbol.ETH.signalDayRatePct)})`],
    ['Both symbols same day', `${a.v3.dayMetrics.bothSymbolsSameDay} (${fmtPct(a.v3.dayMetrics.bothSymbolsSameDayRatePct)})`, `${a.v4.dayMetrics.bothSymbolsSameDay} (${fmtPct(a.v4.dayMetrics.bothSymbolsSameDayRatePct)})`],
    ['Signals total (first-choice / runner-up)', `${a.v3.signalsTotal} (${a.v3.firstChoiceSignals} / ${a.v3.runnerUpSignals})`, `${a.v4.signalsTotal} (${a.v4.firstChoiceSignals} / ${a.v4.runnerUpSignals})`],
    ['Fills total (first-choice / runner-up)', `${a.v3.fillsTotal} (${a.v3.fillsFirstChoice} / ${a.v3.fillsRunnerUp})`, `${a.v4.fillsTotal} (${a.v4.fillsFirstChoice} / ${a.v4.fillsRunnerUp})`],
    ['Closed trades / open / pending', `${a.v3.closedTrades} / ${a.v3.openPositions} / ${a.v3.pendingEntries}`, `${a.v4.closedTrades} / ${a.v4.openPositions} / ${a.v4.pendingEntries}`],
    ['Longest dry spell (full days)', `${a.v3.dayMetrics.longestDryDays} days`, `${a.v4.dayMetrics.longestDryDays} days`],
    ['5-day dry windows', `${a.v3.dayMetrics.dryWindow['5'].dryWindows}/${a.v3.dayMetrics.dryWindow['5'].totalWindows} (${fmtPct(a.v3.dayMetrics.dryWindow['5'].ratePct)})`, `${a.v4.dayMetrics.dryWindow['5'].dryWindows}/${a.v4.dayMetrics.dryWindow['5'].totalWindows} (${fmtPct(a.v4.dayMetrics.dryWindow['5'].ratePct)})`],
    ['10-day dry windows', `${a.v3.dayMetrics.dryWindow['10'].dryWindows}/${a.v3.dayMetrics.dryWindow['10'].totalWindows} (${fmtPct(a.v3.dayMetrics.dryWindow['10'].ratePct)})`, `${a.v4.dayMetrics.dryWindow['10'].dryWindows}/${a.v4.dayMetrics.dryWindow['10'].totalWindows} (${fmtPct(a.v4.dayMetrics.dryWindow['10'].ratePct)})`],
    ['Net realized P&L after costs', `${fmtUsd(a.v3.execution.netRealizedPnlUsd)} (${fmtPct(a.v3.execution.netRealizedPct)})`, `${fmtUsd(a.v4.execution.netRealizedPnlUsd)} (${fmtPct(a.v4.execution.netRealizedPct)})`],
    ['Net MTM P&L after costs', `${fmtUsd(a.v3.execution.netMtmPnlUsd)} (${fmtPct(a.v3.execution.netMtmPct)})`, `${fmtUsd(a.v4.execution.netMtmPnlUsd)} (${fmtPct(a.v4.execution.netMtmPct)})`],
    ['Max drawdown', fmtPct(a.v3.execution.maxDrawdownPct), fmtPct(a.v4.execution.maxDrawdownPct)],
    ['Observed: signals / evaluated NO_SIGNAL / NO_TRADE / held / NO_DATA', `${a.v3.observationsBreakdown.signals} / ${a.v3.observationsBreakdown.evaluatedNoSignal} / ${a.v3.observationsBreakdown.noTrade} / ${a.v3.observationsBreakdown.held} / ${a.v3.observationsBreakdown.noData}`, `${a.v4.observationsBreakdown.signals} / ${a.v4.observationsBreakdown.evaluatedNoSignal} / ${a.v4.observationsBreakdown.noTrade} / ${a.v4.observationsBreakdown.held} / ${a.v4.observationsBreakdown.noData}`],
    ['Stale/missed-data run events', a.v3.dataFailureRuns, a.v4.dataFailureRuns],
    ['Failed run events', a.v3.failedRuns, a.v4.failedRuns],
    ['Incomplete expected UTC days', a.v3.dayMetrics.incompleteExpectedDays.length, a.v4.dayMetrics.incompleteExpectedDays.length],
  ];
  const lines = [
    '# v4-runner-up forward paper comparison — live status',
    '',
    `Status: **${r.status}**`,
    `Label: ${r.label}`,
    `Generated: ${r.generatedAt}`,
    `Pre-registration: \`${r.preRegistration}\``,
    `First eligible prospective decision close: **${r.firstEligibleDecisionClose}** (bar open ${r.firstEligibleBarOpen})`,
    `Matched accounts: frozen v3 shadow comparison (not production) vs v4 runner-up experimental paper; both flat $${r.start.startEquity}.`,
    `Review checkpoints: 6 months **${r.reviewCheckpoint.primaryAt}**; final 12 months **${r.reviewCheckpoint.finalAt}**.`,
    '',
    '> Paper only. Historical warmup bars only initialize indicators; historical trades are not forward results. Do not judge from the first extra signal or first few trades.',
    '',
    '## Side-by-side',
    '',
    '| Metric | Frozen v3 shadow | v4-runner-up paper |',
    '|---|---:|---:|',
    ...rows.map((x) => `| ${x[0]} | ${x[1]} | ${x[2]} |`),
    '',
    '## Paired full-day comparison',
    '',
    `- Common full UTC days: **${r.comparison.pairedDays.commonFullDays}** (v3 full ${r.comparison.pairedDays.v3FullDays}, v4 full ${r.comparison.pairedDays.v4FullDays}).`,
    `- Signal in both: **${r.comparison.pairedDays.signalInBoth}**; v3-only: **${r.comparison.pairedDays.v3Only}**; v4-only: **${r.comparison.pairedDays.v4Only}**; neither: **${r.comparison.pairedDays.neither}**.`,
    `- ${r.comparison.pairedDays.note}`,
    '',
    '## Data quality / missed data vs genuine no-signal',
    '',
    `- Run status counts: \`${JSON.stringify(r.dataQuality.statusCounts)}\``,
    `- Stale/missed-data run events: **${r.dataQuality.dataFailureRuns}**; failed runs: **${r.dataQuality.failedRuns}**; combined non-market runs: **${r.dataQuality.nonMarketRuns}**.`,
    `- Last stale/missed-data run: ${r.dataQuality.lastDataFailure ? `${r.dataQuality.lastDataFailure.at} (${r.dataQuality.lastDataFailure.status})` : 'none'}; last failed run: ${r.dataQuality.lastFailedRun ? r.dataQuality.lastFailedRun.at : 'none'}.`,
    `- v3 incomplete expected full UTC days: ${a.v3.dayMetrics.incompleteExpectedDays.length ? a.v3.dayMetrics.incompleteExpectedDays.join(', ') : 'none'}`,
    `- v4 incomplete expected full UTC days: ${a.v4.dayMetrics.incompleteExpectedDays.length ? a.v4.dayMetrics.incompleteExpectedDays.join(', ') : 'none'}`,
    `- ${r.dataQuality.note}`,
    '',
    '## v4 strategy breakdown (closed trades)',
    '',
    '| Strategy | Closed | W/L | Win % | Total R | Exp. R | Net P&L $ | First-choice / runner-up closed |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
    ...STRATEGIES.map((s) => {
      const x = a.v4.tradesByStrategy[s];
      return `| ${s} | ${x.trades} | ${x.wins}/${x.losses} | ${fmtPct(x.winRatePct)} | ${x.totalR} | ${x.expectancyR ?? '—'} | ${fmtUsd(x.totalPnlUsd)} | ${x.closedFirstChoice} / ${x.closedRunnerUp} |`;
    }),
    '',
    '## v3 shadow strategy breakdown (closed trades)',
    '',
    '| Strategy | Closed | W/L | Win % | Total R | Exp. R | Net P&L $ |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...STRATEGIES.map((s) => {
      const x = a.v3.tradesByStrategy[s];
      return `| ${s} | ${x.trades} | ${x.wins}/${x.losses} | ${fmtPct(x.winRatePct)} | ${x.totalR} | ${x.expectancyR ?? '—'} | ${fmtUsd(x.totalPnlUsd)} |`;
    }),
    '',
    '## Forward fallback entries and displacement',
    '',
    `- v4 runner-up signals: **${a.v4.runnerUpSignals}**; runner-up fills: **${a.v4.fillsRunnerUp}**; first-choice signals: **${a.v4.firstChoiceSignals}**.`,
    `- Fallback trades that displaced later v3 entries inside their holding windows: **${r.v4FallbackDisplacement.fallbackTradesWithDisplacedV3Entries}**; displaced v3 entries: **${r.v4FallbackDisplacement.displacedV3Entries}** (v3 R ${r.v4FallbackDisplacement.displacedV3TotalR}, $${r.v4FallbackDisplacement.displacedV3TotalPnlUsd}).`,
    '',
    '## Files',
    '',
    `- Comparison JSON: \`data/v4/forward/comparison.json\``,
    `- v3 shadow state / trade log / run log: \`${a.v3.stateFile}\`, \`${a.v3.tradeLog}\`, \`${a.v3.runLog}\``,
    `- v4 paper state / trade log / run log: \`${a.v4.stateFile}\`, \`${a.v4.tradeLog}\`, \`${a.v4.runLog}\``,
    `- Start registration: \`data/v4/forward/start.json\``,
    `- View/advance: \`node scripts/v4_forward_compare.js --summary\` or \`node scripts/v4_forward_compare.js\`.`,
    '',
  ];
  return lines.join('\n');
}

function writeComparisonFiles(outDir, report) {
  const p = comparisonPaths(outDir);
  writeJsonAtomic(p.comparison, report);
  fs.writeFileSync(p.report, renderReportMarkdown(report), 'utf8');
}

// Run logs are append-only. Keep only merge counters, never the accumulated
// decisions/trades arrays, or the log grows quadratically and eventually
// exceeds GitHub's 100 MB file limit.
function compactMergeSummary(m) {
  if (!m) return null;
  const { decisions, trades, ...summary } = m;
  return summary;
}

function writeAccountStateAndLogs({ outDir, version, state, mergeInfo, tradeMerge, runEvent, nowIso }) {
  const ap = accountPaths(outDir, version);
  writeJsonAtomic(ap.state, state);
  writeJsonl(ap.trades, state.closedTrades || []);
  appendJsonl(ap.runs, {
    at: nowIso,
    version,
    accountId: version,
    kind: 'RUN',
    status: state.lastStatus,
    ...runEvent,
    merge: compactMergeSummary(mergeInfo),
    tradeMerge: compactMergeSummary(tradeMerge),
  });
}

function recordDataOrRunFailure({
  outDir,
  start,
  now,
  status,
  reasons,
  freshness = null,
  error = null,
}) {
  const nowIso = iso(now);
  const isDataFailure = status === 'STALE_DATA';
  const isFailedRun = status === 'FAILED';
  const states = {};
  for (const version of ['v3', 'v4']) {
    const ap = accountPaths(outDir, version);
    const prior = readJson(ap.state, null) || makeEmptyState(version, start, now);
    const state = {
      ...prior,
      updatedAt: nowIso,
      lastAttemptAt: nowIso,
      lastStatus: status,
      freshness,
      staleSince: isDataFailure
        ? (prior.lastStatus === 'STALE_DATA' && prior.staleSince ? prior.staleSince : nowIso)
        : (prior.staleSince || null),
      lastFailure: {
        at: nowIso,
        status,
        dataFailure: isDataFailure,
        failedRun: isFailedRun,
        reasons: reasons || [],
        error: error ? String(error.message || error) : null,
      },
    };
    writeJsonAtomic(ap.state, state);
    appendJsonl(ap.runs, {
      at: nowIso,
      version,
      accountId: version,
      kind: 'RUN',
      status,
      dataFailure: isDataFailure,
      failedRun: isFailedRun,
      failure: true,
      reasons: reasons || [],
      error: error ? String(error.message || error) : null,
      observationsAdded: 0,
      signalsAdded: 0,
      closedTradesAdded: 0,
      unchangedDecisions: (prior.decisions || []).length,
    });
    states[version] = state;
  }
  const currentRun = {
    at: nowIso,
    status,
    dataFailure: isDataFailure,
    failedRun: isFailedRun,
    reasons: reasons || [],
    error: error ? String(error.message || error) : null,
    freshness,
  };
  appendJsonl(comparisonPaths(outDir).runs, {
    at: nowIso,
    kind: 'RUN',
    status,
    dataFailure: isDataFailure,
    failedRun: isFailedRun,
    reasons: reasons || [],
    error: error ? String(error.message || error) : null,
    unchangedDecisions: {
      v3: (states.v3.decisions || []).length,
      v4: (states.v4.decisions || []).length,
    },
  });
  const report = buildComparisonReport({
    start,
    states,
    runEvents: readJsonl(comparisonPaths(outDir).runs),
    now,
    status,
    currentRun,
  });
  writeComparisonFiles(outDir, report);
  return { status, report, states };
}

function executeForward({
  now = Date.now(),
  barsBySym = null,
  dailyBySym = null,
  fileMtimes = null,
  outDir = DEFAULT_OUT_DIR,
} = {}) {
  if (!Number.isFinite(now)) throw new Error(`invalid now: ${now}`);
  const start = readStart(outDir);

  if (now < FIRST_DECISION_MS) {
    for (const version of ['v3', 'v4']) {
      const ap = accountPaths(outDir, version);
      if (!fs.existsSync(ap.state)) writeJsonAtomic(ap.state, makeEmptyState(version, start, now));
      if (!fs.existsSync(ap.trades)) writeJsonl(ap.trades, []);
      if (!fs.existsSync(ap.runs)) writeJsonl(ap.runs, []);
    }
    if (!fs.existsSync(comparisonPaths(outDir).runs)) writeJsonl(comparisonPaths(outDir).runs, []);
    const states = {
      v3: readJson(accountPaths(outDir, 'v3').state, null),
      v4: readJson(accountPaths(outDir, 'v4').state, null),
    };
    const report = buildComparisonReport({
      start,
      states,
      runEvents: readJsonl(comparisonPaths(outDir).runs),
      now,
      status: 'WAITING_FOR_START',
      currentRun: {
        at: iso(now),
        status: 'WAITING_FOR_START',
        firstEligibleDecisionClose: FIRST_DECISION_ISO,
        note: 'No prospective close is due yet; no results viewed or processed.',
      },
    });
    writeComparisonFiles(outDir, report);
    return { status: 'WAITING_FOR_START', report, states };
  }

  let feedError = null;
  if (!barsBySym || !dailyBySym) {
    try {
      const feed = loadForwardFeed(now);
      barsBySym = feed.barsBySym;
      dailyBySym = feed.dailyBySym;
      fileMtimes = feed.fileMtimes;
    } catch (e) {
      feedError = e;
    }
  }
  let freshness;
  if (feedError) {
    freshness = {
      status: 'STALE_DATA',
      checkedAt: iso(now),
      expected: { h4: null, daily: null },
      symbols: {},
      reasons: [`cannot load live candles: ${feedError.message}`],
    };
  } else {
    freshness = freshnessReport({ barsBySym, dailyBySym, now, fileMtimes });
  }
  if (freshness.status !== 'OK') {
    return recordDataOrRunFailure({
      outDir,
      start,
      now,
      status: 'STALE_DATA',
      reasons: freshness.reasons || ['freshness check failed'],
      freshness,
    });
  }

  let v3run;
  let v4run;
  try {
    v3run = runVersionReplay('v3', barsBySym, dailyBySym);
    v4run = runVersionReplay('v4', barsBySym, dailyBySym);
  } catch (e) {
    return recordDataOrRunFailure({
      outDir,
      start,
      now,
      status: 'FAILED',
      reasons: ['replay error'],
      freshness,
      error: e,
    });
  }

  const nowIso = iso(now);
  const states = {};
  const runDetails = {};
  for (const version of ['v3', 'v4']) {
    const ap = accountPaths(outDir, version);
    const prior = readJson(ap.state, null) || makeEmptyState(version, start, now);
    const run = version === 'v3' ? v3run : v4run;
    const merge = mergeDecisions(prior.decisions || [], run.observations, nowIso);
    const incomingTrades = buildTradeRecords(run.res.trades || [], run.observations, version);
    const tradeMerge = mergeTrades(prior.closedTrades || [], incomingTrades, nowIso);
    const openPositions = annotateOpenPositions(run.res.openPositions || [], merge.decisions, version);
    const pending = annotatePending(run.res.pending || [], version);
    const execution = buildExecution({
      res: run.res,
      closedTrades: tradeMerge.trades,
      openPositions,
      startEquity: start.startEquity,
    });
    execution.pendingEntries = pending.length;
    const processedCloses = maxCloses(run.observations, prior.processedCloses || {});
    const state = {
      ...accountMeta(version, start),
      start: {
        registeredAt: start.registeredAt,
        firstEligibleDecisionClose: start.firstEligibleDecisionClose,
        firstEligibleBarOpen: start.firstEligibleBarOpen,
        startEquity: start.startEquity,
        startState: start.startState,
        reviewCheckpoint: start.reviewCheckpoint,
      },
      createdAt: prior.createdAt || nowIso,
      updatedAt: nowIso,
      lastRunAt: nowIso,
      lastAttemptAt: nowIso,
      lastGoodAt: nowIso,
      lastStatus: 'OK',
      freshness,
      staleSince: prior.staleSince || null,
      lastFailure: prior.lastFailure || null,
      processedCloses,
      decisions: merge.decisions,
      closedTrades: tradeMerge.trades,
      openPositions,
      pending,
      execution,
      stats: {
        closed: execution.closedTrades,
        open: execution.openPositions,
        netPnlUsd: execution.netMtmPnlUsd,
        maxDDPct: execution.maxDrawdownPct,
        sampleStatus: execution.sampleStatus,
      },
      lastMerge: {
        at: nowIso,
        decisionsAdded: merge.added,
        duplicateDecisionsSeen: merge.duplicates,
        decisionConflicts: merge.conflicts,
        tradesAdded: tradeMerge.added,
        duplicateTradesSeen: tradeMerge.duplicates,
        tradeConflicts: tradeMerge.conflicts,
      },
      source: {
        dataSource: 'data/live/{SYM}_{4h,1d}_live.csv (closed bars only)',
        costs: { ...FUT },
        maxHoldBars: MAX_HOLD_BARS,
        note: 'Historical bars warm indicators only; decisions/trades count only at/after firstEligibleDecisionClose.',
      },
    };
    const signalsIncoming = run.observations.filter(isSignal);
    const runEvent = {
      observationsInRun: run.observations.length,
      signalsInRun: signalsIncoming.length,
      firstChoiceSignalsInRun: signalsIncoming.filter((d) => d.fallbackUsed !== true).length,
      runnerUpSignalsInRun: signalsIncoming.filter((d) => d.fallbackUsed === true).length,
      observationsAdded: merge.added,
      signalsAdded: signalsIncoming.filter((d) => !(prior.decisions || []).some((p) => (p.key || `${p.sym}@${p.at}`) === d.key)).length,
      closedTradesAdded: tradeMerge.added,
      equity: execution.mtmEquity,
      decisionsTotal: merge.decisions.length,
    };
    writeAccountStateAndLogs({ outDir, version, state, mergeInfo: merge, tradeMerge, runEvent, nowIso });
    states[version] = state;
    runDetails[version] = { ...runEvent, merge: compactMergeSummary(merge), tradeMerge: compactMergeSummary(tradeMerge) };
  }

  const summaryForRun = {
    at: nowIso,
    kind: 'RUN',
    status: 'OK',
    dataFailure: false,
    failedRun: false,
    accounts: {
      v3: runDetails.v3,
      v4: runDetails.v4,
    },
  };
  appendJsonl(comparisonPaths(outDir).runs, summaryForRun);
  const report = buildComparisonReport({
    start,
    states,
    runEvents: readJsonl(comparisonPaths(outDir).runs),
    now,
    status: 'OK',
    currentRun: {
      at: nowIso,
      status: 'OK',
      freshness,
      accounts: summaryForRun.accounts,
    },
  });
  writeComparisonFiles(outDir, report);
  return { status: 'OK', report, states, runs: { v3: v3run, v4: v4run } };
}

function verifyForwardOutputs(outDir = DEFAULT_OUT_DIR) {
  const failures = [];
  const fail = (msg) => failures.push(msg);
  const cp = comparisonPaths(outDir);
  let start = null;
  try {
    start = readStart(outDir);
  } catch (e) {
    fail(e.message);
    return failures;
  }
  const states = {};
  const decisionKeySets = {};
  for (const version of ['v3', 'v4']) {
    const ap = accountPaths(outDir, version);
    const state = readJson(ap.state, null);
    if (!state) { fail(`missing state ${ap.state}`); continue; }
    states[version] = state;
    if (state.accountId !== version) fail(`${version}: accountId ${state.accountId}`);
    if (state.paperOnly !== true) fail(`${version}: paperOnly must be true`);
    if (version === 'v3' && state.accountKind !== 'v3_shadow_comparison') fail('v3: wrong accountKind');
    if (version === 'v4' && state.accountKind !== 'v4_experimental_paper') fail('v4: wrong accountKind');
    if (!state.version || state.version.chooserVersion !== start.versions[version].chooserVersion) {
      fail(`${version}: chooserVersion mismatch`);
    }
    if (!state.start || state.start.firstEligibleDecisionClose !== start.firstEligibleDecisionClose
      || state.start.registeredAt !== start.registeredAt || state.start.startEquity !== start.startEquity) {
      fail(`${version}: start metadata mismatch`);
    }
    const decisions = state.decisions || [];
    const keys = new Set();
    const decisionByKey = new Map();
    const expectedChooser = version === 'v3' ? CHOOSER_VERSION : V4_CHOOSER_VERSION;
    for (const d of decisions) {
      if (!d.key) fail(`${version}: decision missing key`);
      if (keys.has(d.key)) fail(`${version}: duplicate decision key ${d.key}`);
      keys.add(d.key);
      decisionByKey.set(d.key, d);
      if (d.key !== `${d.sym}@${d.at}`) fail(`${version}: decision key mismatch ${d.key}`);
      if (d.accountId !== version) fail(`${version}: decision cross-account/missing accountId ${d.key} (${d.accountId})`);
      if (d.chooserVersion !== expectedChooser) fail(`${version}: decision chooserVersion mismatch ${d.key} (${d.chooserVersion})`);
      if (Date.parse(d.at) < FIRST_DECISION_MS) fail(`${version}: historical decision counted ${d.key}`);
      if (version === 'v3' && d.fallbackUsed === true) fail(`v3: fallbackUsed decision ${d.key}`);
      if (version === 'v4' && d.fallbackUsed === true) {
        if (!d.ownerStrategy || d.ownerStrategy === d.topChoice || d.ownerStrategy === d.strategy) {
          fail(`v4: fallback owner mismatch ${d.key}`);
        }
      }
    }
    decisionKeySets[version] = keys;
    const lastBySym = {};
    for (const d of decisions) {
      if (!lastBySym[d.sym] || Date.parse(d.at) > Date.parse(lastBySym[d.sym])) lastBySym[d.sym] = d.at;
    }
    const pA = Object.keys(lastBySym).sort().map((k) => [k, lastBySym[k]]);
    const pB = Object.keys(state.processedCloses || {}).sort().map((k) => [k, state.processedCloses[k]]);
    if (JSON.stringify(pA) !== JSON.stringify(pB)) fail(`${version}: processedCloses != max decision close`);
    const tradeRows = readJsonl(ap.trades);
    const tradeKeys = new Set();
    for (const t of tradeRows) {
      if (!t.tradeId) fail(`${version}: trade missing tradeId`);
      if (tradeKeys.has(t.tradeId)) fail(`${version}: duplicate trade log id ${t.tradeId}`);
      tradeKeys.add(t.tradeId);
      if (t.accountId !== version) fail(`${version}: trade cross-account/missing accountId ${t.tradeId} (${t.accountId})`);
      if (t.entryT < FIRST_DECISION_MS) fail(`${version}: historical trade counted ${t.tradeId}`);
      const rec = decisionByKey.get(t.signalKey);
      if (!rec) fail(`${version}: trade missing decision ${t.tradeId} ${t.signalKey}`);
      if (rec) {
        if (!isSignal(rec)) fail(`${version}: trade decision is not a signal ${t.tradeId}`);
        const owner = rec.tradeOwner || rec.ownerStrategy || rec.strategy;
        if (t.strategy !== owner) fail(`${version}: trade owner mismatch ${t.tradeId}`);
        if ((t.fallbackUsed === true) !== (rec.fallbackUsed === true)) fail(`${version}: trade fallback flag mismatch ${t.tradeId}`);
      }
    }
    const stateTrades = state.closedTrades || [];
    for (const t of stateTrades) {
      if (t.accountId !== version) fail(`${version}: state trade cross-account/missing accountId ${t.tradeId}`);
    }
    const stateTradeKeys = stateTrades.map((t) => t.tradeId).sort();
    if (JSON.stringify(stateTradeKeys) !== JSON.stringify([...tradeKeys].sort())) {
      fail(`${version}: state closedTrades != trade log`);
    }
    for (const p of state.openPositions || []) {
      if (p.accountId !== version) fail(`${version}: open position cross-account/missing accountId ${p.sym}`);
      if (p.entryT < FIRST_DECISION_MS) fail(`${version}: historical open position ${p.sym}`);
      const rec = decisionByKey.get(p.signalKey);
      if (!rec) fail(`${version}: open position missing decision ${p.signalKey}`);
      if (rec) {
        const owner = rec.tradeOwner || rec.ownerStrategy || rec.strategy;
        if (p.strategy !== owner) fail(`${version}: open position owner mismatch ${p.signalKey}`);
        if ((p.fallbackUsed === true) !== (rec.fallbackUsed === true)) fail(`${version}: open fallback flag mismatch ${p.signalKey}`);
      }
    }
    for (const p of state.pending || []) {
      if (p.accountId !== version) fail(`${version}: pending cross-account/missing accountId ${p.sym}`);
      const rec = decisionByKey.get(p.signalKey);
      if (!rec) fail(`${version}: pending missing decision ${p.signalKey}`);
      if (rec) {
        const side = p.dir === 1 ? 'LONG' : 'SHORT';
        if (rec.entryResult !== side) fail(`${version}: pending side mismatch ${p.signalKey}`);
      }
    }
    if (state.execution && state.execution.closedTrades !== stateTrades.length) {
      fail(`${version}: execution.closedTrades mismatch`);
    }
    if (state.execution && state.execution.openPositions !== (state.openPositions || []).length) {
      fail(`${version}: execution.openPositions mismatch`);
    }
    if (state.execution && state.execution.pendingEntries !== (state.pending || []).length) {
      fail(`${version}: execution.pendingEntries mismatch`);
    }
    for (const r of readJsonl(ap.runs)) {
      if (r.accountId !== version) fail(`${version}: run log cross-account/missing accountId at ${r.at}`);
      if (r.version !== undefined && r.version !== version) fail(`${version}: run log version mismatch at ${r.at}`);
      if (r.kind !== 'RUN') fail(`${version}: run log kind mismatch at ${r.at}`);
    }
  }
  if (states.v3 && states.v4) {
    const a = decisionKeySets.v3;
    const b = decisionKeySets.v4;
    if (a.size !== b.size || [...a].some((k) => !b.has(k))) {
      fail('paired accounts did not process the same decision close keys');
    }
    const p3 = JSON.stringify(Object.entries(states.v3.processedCloses || {}).sort());
    const p4 = JSON.stringify(Object.entries(states.v4.processedCloses || {}).sort());
    if (p3 !== p4) fail('paired accounts have different processedCloses');
  }
  const comparison = readJson(cp.comparison, null);
  if (!comparison) fail(`missing comparison ${cp.comparison}`);
  else {
    if (comparison.label !== LABEL) fail('comparison label mismatch');
    if (comparison.paperOnly !== true) fail('comparison paperOnly must be true');
    if (comparison.firstEligibleDecisionClose !== FIRST_DECISION_ISO) fail('comparison start mismatch');
    if (comparison.reviewCheckpoint && comparison.reviewCheckpoint.primaryAt !== iso(PRIMARY_CHECKPOINT_MS)) {
      fail('comparison primary checkpoint mismatch');
    }
    if (comparison.comparison && comparison.comparison.pairedDays) {
      const pd = comparison.comparison.pairedDays;
      const sumDays = pd.signalInBoth + pd.v3Only + pd.v4Only + pd.neither;
      if (sumDays !== pd.commonFullDays) fail('paired day counts do not sum to common full days');
    }
    for (const version of ['v3', 'v4']) {
      if (!comparison.accounts || !comparison.accounts[version]) { fail(`comparison missing ${version}`); continue; }
      const a = comparison.accounts[version];
      const st = states[version];
      if (st && a.signalsTotal !== (st.decisions || []).filter(isSignal).length) fail(`${version}: comparison signal count mismatch`);
      if (st && a.closedTrades !== (st.closedTrades || []).length) fail(`${version}: comparison closed trade count mismatch`);
      if (st && a.openPositions !== (st.openPositions || []).length) fail(`${version}: comparison open position count mismatch`);
      if (st && a.pendingEntries !== (st.pending || []).length) fail(`${version}: comparison pending count mismatch`);
      if (st && a.lastStatus !== st.lastStatus) fail(`${version}: comparison lastStatus mismatch`);
      if (a.stateFile !== `data/v4/forward/accounts/${version}/state.json`) fail(`${version}: stateFile path mismatch`);
    }
  }
  if (!fs.existsSync(cp.report)) fail(`missing report ${cp.report}`);
  return failures;
}

function printSummary(report) {
  const a = report.accounts;
  console.log(`${report.label}`);
  console.log(`status ${report.status} | generated ${report.generatedAt}`);
  console.log(`first eligible close ${report.firstEligibleDecisionClose} | start equity $${report.start.startEquity}`);
  console.log(`checkpoints primary ${report.reviewCheckpoint.primaryAt} | final ${report.reviewCheckpoint.finalAt}`);
  for (const version of ['v3', 'v4']) {
    const x = a[version];
    console.log(`--- ${version} (${x.label}) ---`);
    console.log(`  state ${x.lastStatus} | full UTC days ${x.dayMetrics.fullUtcDays} | signal days ${x.dayMetrics.daysWithAnySignal} (${fmtPct(x.dayMetrics.daySignalRatePct)})`);
    console.log(`  BTC ${x.dayMetrics.perSymbol.BTC.signalDays} (${fmtPct(x.dayMetrics.perSymbol.BTC.signalDayRatePct)}) | ETH ${x.dayMetrics.perSymbol.ETH.signalDays} (${fmtPct(x.dayMetrics.perSymbol.ETH.signalDayRatePct)})`);
    console.log(`  signals ${x.signalsTotal} (first ${x.firstChoiceSignals}, runner-up ${x.runnerUpSignals}) | fills ${x.fillsTotal} | closed ${x.closedTrades} | open ${x.openPositions} | pending ${x.pendingEntries}`);
    console.log(`  longest dry ${x.dayMetrics.longestDryDays} days | 5-day dry ${x.dayMetrics.dryWindow['5'].dryWindows}/${x.dayMetrics.dryWindow['5'].totalWindows} (${fmtPct(x.dayMetrics.dryWindow['5'].ratePct)}) | 10-day dry ${x.dayMetrics.dryWindow['10'].dryWindows}/${x.dayMetrics.dryWindow['10'].totalWindows} (${fmtPct(x.dayMetrics.dryWindow['10'].ratePct)})`);
    console.log(`  realized P&L ${fmtUsd(x.execution.netRealizedPnlUsd)} (${fmtPct(x.execution.netRealizedPct)}) | MTM ${fmtUsd(x.execution.netMtmPnlUsd)} (${fmtPct(x.execution.netMtmPct)}) | max DD ${fmtPct(x.execution.maxDrawdownPct)}`);
    console.log(`  stale/missed-data runs ${x.dataFailureRuns} | failed runs ${x.failedRuns} | incomplete expected days ${x.dayMetrics.incompleteExpectedDays.length} | NO_DATA obs ${x.observationsBreakdown.noData}`);
  }
  if (report.comparison && report.comparison.pairedDays) {
    const pd = report.comparison.pairedDays;
    console.log(`paired full days ${pd.commonFullDays} | both ${pd.signalInBoth} | v3-only ${pd.v3Only} | v4-only ${pd.v4Only} | neither ${pd.neither}`);
  }
  console.log(`view ${path.join(DEFAULT_OUT_DIR, 'report.md')} | json ${path.join(DEFAULT_OUT_DIR, 'comparison.json')}`);
}

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : null;
}

function main() {
  const nowArg = argValue('--now');
  const now = nowArg ? Date.parse(nowArg) : Date.now();
  if (!Number.isFinite(now)) {
    console.error(`invalid --now: ${nowArg}`);
    process.exitCode = 1;
    return;
  }
  if (process.argv.includes('--verify')) {
    const failures = verifyForwardOutputs(DEFAULT_OUT_DIR);
    if (failures.length) {
      for (const f of failures) console.error(`FAIL ${f}`);
      process.exitCode = 1;
    } else {
      const r = readJson(comparisonPaths(DEFAULT_OUT_DIR).comparison, null);
      console.log(`OK: forward comparison verified (${r ? r.status : 'missing comparison?'}, ${r ? r.accounts.v3.observations.total : 0} v3 obs / ${r ? r.accounts.v4.observations.total : 0} v4 obs)`);
    }
    return;
  }
  if (process.argv.includes('--summary')) {
    const r = readJson(comparisonPaths(DEFAULT_OUT_DIR).comparison, null);
    if (!r) {
      console.error('No comparison yet. Run node scripts/v4_forward_compare.js --init');
      process.exitCode = 1;
      return;
    }
    printSummary(r);
    return;
  }
  if (process.argv.includes('--init')) {
    const out = initializeForward({ outDir: DEFAULT_OUT_DIR, now });
    console.log(`initialized v4 forward comparison: start ${out.start.firstEligibleDecisionClose} (${out.status})`);
    printSummary(out.report);
    return;
  }
  try {
    const out = executeForward({ now, outDir: DEFAULT_OUT_DIR });
    printSummary(out.report);
    if (process.argv.includes('--json')) console.log(JSON.stringify(out.report, null, 2));
    if (out.status === 'STALE_DATA') process.exitCode = 2;
    else if (out.status === 'FAILED') process.exitCode = 1;
  } catch (e) {
    console.error(`FAILED: ${e.stack || e.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = {
  ROOT,
  DEFAULT_OUT_DIR,
  FIRST_DECISION_MS,
  FIRST_DECISION_ISO,
  FIRST_BAR_OPEN_MS,
  FIRST_BAR_OPEN_ISO,
  PRIMARY_CHECKPOINT_MS,
  FINAL_CHECKPOINT_MS,
  MAX_HOLD_BARS,
  LABEL,
  accountPaths,
  comparisonPaths,
  makeStartRecord,
  readStart,
  makeEmptyState,
  initializeForward,
  loadForwardFeed,
  runVersionReplay,
  mergeDecisions,
  buildTradeRecords,
  mergeTrades,
  annotateOpenPositions,
  annotatePending,
  compactMergeSummary,
  daySignalFlags,
  pairedDayComparison,
  computeDayMetrics,
  classifyObservations,
  summarizeAccount,
  computeForwardDisplacement,
  buildComparisonReport,
  renderReportMarkdown,
  executeForward,
  recordDataOrRunFailure,
  verifyForwardOutputs,
};

// Strategy Lab — five isolated diagnostic paper sleeve accounts.
//
// PAPER ONLY / DIAGNOSTIC ONLY. This script never places orders, never calls a
// broker or model, and never writes production v3 state (`data/v2/`), the
// frozen v4 comparison (`data/v4/forward/`) or website data (`web/data/`).
//
// What it does:
//   - registers one frozen prospective start before the first eligible close;
//   - runs five separate $10,000 paper accounts (one per frozen sleeve rule) on
//     the same BTC/ETH closed 4H/daily candles, costs and clock;
//   - logs every fired signal, every fill, every closed trade and every blocked
//     eligible setup with a clearly-separated hypothetical outcome;
//   - verifies all accounts and logs before the unattended workflow commits.
//
// Specification: analysis/STRATEGY_LAB.md
//
// Usage:
//   node scripts/strategy_lab.js --init          # register start + empty states
//   node scripts/strategy_lab.js                 # advance all five sleeves
//   node scripts/strategy_lab.js --summary       # print latest lab summary
//   node scripts/strategy_lab.js --verify        # reconcile state and logs
//   node scripts/strategy_lab.js --now 2026-12-29T16:05:00Z
//   node scripts/strategy_lab.js --json

const fs = require('fs');
const path = require('path');

const { runPortfolio, START_EQUITY } = require('./v2_portfolio');
const { buildDailyGate, makeDonchianWithGate } = require('./v2_chooser_strat');
const { failedBreakoutStrat, failedBreakoutAt } = require('./v2_failedbreakout');
const { pullbackTrendStrat, PULLBACK } = require('./v2_pullback');
const { squeezeBreakoutStrat, SQUEEZE } = require('./v2_squeeze');
const { rangeFadeStrat, RANGE_FADE } = require('./v2_rangefade');
const { smaArr, atrArr, RISK_FRAC } = require('./v2_backtest');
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

const ROOT = path.join(__dirname, '..');
const DEFAULT_OUT_DIR = path.join(ROOT, 'data', 'strategy_lab');

// Prospective start is derived from the registration time, never hardcoded:
// the first 4H decision bar that closes strictly after registration.
function nextEligibleCloseAfter(ms) {
  if (!Number.isFinite(ms)) throw new Error(`invalid registration time: ${ms}`);
  return (Math.floor(ms / H4) + 1) * H4;
}

function addUtcMonths(ms, months) {
  const d = new Date(ms);
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1,
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
  const dim = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, dim));
  return target.getTime();
}

function reviewCheckpointsFor(firstDecisionMs) {
  return {
    observation: {
      months: 3,
      at: iso(addUtcMonths(firstDecisionMs, 3)),
      purpose: 'process, data quality, signal counts and log integrity only; no performance verdict or rule changes',
    },
    primary: {
      months: 6,
      at: iso(addUtcMonths(firstDecisionMs, 6)),
      purpose: 'per-sleeve descriptive performance and observation counts; no automatic promotion or retuning',
    },
    final: {
      months: 12,
      at: iso(addUtcMonths(firstDecisionMs, 12)),
      purpose: 'final review of the frozen lab experiment',
    },
  };
}

const MAX_HOLD_BARS = 360;
const MAX_POSITIONS = 2;
const TOTAL_RISK_CAP = 0.015;
const NOTIONAL_CAP = 0.60;
const STOP_ATR_MULT = 2.5;
const FULL_HOURS = [0, 4, 8, 12, 16, 20];
const PRE_REGISTRATION = 'analysis/STRATEGY_LAB.md';
const LABEL = 'STRATEGY LAB - FIVE INDEPENDENT PAPER SLEEVE ACCOUNTS - DIAGNOSTIC ONLY - NOT LIVE TRADING';
const ACCOUNT_KIND = 'strategy_lab_sleeve_diagnostic';

const SLEEVE_LIST = Object.freeze([
  Object.freeze({
    id: 'DONCHIAN_4H',
    key: 'donchian_4h',
    name: 'Donchian 4H',
    version: 'donchian-4h@2026-12-07-v1',
    detector: 'stratA Donchian 20/10 + native 4H SMA200 + dual daily gate',
  }),
  Object.freeze({
    id: 'PULLBACK_TREND',
    key: 'pullback_trend',
    name: 'Pullback in trend',
    version: PULLBACK.version,
    detector: 'pullbackTrendStrat + dual daily gate',
  }),
  Object.freeze({
    id: 'FAILED_BREAKOUT_REVERSAL',
    key: 'failed_breakout_reversal',
    name: 'Failed breakout reversal',
    version: 'failed-breakout-reversal@683dd1b',
    detector: 'failedBreakoutStrat + dual daily gate + native 4H SMA200',
  }),
  Object.freeze({
    id: 'SQUEEZE_BREAKOUT',
    key: 'squeeze_breakout',
    name: 'Squeeze breakout',
    version: SQUEEZE.version,
    detector: 'squeezeBreakoutStrat (no daily gate)',
  }),
  Object.freeze({
    id: 'RANGE_FADE',
    key: 'range_fade',
    name: 'Range fade',
    version: RANGE_FADE.version,
    detector: 'rangeFadeStrat (no daily gate)',
  }),
]);
const SLEEVES = SLEEVE_LIST;
const SLEEVE_IDS = Object.freeze(SLEEVE_LIST.map((s) => s.id));
const SLEEVE_BY_ID = Object.freeze(Object.fromEntries(SLEEVE_LIST.map((s) => [s.id, s])));

const r2 = (v) => (Number.isFinite(v) ? +v.toFixed(2) : null);
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const mean = (xs) => (xs.length ? sum(xs) / xs.length : null);
const arr = (v) => (Array.isArray(v) ? v : []);
const deepClone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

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

function sleeveMeta(sleeveId) {
  const sleeve = SLEEVE_BY_ID[sleeveId];
  if (!sleeve) throw new Error(`unknown sleeve: ${sleeveId}`);
  return sleeve;
}

function accountPaths(outDir, sleeveId) {
  const sleeve = sleeveMeta(sleeveId);
  const dir = path.join(outDir, 'accounts', sleeve.key);
  return {
    dir,
    state: path.join(dir, 'state.json'),
    trades: path.join(dir, 'trades.jsonl'),
    fills: path.join(dir, 'fills.jsonl'),
    signals: path.join(dir, 'signals.jsonl'),
    blocked: path.join(dir, 'blocked_setups.jsonl'),
    runs: path.join(dir, 'runs.jsonl'),
  };
}

function labPaths(outDir) {
  return {
    start: path.join(outDir, 'start.json'),
    report: path.join(outDir, 'lab.json'),
    markdown: path.join(outDir, 'report.md'),
    runs: path.join(outDir, 'runs.jsonl'),
    barsDir: path.join(outDir, 'bars'),
    bars: {
      BTC_4h: path.join(outDir, 'bars', 'BTC_4h.jsonl'),
      BTC_1d: path.join(outDir, 'bars', 'BTC_1d.jsonl'),
      ETH_4h: path.join(outDir, 'bars', 'ETH_4h.jsonl'),
      ETH_1d: path.join(outDir, 'bars', 'ETH_1d.jsonl'),
    },
  };
}

function archiveStartInfo() {
  return {
    dir: 'data/strategy_lab/bars',
    files: {
      BTC_4h: 'data/strategy_lab/bars/BTC_4h.jsonl',
      BTC_1d: 'data/strategy_lab/bars/BTC_1d.jsonl',
      ETH_4h: 'data/strategy_lab/bars/ETH_4h.jsonl',
      ETH_1d: 'data/strategy_lab/bars/ETH_1d.jsonl',
    },
    rule: 'first-seen closed live bars (warmup + forward) kept only to make unattended replay deterministic after data/live rolls past 1,500 bars; never written before a successful fresh-feed replay and never a trading input by itself',
  };
}

function relativePath(outDir, file) {
  const root = path.join(ROOT);
  const rel = path.relative(root, file).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) return file.split(path.sep).join('/');
  return rel;
}

function makeStartRecord(registeredAt = iso(Date.now())) {
  const regMs = Date.parse(registeredAt);
  if (!Number.isFinite(regMs)) throw new Error(`invalid registration time: ${registeredAt}`);
  const firstDecisionMs = nextEligibleCloseAfter(regMs);
  const firstDecisionIso = iso(firstDecisionMs);
  const firstBarOpenIso = iso(firstDecisionMs - H4);
  const sleeves = {};
  for (const s of SLEEVE_LIST) {
    const base = `data/strategy_lab/accounts/${s.key}`;
    sleeves[s.id] = {
      key: s.key,
      version: s.version,
      detector: s.detector,
      role: `INDEPENDENT DIAGNOSTIC PAPER SLEEVE (${s.name}) - paper only; not production, not v4, not an allocation recommendation`,
      stateFile: `${base}/state.json`,
      tradeLog: `${base}/trades.jsonl`,
      fillLog: `${base}/fills.jsonl`,
      signalLog: `${base}/signals.jsonl`,
      blockedLog: `${base}/blocked_setups.jsonl`,
      runLog: `${base}/runs.jsonl`,
    };
  }
  return {
    schema: 1,
    experiment: 'Strategy Lab - five independent diagnostic paper sleeve accounts',
    status: 'REGISTERED_WAITING_FOR_FIRST_CLOSE',
    label: LABEL,
    paperOnly: true,
    diagnosticOnly: true,
    notLiveTrading: true,
    registeredAt: iso(regMs),
    preRegistration: PRE_REGISTRATION,
    startRule: `first closed 4H decision bar strictly after registration time ${iso(regMs)}`,
    firstEligibleDecisionClose: firstDecisionIso,
    firstEligibleBarOpen: firstBarOpenIso,
    startEquity: START_EQUITY,
    startState: 'five separate flat $10,000 diagnostic accounts; no shared positions, capital, chooser or ranking',
    universe: ['BTC', 'ETH'],
    timeframe: '4H',
    maxHoldBars: MAX_HOLD_BARS,
    costs: { ...FUT },
    sizing: {
      riskFrac: RISK_FRAC,
      maxPositions: MAX_POSITIONS,
      totalRiskCap: TOTAL_RISK_CAP,
      notionalCap: NOTIONAL_CAP,
      stopAtrMult: STOP_ATR_MULT,
      fillConvention: 'next_bar_open',
    },
    reviewCheckpoints: reviewCheckpointsFor(firstDecisionMs),
    blockedSetupRule: 'a fired sleeve setup on a symbol-bar where that sleeve account already holds that symbol (or a fill rejected by the portfolio) is logged separately as blocked with a hypothetical forward outcome; it is excluded from executable trades and account P&L',
    barArchive: archiveStartInfo(),
    sleeves,
    note: 'Diagnostic only. Five independent accounts are not a claim that all five sleeves should trade simultaneously or a combined portfolio. No live orders, no v3/v4 changes, no automatic promotion.',
  };
}

function readStart(outDir) {
  const { start: startFile } = labPaths(outDir);
  const s = readJson(startFile, null);
  if (!s) throw new Error(`missing start registration: ${startFile}; run --init before processing results`);
  const regMs = Date.parse(s.registeredAt);
  const closeMs = Date.parse(s.firstEligibleDecisionClose);
  const openMs = Date.parse(s.firstEligibleBarOpen);
  if (![regMs, closeMs, openMs].every(Number.isFinite)) {
    throw new Error(`start registration has invalid timestamps in ${startFile}`);
  }
  if (closeMs % H4 !== 0) {
    throw new Error(`start registration firstEligibleDecisionClose is not a 4H close boundary: ${s.firstEligibleDecisionClose}`);
  }
  if (openMs !== closeMs - H4) {
    throw new Error(`start registration firstEligibleBarOpen mismatch: expected ${iso(closeMs - H4)}`);
  }
  if (nextEligibleCloseAfter(regMs) !== closeMs) {
    throw new Error(`start registration is not the first 4H close after registration ${s.registeredAt}`);
  }
  if (!(regMs < closeMs)) {
    throw new Error(`start registration time ${s.registeredAt} is not before the first eligible close ${s.firstEligibleDecisionClose}`);
  }
  if (s.paperOnly !== true || s.diagnosticOnly !== true || s.notLiveTrading !== true) {
    throw new Error('start registration is not marked paper-only / diagnostic / not-live-trading');
  }
  if (s.startEquity !== START_EQUITY) {
    throw new Error(`start registration equity mismatch: ${s.startEquity} != ${START_EQUITY}`);
  }
  if (stable(s.costs) !== stable(FUT)) {
    throw new Error('start registration costs mismatch');
  }
  if (stable(s.universe) !== stable(['BTC', 'ETH']) || s.maxHoldBars !== MAX_HOLD_BARS) {
    throw new Error('start registration universe/maxHold mismatch');
  }
  if (stable(s.sizing) !== stable({
    riskFrac: RISK_FRAC,
    maxPositions: MAX_POSITIONS,
    totalRiskCap: TOTAL_RISK_CAP,
    notionalCap: NOTIONAL_CAP,
    stopAtrMult: STOP_ATR_MULT,
    fillConvention: 'next_bar_open',
  })) {
    throw new Error('start registration sizing mismatch');
  }
  const expectedCheckpoints = reviewCheckpointsFor(closeMs);
  if (!s.reviewCheckpoints
    || s.reviewCheckpoints.observation?.at !== expectedCheckpoints.observation.at
    || s.reviewCheckpoints.primary?.at !== expectedCheckpoints.primary.at
    || s.reviewCheckpoints.final?.at !== expectedCheckpoints.final.at) {
    throw new Error('start registration review checkpoints mismatch');
  }
  if (!s.barArchive || stable(s.barArchive.files) !== stable(archiveStartInfo().files)) {
    throw new Error('start registration bar archive map mismatch');
  }
  for (const sId of SLEEVE_IDS) {
    if (!s.sleeves || !s.sleeves[sId] || s.sleeves[sId].version !== SLEEVE_BY_ID[sId].version) {
      throw new Error(`start registration is missing or mismatches sleeve ${sId}`);
    }
  }
  return s;
}

function accountMeta(sleeveId, start) {
  const sleeve = sleeveMeta(sleeveId);
  const s = start.sleeves[sleeveId];
  return {
    schema: 1,
    accountId: sleeveId,
    sleeve: sleeveId,
    key: sleeve.key,
    accountKind: ACCOUNT_KIND,
    role: s.role,
    label: `STRATEGY LAB SLEEVE ${sleeveId} - DIAGNOSTIC PAPER ONLY - NOT LIVE TRADING`,
    paperOnly: true,
    diagnosticOnly: true,
    experimental: true,
    preRegistration: start.preRegistration,
    version: { strategy: sleeve.version, detector: sleeve.detector },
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

function sleeveSource(start) {
  return {
    dataSource: 'data/live/{SYM}_{4h,1d}_live.csv (closed bars only)',
    costs: { ...FUT },
    sizing: { ...start.sizing },
    note: 'Historical bars warm indicators only; observations/trades count only at/after firstEligibleDecisionClose. Blocked setups are hypothetical and excluded from account P&L.',
  };
}

function makeEmptyState(sleeveId, start, now = Date.now(), status = 'WAITING_FOR_START') {
  const nowIso = iso(now);
  const sleeve = sleeveMeta(sleeveId);
  return {
    ...accountMeta(sleeveId, start),
    start: {
      registeredAt: start.registeredAt,
      firstEligibleDecisionClose: start.firstEligibleDecisionClose,
      firstEligibleBarOpen: start.firstEligibleBarOpen,
      startEquity: start.startEquity,
      startState: start.startState,
      reviewCheckpoints: start.reviewCheckpoints,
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
    blockedSetups: [],
    execution: emptyExecution(start.startEquity),
    stats: {
      closed: 0,
      open: 0,
      pending: 0,
      signals: 0,
      executableSignals: 0,
      blockedSignals: 0,
      netPnlUsd: 0,
      maxDDPct: 0,
      sampleStatus: 'insufficient',
    },
    costs: { ...FUT },
    source: sleeveSource(start),
    lastMerge: null,
    sleeveInfo: { id: sleeve.id, key: sleeve.key, name: sleeve.name },
  };
}

function loadLabFeed(now) {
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

// --- First-seen closed-bar archive -----------------------------------------
//
// data/live holds a rolling ~1,500-bar window. Replaying a 12-month account
// from a window that keeps sliding would silently restart the account once the
// first forward close falls out of the window. The lab therefore keeps its own
// first-seen archive of closed bars (seeded with the warmup available on the
// first valid run and appended only with later closed bars). It is written
// only after the replay succeeds, and is used only for deterministic replay,
// never as an independent trading input.

function cleanBar(b) {
  return { t: +b.t, open: +b.open, high: +b.high, low: +b.low, close: +b.close };
}

function mergeBarSeries(archivedRows, liveRows) {
  const map = new Map();
  for (const raw of archivedRows) {
    const b = cleanBar(raw);
    if (!Number.isFinite(b.t)) continue;
    map.set(b.t, b);
  }
  let added = 0;
  let duplicates = 0;
  let conflicts = 0;
  for (const raw of liveRows) {
    const b = cleanBar(raw);
    if (!Number.isFinite(b.t)) continue;
    const prev = map.get(b.t);
    if (!prev) {
      map.set(b.t, b);
      added++;
    } else {
      duplicates++;
      if (stable(prev) !== stable(b)) conflicts++;
    }
  }
  const bars = [...map.values()].sort((a, b) => a.t - b.t);
  return { bars, added, duplicates, conflicts };
}

function planBarArchive(outDir, barsBySym, dailyBySym) {
  const p = labPaths(outDir);
  const existingAny = Object.values(p.bars).some((f) => fs.existsSync(f));
  const readRows = (file) => (fs.existsSync(file) ? readJsonl(file) : []);
  const stats = {
    dir: 'data/strategy_lab/bars',
    seeded: !existingAny,
    added: 0,
    duplicates: 0,
    conflicts: 0,
    series: {},
  };
  const merged = { barsBySym: {}, dailyBySym: {} };
  for (const sym of ['BTC', 'ETH']) {
    const h4 = mergeBarSeries(readRows(p.bars[`${sym}_4h`]), barsBySym[sym] || []);
    const d1 = mergeBarSeries(readRows(p.bars[`${sym}_1d`]), dailyBySym[sym] || []);
    merged.barsBySym[sym] = h4.bars;
    merged.dailyBySym[sym] = d1.bars;
    stats.added += h4.added + d1.added;
    stats.duplicates += h4.duplicates + d1.duplicates;
    stats.conflicts += h4.conflicts + d1.conflicts;
    stats.series[`${sym}_4h`] = { bars: h4.bars.length, added: h4.added, duplicates: h4.duplicates, conflicts: h4.conflicts };
    stats.series[`${sym}_1d`] = { bars: d1.bars.length, added: d1.added, duplicates: d1.duplicates, conflicts: d1.conflicts };
  }
  return { ...merged, stats };
}

function writeBarArchive(outDir, barsBySym, dailyBySym) {
  const p = labPaths(outDir);
  for (const sym of ['BTC', 'ETH']) {
    writeJsonl(p.bars[`${sym}_4h`], (barsBySym[sym] || []).map(cleanBar));
    writeJsonl(p.bars[`${sym}_1d`], (dailyBySym[sym] || []).map(cleanBar));
  }
}

// --- Frozen strategy builders (no rule changes) ----------------------------

function buildSleeveInner(sleeveId, bars, ind, gateAt) {
  switch (sleeveId) {
    case 'DONCHIAN_4H':
      return makeDonchianWithGate(bars, ind, gateAt);
    case 'PULLBACK_TREND':
      return pullbackTrendStrat(bars, ind, gateAt);
    case 'FAILED_BREAKOUT_REVERSAL':
      return failedBreakoutStrat(bars, ind, gateAt);
    case 'SQUEEZE_BREAKOUT':
      return squeezeBreakoutStrat(bars, ind);
    case 'RANGE_FADE':
      return rangeFadeStrat(bars, ind);
    default:
      throw new Error(`unknown sleeve: ${sleeveId}`);
  }
}

// Shadow wrapper for failed-breakout logging only: same frozen detector rules as
// failedBreakoutStrat, plus the captured frozen level needed to simulate the
// hypothetical exit. It never queues executable fills; the actual account uses
// failedBreakoutStrat above.
function makeFailedBreakoutShadow(bars, ind, gateAt) {
  const fired = new Set();
  let last = null;
  const nativeOk = (i, dir) => ind.sma200[i] !== null && (dir === 1 ? bars[i].close > ind.sma200[i] : bars[i].close < ind.sma200[i]);
  return {
    warmup: 24,
    entryDir(i) {
      last = null;
      const failed = failedBreakoutAt(bars, i, (t) => fired.has(t));
      if (!failed) return 0;
      const g = gateAt(bars[i].t);
      const allowed = !!(g && (failed.dir === 1 ? g.long : g.short)) && nativeOk(i, failed.dir);
      if (!allowed) return 0;
      fired.add(failed.brkT);
      last = failed;
      return failed.dir;
    },
    exitHit(i, pos) {
      if (!last) return false;
      return pos.dir === 1 ? bars[i].close < last.level : bars[i].close > last.level;
    },
    lastSetup: () => last,
  };
}

function makeShadowInner(sleeveId, bars, ind, gateAt) {
  if (sleeveId === 'FAILED_BREAKOUT_REVERSAL') {
    return makeFailedBreakoutShadow(bars, ind, gateAt);
  }
  return buildSleeveInner(sleeveId, bars, ind, gateAt);
}

function setupOf(strategy) {
  if (!strategy || typeof strategy.lastSetup !== 'function') return null;
  const s = strategy.lastSetup();
  return s ? deepClone(s) : null;
}

// Wrap one frozen sleeve for one symbol. Actual `entryDir` is called only when
// the account is flat; while a position is open, the separate shadow detector
// records what the sleeve would have fired as a blocked setup. Neither wrapper
// queues fills itself; runPortfolio remains the only execution engine.
function makeLabSleeveStrat({ sleeveId, sym, bars, ind, dailyBars }) {
  const gateAt = buildDailyGate(dailyBars);
  const actual = buildSleeveInner(sleeveId, bars, ind, gateAt);
  const shadow = makeShadowInner(sleeveId, bars, ind, gateAt);
  const observations = [];
  const byIndex = new Map();
  let lastDecision = null;

  // Frozen failedBreakoutStrat keeps its fired-breakout set private. Mirror
  // only the *actual* allowed fires (flat bars, same frozen helper and gate)
  // so executable signals can still carry diagnostic setup metadata. This
  // never feeds the execution engine; entries remain owned by `actual`.
  const actualFailedFired = new Set();
  function actualSetupAt(i, dir) {
    if (sleeveId !== 'FAILED_BREAKOUT_REVERSAL') {
      return setupOf(actual) || setupOf(shadow);
    }
    const failed = failedBreakoutAt(bars, i, (t) => actualFailedFired.has(t));
    if (!failed) return setupOf(shadow);
    const g = gateAt(bars[i].t);
    const allowed = !!(g && (failed.dir === 1 ? g.long : g.short))
      && ind.sma200[i] !== null
      && (failed.dir === 1 ? bars[i].close > ind.sma200[i] : bars[i].close < ind.sma200[i]);
    if (allowed && failed.dir === dir) {
      actualFailedFired.add(failed.brkT);
      return deepClone(failed);
    }
    return setupOf(shadow);
  }

  function observe(i, meta = {}) {
    if (byIndex.has(i)) return byIndex.get(i);
    const utcMs = bars[i].t + H4;
    const at = iso(utcMs);
    const held = meta.hasPosition === true;
    const rec = {
      key: `${sym}@${at}`,
      i,
      at,
      barOpenT: iso(bars[i].t),
      sym,
      utcDay: at.slice(0, 10),
      utcHour: new Date(utcMs).getUTCHours(),
      accountId: sleeveId,
      sleeve: sleeveId,
      dataStatus: 'OK',
      strategy: sleeveId,
      ownerStrategy: null,
      tradeOwner: null,
      entryEvaluated: false,
      entryResult: null,
      entryCheckStatus: held ? 'HELD_POSITION' : 'PENDING_EVALUATION',
      blockedBy: held ? 'POSITION' : null,
      shadow: held,
      atrAvailable: !!ind.atr[i],
      setupMeta: null,
    };
    if (held) {
      const sd = shadow.entryDir(i);
      rec.entryResult = sd === 1 ? 'LONG' : sd === -1 ? 'SHORT' : 'NO_SIGNAL';
      rec.entryCheckStatus = 'HELD_POSITION';
      rec.blockedBy = 'POSITION';
      rec.entryEvaluated = false;
      if (sd !== 0) {
        rec.entryDirection = sd;
        rec.hypothetical = true;
        rec.setupMeta = setupOf(shadow);
      }
    }
    observations.push(rec);
    byIndex.set(i, rec);
    lastDecision = rec;
    return rec;
  }

  const strat = {
    warmup: actual.warmup || 200,
    observe,
    entryDir(i) {
      const rec = byIndex.get(i) || observe(i, {});
      if (rec.entryEvaluated) {
        return rec.entryResult === 'LONG' ? 1 : rec.entryResult === 'SHORT' ? -1 : 0;
      }
      if (rec.blockedBy === 'POSITION' || rec.entryCheckStatus === 'HELD_POSITION') {
        return 0;
      }
      const d = actual.entryDir(i);
      // Keep the shadow duplicate state aligned on flat bars; its result is
      // diagnostic only (the actual frozen strategy remains authoritative for
      // executable entries).
      shadow.entryDir(i);
      rec.entryEvaluated = true;
      rec.entryResult = d === 1 ? 'LONG' : d === -1 ? 'SHORT' : 'NO_SIGNAL';
      rec.entryCheckStatus = 'EVALUATED';
      rec.blockedBy = null;
      if (d !== 0) {
        rec.entryDirection = d;
        rec.ownerStrategy = sleeveId;
        rec.tradeOwner = sleeveId;
        rec.fillsAt = rec.at;
        rec.setupMeta = actualSetupAt(i, d);
      }
      return d;
    },
    exitHit(i, pos) {
      return actual.exitHit(i, pos);
    },
    lastDecision: () => lastDecision,
    lastEntryStrategy: () => sleeveId,
  };
  strat.decisions = observations;
  strat.observations = observations;
  strat.sleeveId = sleeveId;
  return strat;
}

function runSleeveReplay(sleeveOrId, barsBySym, dailyBySym, { startMs = null, now = Date.now() } = {}) {
  const sleeve = typeof sleeveOrId === 'string' ? sleeveMeta(sleeveOrId) : sleeveOrId;
  if (!Number.isFinite(startMs)) throw new Error('runSleeveReplay requires startMs (first eligible bar open)');
  const firstDecisionMs = startMs + H4;
  const strategies = {};
  const res = runPortfolio(barsBySym, {
    allowShort: true,
    startMs,
    maxHoldBars: MAX_HOLD_BARS,
    ...FUT,
    makeStrat: (sym, bars, ind) => {
      const s = makeLabSleeveStrat({
        sleeveId: sleeve.id,
        sym,
        bars,
        ind,
        dailyBars: dailyBySym[sym],
      });
      strategies[sym] = s;
      return s;
    },
  });
  const observations = [];
  for (const sym of ['BTC', 'ETH']) {
    const strat = strategies[sym];
    for (const d of arr(strat && strat.observations)) {
      if (Date.parse(d.at) < firstDecisionMs) continue; // historical warmup only
      observations.push({ ...d, accountId: sleeve.id, sleeve: sleeve.id, key: `${sym}@${d.at}` });
    }
  }
  observations.sort((a, b) => (Date.parse(a.at) - Date.parse(b.at)) || String(a.sym).localeCompare(String(b.sym)));
  return { res, observations, strategies };
}

// --- Merge / attribution helpers -------------------------------------------

const DECISION_COMPARE_FIELDS = [
  'sym', 'at', 'utcDay', 'utcHour', 'dataStatus', 'strategy', 'entryResult',
  'entryCheckStatus', 'blockedBy', 'shadow', 'entryEvaluated', 'atrAvailable',
  'ownerStrategy', 'tradeOwner', 'entryDirection', 'hypothetical', 'setupMeta',
];

function stable(v) {
  return v === undefined ? 'null' : JSON.stringify(v);
}

function mergeDecisions(prior = [], incoming = [], nowIso = iso(Date.now()), accountId = null) {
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
      map.set(key, { ...d, key, ...(accountId ? { accountId } : {}), firstSeenAt: nowIso, lastSeenAt: nowIso, processedInRun: true });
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

function annotateTrade(rec, trade, accountId) {
  return {
    ...trade,
    accountId,
    sleeve: accountId,
    tradeId: `${trade.sym}@${trade.entryT}`,
    entryAt: iso(trade.entryT),
    exitAt: iso(trade.exitT),
    signalKey: `${trade.sym}@${iso(trade.entryT)}`,
    strategy: trade.strategy || rec && (rec.ownerStrategy || rec.strategy) || accountId,
    ownerStrategy: rec ? (rec.tradeOwner || rec.ownerStrategy || rec.strategy || accountId) : accountId,
    tradeOwner: rec ? (rec.tradeOwner || rec.ownerStrategy || rec.strategy || accountId) : accountId,
    outcome: trade.pnl > 0 ? 'WIN' : 'LOSS',
    executed: true,
  };
}

function buildTradeRecords(trades = [], observations = [], accountId = null) {
  const byKey = new Map(observations.map((d) => [d.key || `${d.sym}@${d.at}`, d]));
  return trades.map((t) => annotateTrade(byKey.get(`${t.sym}@${iso(t.entryT)}`), t, accountId));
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
      ...(accountId ? { accountId, sleeve: accountId } : {}),
      openedAt: iso(p.entryT),
      signalKey: `${p.sym}@${iso(p.entryT)}`,
      ownerStrategy: rec ? (rec.tradeOwner || rec.ownerStrategy || rec.strategy || accountId) : accountId,
      tradeOwner: p.strategy || accountId,
      executed: true,
    };
  });
}

function annotatePending(pending = [], accountId = null) {
  return pending.map((p) => {
    const decisionAt = iso(p.nextOpenT);
    return {
      ...p,
      ...(accountId ? { accountId, sleeve: accountId } : {}),
      signalAtDecision: iso(p.signalT + H4),
      nextOpenAt: decisionAt,
      signalKey: `${p.sym}@${iso(p.signalT + H4)}`,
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

function buildExecution({ res, closedTrades, openPositions, startEquity = START_EQUITY, startMs }) {
  if (!Number.isFinite(startMs)) throw new Error('buildExecution requires startMs (first eligible bar open)');
  const openUnreal = sum(openPositions.map((p) => p.unrealPnl || 0));
  const mtmEquity = res.finalEquity + openUnreal;
  let curve = arr(res.curve)
    .filter((p) => p.t >= startMs)
    .map((p) => ({ t: p.t, equity: p.eq }));
  if (!curve.length || curve[0].t > startMs) curve.unshift({ t: startMs, equity: startEquity });
  if (curve[0].t === startMs) curve[0].equity = startEquity;
  const maxDD = drawdown(curve.map((p) => ({ equity: p.equity }))) * 100;
  const ts = tradeStats(closedTrades);
  const realizedNet = res.finalEquity - startEquity;
  const mtmNet = mtmEquity - startEquity;
  const lastTradeAt = closedTrades.length ? iso(Math.max(...closedTrades.map((t) => t.exitT))) : null;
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
  return !!d && (d.entryResult === 'LONG' || d.entryResult === 'SHORT');
}

function isBlockedShadowSignal(d) {
  return isSignal(d) && d.blockedBy === 'POSITION';
}

function classifyObservations(decisions = []) {
  const out = {
    total: decisions.length,
    signals: 0,
    executableSignals: 0,
    blockedSignals: 0,
    heldNoSignal: 0,
    evaluatedNoSignal: 0,
    noData: 0,
    other: 0,
  };
  for (const d of decisions) {
    if (isSignal(d)) {
      out.signals++;
      if (isBlockedShadowSignal(d)) out.blockedSignals++;
      else out.executableSignals++;
      continue;
    }
    if (d.dataStatus && d.dataStatus !== 'OK') out.noData++;
    else if (d.blockedBy === 'POSITION' || d.entryCheckStatus === 'HELD_POSITION') out.heldNoSignal++;
    else if (d.entryCheckStatus === 'EVALUATED' && d.entryResult === 'NO_SIGNAL') out.evaluatedNoSignal++;
    else out.other++;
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

function earliestDecisionMs(decisions = []) {
  let min = null;
  for (const d of decisions) {
    const t = Date.parse(d && d.at);
    if (Number.isFinite(t) && (min === null || t < min)) min = t;
  }
  return min;
}

function fullUtcDaysFor(decisions = [], { startMs = null } = {}) {
  const resolvedStartMs = Number.isFinite(startMs) ? startMs : earliestDecisionMs(decisions);
  const forward = resolvedStartMs === null ? [] : decisions.filter((d) => Date.parse(d.at) >= resolvedStartMs);
  const bySymDay = { BTC: new Map(), ETH: new Map() };
  const observedDays = new Set();
  for (const d of forward) {
    if (!bySymDay[d.sym] || !d.utcDay) continue;
    observedDays.add(d.utcDay);
    if (!bySymDay[d.sym].has(d.utcDay)) bySymDay[d.sym].set(d.utcDay, new Map());
    bySymDay[d.sym].get(d.utcDay).set(d.utcHour, d);
  }
  const fullDays = [];
  for (const day of [...observedDays].sort()) {
    const b = bySymDay.BTC.get(day) || new Map();
    const e = bySymDay.ETH.get(day) || new Map();
    const complete = FULL_HOURS.every((h) => b.has(h) && e.has(h));
    const ok = complete && FULL_HOURS.every((h) => b.get(h).dataStatus === 'OK' && e.get(h).dataStatus === 'OK');
    if (ok) fullDays.push(day);
  }
  return { fullDays, observedDays };
}

function computeDayMetrics(decisions = [], { now = Date.now(), startMs = null, mode = 'all' } = {}) {
  const resolvedStartMs = Number.isFinite(startMs) ? startMs : earliestDecisionMs(decisions);
  const forward = resolvedStartMs === null ? [] : decisions.filter((d) => Date.parse(d.at) >= resolvedStartMs);
  const { fullDays, observedDays } = fullUtcDaysFor(forward, { startMs: resolvedStartMs });
  const startDay = dayStart(resolvedStartMs === null ? now : resolvedStartMs);
  const lastCompleteDay = dayStart(now) - DAY;
  const expectedFullDays = [];
  for (let t = startDay; t <= lastCompleteDay; t += DAY) expectedFullDays.push(dayKey(t));
  const fullSet = new Set(fullDays);
  const incompleteExpectedDays = expectedFullDays.filter((d) => !fullSet.has(d));
  const notYetCompleteDays = [...observedDays].filter((d) => !fullSet.has(d) && !incompleteExpectedDays.includes(d));

  const matches = (d) => {
    if (!isSignal(d)) return false;
    if (mode === 'executable') return !isBlockedShadowSignal(d);
    return true;
  };
  const signals = forward.filter(matches);
  const countBySymDay = new Map();
  for (const d of signals) {
    const k = `${d.sym}|${d.utcDay}`;
    countBySymDay.set(k, (countBySymDay.get(k) || 0) + 1);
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
    mode,
    fullUtcDays: nDays,
    firstFullDay: fullDays[0] || null,
    lastFullDay: fullDays[nDays - 1] || null,
    expectedFullDaysToDate: expectedFullDays.length,
    incompleteExpectedDays,
    notYetCompleteDays,
    daysWithAnySignal: unionDays,
    daySignalRatePct: rate === null ? null : r2(rate),
    daySignalRateWilson95: wilson(unionDays, nDays),
    perSymbol: { BTC: perSym('BTC'), ETH: perSym('ETH') },
    bothSymbolsSameDay: bothDays,
    bothSymbolsSameDayRatePct: nDays ? r2((bothDays / nDays) * 100) : null,
    fullDaySignalEvents,
    totalSignalEvents: signals.length,
    longestDryDays: longestDry,
    dryWindow,
  };
}

// --- Hypothetical blocked-setup simulation --------------------------------

function slipPrice(raw, isBuy) {
  return raw * (1 + (isBuy ? FUT.slipSide : -FUT.slipSide));
}

function makeSimExitHit(sleeveId, bars, ind, setupMeta) {
  const passGate = () => ({ long: true, short: true });
  switch (sleeveId) {
    case 'DONCHIAN_4H':
      return makeDonchianWithGate(bars, ind, passGate).exitHit;
    case 'PULLBACK_TREND':
      return pullbackTrendStrat(bars, ind, passGate).exitHit;
    case 'SQUEEZE_BREAKOUT':
      return squeezeBreakoutStrat(bars, ind).exitHit;
    case 'RANGE_FADE':
      return rangeFadeStrat(bars, ind).exitHit;
    case 'FAILED_BREAKOUT_REVERSAL': {
      const level = setupMeta && Number.isFinite(setupMeta.level) ? setupMeta.level : null;
      if (level === null) return () => false;
      return (k, pos) => (pos.dir === 1 ? bars[k].close < level : bars[k].close > level);
    }
    default:
      return () => false;
  }
}

// Simulate one hypothetical blocked setup with the exact account fill/cost
// conventions. Returns a clearly-labelled hypothetical outcome; never mutates
// account state or trades.
function simulateHypotheticalTrade({
  sleeveId,
  sym,
  bars,
  ind,
  exitHit = null,
  rec,
  equityBefore = START_EQUITY,
  setupMeta = null,
}) {
  const i = rec && Number.isFinite(rec.i) ? rec.i : null;
  const dir = rec && Number.isFinite(rec.entryDirection)
    ? rec.entryDirection
    : rec && rec.entryResult === 'LONG' ? 1 : rec && rec.entryResult === 'SHORT' ? -1 : 0;
  const base = {
    hypothetical: true,
    diagnosticOnly: true,
    excludedFromAccountPnl: true,
    sleeve: sleeveId,
    sym: rec ? rec.sym : sym,
    signalAt: rec ? rec.at : null,
    direction: dir === 1 ? 'LONG' : dir === -1 ? 'SHORT' : null,
    note: 'Hypothetical only: same frozen rules/costs from the next open, never executed and excluded from account P&L.',
  };
  if (!bars || i === null || i < 0 || i >= bars.length || dir === 0) {
    return { ...base, status: 'UNRESOLVED', reason: 'INVALID_SETUP' };
  }
  if (i + 1 >= bars.length) {
    return { ...base, status: 'PENDING_NEXT_OPEN', reason: 'NO_NEXT_BAR_YET' };
  }
  const atr = ind && ind.atr ? ind.atr[i] : null;
  if (!(atr > 0)) {
    return { ...base, status: 'UNRESOLVED', reason: 'NO_ATR' };
  }
  const entryBar = i + 1;
  const rawEntry = bars[entryBar].open;
  const entryFill = slipPrice(rawEntry, dir === 1);
  const stopDist = STOP_ATR_MULT * atr;
  const stop = dir === 1 ? entryFill - stopDist : entryFill + stopDist;
  const riskBudget = equityBefore * RISK_FRAC;
  let qty = riskBudget / stopDist;
  qty = Math.min(qty, (equityBefore * NOTIONAL_CAP) / entryFill);
  if (!(qty > 0) || !Number.isFinite(qty)) {
    return { ...base, status: 'UNRESOLVED', reason: 'ZERO_QTY' };
  }
  const pos = { dir, entryFill, stop, stopDist };
  let mfeR = 0;
  let maeR = 0;

  function updateExcursion(bar) {
    const best = dir === 1 ? (bar.high - entryFill) / stopDist : (entryFill - bar.low) / stopDist;
    const worst = dir === 1 ? (bar.low - entryFill) / stopDist : (entryFill - bar.high) / stopDist;
    if (best > mfeR) mfeR = best;
    if (worst < maeR) maeR = worst;
  }

  function closedOutcome(exitBar, rawExit, reason) {
    const exitFill = slipPrice(rawExit, dir === -1);
    const gross = qty * (exitFill - entryFill) * dir;
    const fees = FUT.feeSide * qty * (entryFill + exitFill);
    const days = (bars[exitBar].t - bars[entryBar].t) / DAY;
    const funding = FUT.fundingDay * days * qty * entryFill;
    const pnl = gross - fees - funding;
    const riskUsd = qty * stopDist;
    return {
      ...base,
      status: 'CLOSED',
      entryAt: iso(bars[entryBar].t),
      entryFill,
      stop,
      qty,
      riskUsd: r2(riskUsd),
      equityBefore: r2(equityBefore),
      exitAt: iso(bars[exitBar].t),
      exitFill,
      exitReason: reason,
      barsHeld: exitBar - entryBar,
      holdHours: (bars[exitBar].t - bars[entryBar].t) / 36e5,
      gross: r2(gross),
      fees: r2(fees),
      funding: r2(funding),
      pnlUsd: r2(pnl),
      rMultiple: r2(riskUsd > 0 ? pnl / riskUsd : 0),
      outcome: pnl > 0 ? 'WIN' : 'LOSS',
      mfeR: r2(mfeR),
      maeR: r2(maeR),
    };
  }

  for (let k = entryBar; k < bars.length; k++) {
    const b = bars[k];
    updateExcursion(b);
    if (dir === 1 ? b.low <= stop : b.high >= stop) {
      const raw = dir === 1 ? Math.min(b.open, stop) : Math.max(b.open, stop);
      return closedOutcome(k, raw, 'STOP');
    }
    const stratExit = typeof exitHit === 'function' ? !!exitHit(k, pos) : false;
    const maxHold = k - entryBar >= MAX_HOLD_BARS;
    if (stratExit || maxHold) {
      const reason = stratExit ? 'SIGNAL' : 'MAXHOLD';
      if (k + 1 >= bars.length) {
        const mark = bars[k].close;
        const unreal = qty * (mark - entryFill) * dir;
        const riskUsd = qty * stopDist;
        return {
          ...base,
          status: 'PENDING_EXIT',
          pendingExitReason: reason,
          entryAt: iso(bars[entryBar].t),
          entryFill,
          stop,
          qty,
          riskUsd: r2(riskUsd),
          equityBefore: r2(equityBefore),
          mark,
          markAt: iso(bars[k].t),
          mtmPnlUsd: r2(unreal),
          mtmR: r2(riskUsd > 0 ? unreal / riskUsd : 0),
          mfeR: r2(mfeR),
          maeR: r2(maeR),
        };
      }
      return closedOutcome(k + 1, bars[k + 1].open, reason);
    }
  }
  const lastIdx = bars.length - 1;
  const last = bars[lastIdx];
  const mark = last.close;
  const unreal = qty * (mark - entryFill) * dir;
  const riskUsd = qty * stopDist;
  return {
    ...base,
    status: 'OPEN',
    entryAt: iso(bars[entryBar].t),
    entryFill,
    stop,
    qty,
    riskUsd: r2(riskUsd),
    equityBefore: r2(equityBefore),
    mark,
    markAt: iso(last.t),
    barsHeld: lastIdx - entryBar,
    mtmPnlUsd: r2(unreal),
    mtmR: r2(riskUsd > 0 ? unreal / riskUsd : 0),
    mfeR: r2(mfeR),
    maeR: r2(maeR),
  };
}

// Same sizing basis as runPortfolio: realized account equity available at the
// start of the fill bar (exits at that same open are not counted yet).
function realizedEquityBefore(closedTrades, entryOpenT, startEquity = START_EQUITY) {
  let eq = startEquity;
  for (const t of closedTrades) {
    if (Number.isFinite(t.exitT) && t.exitT < entryOpenT) eq += t.pnl;
  }
  return eq;
}

function indexByClose(bars, atIso) {
  const openT = Date.parse(atIso) - H4;
  if (!Number.isFinite(openT)) return -1;
  let lo = 0;
  let hi = bars.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t === openT) return mid;
    if (bars[mid].t < openT) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

function computeIndicators(barsBySym) {
  const out = {};
  for (const sym of ['BTC', 'ETH']) {
    const bars = barsBySym[sym] || [];
    const closes = bars.map((b) => b.close);
    out[sym] = {
      sma20: smaArr(closes, 20),
      sma50: smaArr(closes, 50),
      sma200: smaArr(closes, 200),
      atr: atrArr(bars, 14),
    };
  }
  return out;
}

function computeBlockedSetups({
  sleeve,
  decisions = [],
  closedTrades = [],
  openPositions = [],
  pending = [],
  barsBySym,
  indBySym,
  priorBlocked = [],
  startEquity = START_EQUITY,
}) {
  const filledKeys = new Set([
    ...closedTrades.map((t) => t.signalKey),
    ...openPositions.map((p) => p.signalKey),
    ...pending.map((p) => p.signalKey),
  ]);
  const priorByKey = new Map(arr(priorBlocked).map((b) => [b.setupId || b.key, b]));
  const exitCache = {};
  const setupExit = (sym, rec) => {
    const bars = barsBySym[sym] || [];
    const ind = indBySym[sym];
    if (sleeve.id !== 'FAILED_BREAKOUT_REVERSAL') {
      if (!exitCache[sym]) exitCache[sym] = makeSimExitHit(sleeve.id, bars, ind, null);
      return exitCache[sym];
    }
    return makeSimExitHit(sleeve.id, bars, ind, rec.setupMeta || null);
  };
  const out = [];
  for (const d of decisions) {
    if (!isSignal(d)) continue;
    let blockedBy = null;
    if (d.blockedBy === 'POSITION') blockedBy = 'POSITION';
    else if (!filledKeys.has(d.key) && d.atrAvailable) blockedBy = 'PORTFOLIO';
    if (!blockedBy) continue;
    const bars = barsBySym[d.sym];
    const ind = indBySym[d.sym];
    // Resolve the bar by its decision-close timestamp rather than trusting a
    // stored array index, so a longer archive can never misalign old setups.
    const idx = bars ? indexByClose(bars, d.at) : -1;
    if (!bars || !ind || idx < 0) {
      const prior = priorByKey.get(d.key);
      if (prior) {
        out.push(prior);
        continue;
      }
      out.push({
        setupId: d.key,
        key: d.key,
        accountId: sleeve.id,
        sleeve: sleeve.id,
        sym: d.sym,
        at: d.at,
        utcDay: d.utcDay,
        utcHour: d.utcHour,
        direction: d.entryDirection === 1 ? 'LONG' : d.entryDirection === -1 ? 'SHORT' : (d.entryResult || null),
        entryResult: d.entryResult,
        blockedBy,
        entryCheckStatus: d.entryCheckStatus || null,
        shadowEvaluated: d.shadow === true,
        executed: false,
        diagnosticOnly: true,
        note: 'Hypothetical blocked eligible setup; not executed and excluded from account fills, trades and P&L.',
        setupMeta: d.setupMeta || null,
        hypotheticalOutcome: {
          hypothetical: true,
          diagnosticOnly: true,
          excludedFromAccountPnl: true,
          sleeve: sleeve.id,
          sym: d.sym,
          signalAt: d.at,
          direction: d.entryDirection === 1 ? 'LONG' : d.entryDirection === -1 ? 'SHORT' : null,
          status: 'UNRESOLVED',
          reason: 'BAR_NOT_ARCHIVED',
          note: 'Hypothetical only: source bar is not in the lab bar archive.',
        },
      });
      continue;
    }
    const rec = { ...d, i: idx };
    const entryOpenT = idx + 1 < bars.length ? bars[idx + 1].t : bars[idx].t + H4;
    const equityBefore = realizedEquityBefore(closedTrades, entryOpenT, startEquity);
    const outcome = simulateHypotheticalTrade({
      sleeveId: sleeve.id,
      sym: d.sym,
      bars,
      ind,
      exitHit: setupExit(d.sym, rec),
      rec,
      equityBefore,
      setupMeta: d.setupMeta || null,
    });
    out.push({
      setupId: d.key,
      key: d.key,
      accountId: sleeve.id,
      sleeve: sleeve.id,
      sym: d.sym,
      at: d.at,
      utcDay: d.utcDay,
      utcHour: d.utcHour,
      direction: d.entryDirection === 1 ? 'LONG' : d.entryDirection === -1 ? 'SHORT' : (d.entryResult || null),
      entryResult: d.entryResult,
      blockedBy,
      entryCheckStatus: d.entryCheckStatus || null,
      shadowEvaluated: d.shadow === true,
      executed: false,
      diagnosticOnly: true,
      note: 'Hypothetical blocked eligible setup; not executed and excluded from account fills, trades and P&L.',
      setupMeta: d.setupMeta || null,
      hypotheticalOutcome: outcome,
    });
  }
  out.sort((a, b) => (Date.parse(a.at) - Date.parse(b.at)) || String(a.sym).localeCompare(String(b.sym)));
  return out;
}

function buildSignalsLog({ decisions = [], closedTrades = [], openPositions = [], pending = [], blockedSetups = [], accountId }) {
  const closedByKey = new Map(closedTrades.map((t) => [t.signalKey, t]));
  const openByKey = new Map(openPositions.map((p) => [p.signalKey, p]));
  const pendingByKey = new Map(pending.map((p) => [p.signalKey, p]));
  const blockedByKey = new Map(blockedSetups.map((b) => [b.key, b]));
  const rows = [];
  for (const d of decisions) {
    if (!isSignal(d)) continue;
    const closed = closedByKey.get(d.key) || null;
    const open = openByKey.get(d.key) || null;
    const pend = pendingByKey.get(d.key) || null;
    const blocked = blockedByKey.get(d.key) || null;
    let fillStatus = 'UNFILLED';
    let blockedBy = null;
    let outcomeStatus = null;
    let outcomeR = null;
    let outcomePnlUsd = null;
    let exitReason = null;
    if (blocked) {
      fillStatus = blocked.blockedBy === 'POSITION' ? 'BLOCKED_POSITION' : 'BLOCKED_PORTFOLIO';
      blockedBy = blocked.blockedBy;
      outcomeStatus = blocked.hypotheticalOutcome.status;
      const h = blocked.hypotheticalOutcome;
      if (Number.isFinite(h.rMultiple)) outcomeR = h.rMultiple;
      else if (Number.isFinite(h.mtmR)) outcomeR = h.mtmR;
      if (Number.isFinite(h.pnlUsd)) outcomePnlUsd = h.pnlUsd;
      else if (Number.isFinite(h.mtmPnlUsd)) outcomePnlUsd = h.mtmPnlUsd;
      exitReason = h.exitReason || h.pendingExitReason || null;
    } else if (closed) {
      fillStatus = 'FILLED_CLOSED';
      outcomeStatus = 'CLOSED';
      outcomeR = r2(closed.rMultipleActual);
      outcomePnlUsd = r2(closed.pnl);
      exitReason = closed.reason;
    } else if (open) {
      fillStatus = 'FILLED_OPEN';
      outcomeStatus = 'OPEN';
      outcomeR = r2(open.unrealR);
      outcomePnlUsd = r2(open.unrealPnl);
    } else if (pend) {
      fillStatus = 'PENDING_NEXT_OPEN';
      outcomeStatus = 'PENDING_NEXT_OPEN';
    } else if (!d.atrAvailable) {
      fillStatus = 'UNFILLED_NO_ATR';
      outcomeStatus = 'UNFILLED_NO_ATR';
    } else {
      fillStatus = 'UNFILLED_PORTFOLIO';
      outcomeStatus = 'UNFILLED_PORTFOLIO';
    }
    rows.push({
      signalId: d.key,
      key: d.key,
      accountId,
      sleeve: accountId,
      sym: d.sym,
      at: d.at,
      barOpenT: d.barOpenT || null,
      utcDay: d.utcDay || null,
      utcHour: d.utcHour || null,
      strategy: accountId,
      direction: d.entryResult,
      entryDirection: d.entryDirection === 1 ? 1 : d.entryDirection === -1 ? -1 : (d.entryResult === 'LONG' ? 1 : -1),
      source: d.blockedBy === 'POSITION' ? 'SHADOW_BLOCKED' : 'ACTUAL_DETECTOR',
      shadowEvaluated: d.shadow === true,
      executableAtDetection: d.blockedBy !== 'POSITION',
      blockedBy,
      fillStatus,
      outcomeStatus,
      outcomeR: Number.isFinite(outcomeR) ? outcomeR : null,
      outcomePnlUsd: Number.isFinite(outcomePnlUsd) ? outcomePnlUsd : null,
      exitReason: exitReason || null,
      tradeId: closed ? closed.tradeId : null,
      signalKey: d.key,
      hypothetical: !!blocked,
      note: blocked
        ? 'Blocked setup: outcome is hypothetical only and excluded from executable trades/account P&L.'
        : 'Executable sleeve signal.',
    });
  }
  rows.sort((a, b) => (Date.parse(a.at) - Date.parse(b.at)) || String(a.sym).localeCompare(String(b.sym)));
  return rows;
}

function buildFillsLog({ closedTrades = [], openPositions = [], accountId }) {
  const rows = [];
  const fillRow = (tradeLike, kind, at, price, feeUsd, fundingUsd, reason) => {
    const dir = tradeLike.dir;
    const sym = tradeLike.sym;
    const entryT = tradeLike.entryT;
    const tradeKey = `${sym}@${entryT}`;
    return {
      fillId: `${tradeKey}:${kind}`,
      accountId,
      sleeve: accountId,
      sym,
      side: dir === 1 ? 'LONG' : 'SHORT',
      kind,
      at: iso(at),
      price: r2(price),
      qty: tradeLike.qty,
      feeUsd: r2(feeUsd),
      fundingUsd: r2(fundingUsd || 0),
      signalKey: `${sym}@${iso(entryT)}`,
      tradeKey,
      strategy: tradeLike.strategy || accountId,
      reason: reason || null,
    };
  };
  for (const t of closedTrades) {
    const entryFee = FUT.feeSide * t.qty * t.entryFill;
    const exitFee = FUT.feeSide * t.qty * t.exitFill;
    rows.push(fillRow(t, 'ENTRY', t.entryT, t.entryFill, entryFee, 0, 'ENTRY'));
    rows.push(fillRow(t, 'EXIT', t.exitT, t.exitFill, exitFee, t.funding || 0, t.reason || 'EXIT'));
  }
  for (const p of openPositions) {
    const entryFee = FUT.feeSide * p.qty * p.entryFill;
    rows.push(fillRow(p, 'ENTRY', p.entryT, p.entryFill, entryFee, 0, 'ENTRY_OPEN'));
  }
  rows.sort((a, b) => (Date.parse(a.at) - Date.parse(b.at)) || String(a.fillId).localeCompare(String(b.fillId)));
  return rows;
}

function blockedOutcomeSummary(blockedSetups = []) {
  const closed = blockedSetups.filter((b) => b.hypotheticalOutcome && b.hypotheticalOutcome.status === 'CLOSED');
  const rs = closed.map((b) => b.hypotheticalOutcome.rMultiple).filter(Number.isFinite);
  const pnls = closed.map((b) => b.hypotheticalOutcome.pnlUsd).filter(Number.isFinite);
  const countStatus = (status) => blockedSetups.filter((b) => b.hypotheticalOutcome && b.hypotheticalOutcome.status === status).length;
  const wins = closed.filter((b) => b.hypotheticalOutcome.pnlUsd > 0).length;
  return {
    total: blockedSetups.length,
    positionBlocked: blockedSetups.filter((b) => b.blockedBy === 'POSITION').length,
    portfolioBlocked: blockedSetups.filter((b) => b.blockedBy === 'PORTFOLIO').length,
    closed: closed.length,
    open: countStatus('OPEN'),
    pendingExit: countStatus('PENDING_EXIT'),
    pendingNextOpen: countStatus('PENDING_NEXT_OPEN'),
    unresolved: countStatus('UNRESOLVED'),
    closedWins: wins,
    closedWinRatePct: closed.length ? r2((wins / closed.length) * 100) : null,
    closedExpectancyR: rs.length ? r2(mean(rs)) : null,
    closedTotalR: rs.length ? r2(sum(rs)) : 0,
    closedTotalPnlUsd: pnls.length ? r2(sum(pnls)) : 0,
    hypotheticalOnly: true,
    note: 'Hypothetical outcomes of blocked setups; excluded from executable account execution and P&L.',
  };
}

function summarizeAccount(sleeveId, state, { now = Date.now(), runEvents = [] } = {}) {
  const sleeve = sleeveMeta(sleeveId);
  const decisions = arr(state.decisions);
  const closed = arr(state.closedTrades);
  const open = arr(state.openPositions);
  const pending = arr(state.pending);
  const blocked = arr(state.blockedSetups);
  const obs = classifyObservations(decisions);
  const startMs = state.start && Number.isFinite(Date.parse(state.start.firstEligibleDecisionClose))
    ? Date.parse(state.start.firstEligibleDecisionClose)
    : null;
  const dayAll = computeDayMetrics(decisions, { now, startMs, mode: 'all' });
  const dayExec = computeDayMetrics(decisions, { now, startMs, mode: 'executable' });
  const signals = decisions.filter(isSignal);
  const executableSignals = signals.filter((d) => !isBlockedShadowSignal(d));
  const blockedSignals = signals.filter(isBlockedShadowSignal);
  const fills = buildFillsLog({ closedTrades: closed, openPositions: open, accountId: sleeveId });
  const globalDataFailures = runEvents.filter((r) => r.dataFailure === true).length;
  const globalFailedRuns = runEvents.filter((r) => r.failedRun === true || r.status === 'FAILED').length;
  const ts = tradeStats(closed);
  const base = `data/strategy_lab/accounts/${sleeve.key}`;
  return {
    accountId: sleeveId,
    sleeve: sleeveId,
    name: sleeve.name,
    key: sleeve.key,
    role: state.role,
    label: state.label,
    version: state.version,
    stateFile: `${base}/state.json`,
    tradeLog: `${base}/trades.jsonl`,
    fillLog: `${base}/fills.jsonl`,
    signalLog: `${base}/signals.jsonl`,
    blockedLog: `${base}/blocked_setups.jsonl`,
    runLog: `${base}/runs.jsonl`,
    lastStatus: state.lastStatus,
    lastGoodAt: state.lastGoodAt || null,
    lastAttemptAt: state.lastAttemptAt || null,
    processedCloses: state.processedCloses || {},
    observations: obs,
    observationsBreakdown: obs,
    signalsTotal: signals.length,
    executableSignals: executableSignals.length,
    blockedSignals: blockedSignals.length,
    fillsTotal: closed.length + open.length,
    fillEventsTotal: fills.length,
    closedTrades: closed.length,
    openPositions: open.length,
    pendingEntries: pending.length,
    unfilledSignals: signals.filter((d) => !isBlockedShadowSignal(d) && !closed.some((t) => t.signalKey === d.key)
      && !open.some((p) => p.signalKey === d.key) && !pending.some((p) => p.signalKey === d.key)).length,
    wins: ts.wins,
    losses: ts.losses,
    winRatePct: ts.winRatePct,
    totalClosedR: ts.totalR,
    expectancyR: ts.expectancyR,
    profitFactor: ts.profitFactor,
    execution: state.execution,
    dayMetrics: dayExec,
    firedDayMetrics: dayAll,
    blockedSetups: blockedOutcomeSummary(blocked),
    blockedSetupsTotal: blocked.length,
    tradesByStrategy: { [sleeveId]: tradeStats(closed) },
    dataFailureRuns: globalDataFailures,
    failedRuns: globalFailedRuns,
    openUnrealizedPnlUsd: r2(sum(open.map((p) => p.unrealPnl || 0))),
    open: open.map((p) => ({
      sym: p.sym,
      side: p.dir === 1 ? 'LONG' : 'SHORT',
      strategy: p.strategy || sleeveId,
      openedAt: p.openedAt || iso(p.entryT),
      entry: r2(p.entryFill),
      stop: r2(p.stop),
      mark: r2(p.mark),
      unrealPnlUsd: r2(p.unrealPnl),
      unrealR: r2(p.unrealR),
      signalKey: p.signalKey,
    })),
    pending: pending.map((p) => ({
      sym: p.sym,
      side: p.dir === 1 ? 'LONG' : 'SHORT',
      signalAt: p.signalAtDecision || p.signalKey,
      nextOpenAt: p.nextOpenAt,
      signalKey: p.signalKey,
    })),
  };
}

function unionCoverage(states, { now = Date.now(), startMs = null } = {}) {
  const perSleeveFull = SLEEVE_IDS.map((id) => new Set(fullUtcDaysFor(arr(states[id] && states[id].decisions), { startMs }).fullDays));
  const first = perSleeveFull[0] || new Set();
  const commonFullDays = [...first].filter((d) => perSleeveFull.every((s) => s.has(d))).sort();
  const allDays = new Set();
  const execDays = new Set();
  for (const id of SLEEVE_IDS) {
    for (const d of arr(states[id] && states[id].decisions)) {
      if (!isSignal(d) || !d.utcDay) continue;
      allDays.add(d.utcDay);
      if (!isBlockedShadowSignal(d)) execDays.add(d.utcDay);
    }
  }
  const full = new Set(commonFullDays);
  const countOnFull = (set) => commonFullDays.filter((d) => set.has(d)).length;
  const allN = countOnFull(allDays);
  const execN = countOnFull(execDays);
  return {
    commonFullUtcDays: commonFullDays.length,
    anyFiredSignalDays: allN,
    anyFiredSignalDayRatePct: commonFullDays.length ? r2((allN / commonFullDays.length) * 100) : null,
    anyExecutableSignalDays: execN,
    anyExecutableSignalDayRatePct: commonFullDays.length ? r2((execN / commonFullDays.length) * 100) : null,
    hypotheticalOnly: true,
    note: 'Diagnostic union across independent sleeve accounts only; not a combined portfolio, allocation recommendation, or claim that all five sleeves should trade simultaneously.',
  };
}

function buildLabReport({
  start,
  states,
  runEvents = [],
  now = Date.now(),
  status = 'OK',
  currentRun = null,
}) {
  const accounts = {};
  for (const s of SLEEVE_LIST) accounts[s.id] = summarizeAccount(s.id, states[s.id], { now, runEvents });
  const statusCounts = {};
  for (const r of runEvents) {
    const s = r.status || 'UNKNOWN';
    statusCounts[s] = (statusCounts[s] || 0) + 1;
  }
  const dataFailureRuns = runEvents.filter((r) => r.dataFailure === true).length;
  const failedRuns = runEvents.filter((r) => r.failedRun === true || r.status === 'FAILED').length;
  const lastDataFailure = [...runEvents].reverse().find((r) => r.dataFailure === true) || null;
  const lastFailedRun = [...runEvents].reverse().find((r) => r.failedRun === true || r.status === 'FAILED') || null;
  const incompleteExpectedDays = {};
  for (const s of SLEEVE_LIST) incompleteExpectedDays[s.id] = accounts[s.id].dayMetrics.incompleteExpectedDays;
  const sleevesWithSignals = SLEEVE_IDS.filter((id) => accounts[id].signalsTotal > 0);
  const sleevesWithClosedTrades = SLEEVE_IDS.filter((id) => accounts[id].closedTrades > 0);
  return {
    schema: 1,
    label: LABEL,
    experiment: start.experiment,
    paperOnly: true,
    diagnosticOnly: true,
    notLiveTrading: true,
    generatedAt: iso(now),
    status,
    start,
    preRegistration: start.preRegistration,
    firstEligibleDecisionClose: start.firstEligibleDecisionClose,
    firstEligibleBarOpen: start.firstEligibleBarOpen,
    reviewCheckpoints: start.reviewCheckpoints,
    currentRun,
    accounts,
    summary: {
      sleeves: SLEEVE_IDS.length,
      sleevesWithSignals,
      sleevesWithClosedTrades,
      totalFiredSignalsAcrossAccounts: sum(SLEEVE_IDS.map((id) => accounts[id].signalsTotal)),
      totalExecutableSignalsAcrossAccounts: sum(SLEEVE_IDS.map((id) => accounts[id].executableSignals)),
      totalBlockedSignalsAcrossAccounts: sum(SLEEVE_IDS.map((id) => accounts[id].blockedSignals)),
      totalClosedTradesAcrossAccounts: sum(SLEEVE_IDS.map((id) => accounts[id].closedTrades)),
      totalOpenPositionsAcrossAccounts: sum(SLEEVE_IDS.map((id) => accounts[id].openPositions)),
      totalBlockedSetupsAcrossAccounts: sum(SLEEVE_IDS.map((id) => accounts[id].blockedSetupsTotal)),
      unionCoverage: unionCoverage(states, { now, startMs: Date.parse(start.firstEligibleDecisionClose) }),
      note: 'Accounts are separate diagnostics; do not sum their P&L as a single portfolio or read simultaneous signals as an allocation recommendation. No automatic promotion or retuning.',
    },
    dataQuality: {
      runEvents: runEvents.length,
      statusCounts,
      dataFailureRuns,
      failedRuns,
      nonMarketRuns: dataFailureRuns + failedRuns,
      lastDataFailure,
      lastFailedRun,
      incompleteExpectedDays,
      note: 'Stale/missed-data runs and failed runs are tracked separately from genuine NO_SIGNAL / NO_TRADE observations and do not advance decisions. Day-rate, dry-spell and union metrics use only complete UTC days with OK data for both symbols.',
    },
    note: 'Diagnostic paper-only lab. Read only at frozen checkpoints; early samples are not proof of an edge and no sleeve is recommended for live trading.',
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
  const rows = SLEEVE_LIST.map((s) => {
    const x = a[s.id];
    const e = x.execution || {};
    return `| ${s.id} | ${x.lastStatus} | ${x.signalsTotal} (${x.executableSignals}/${x.blockedSignals}) | ${x.closedTrades}/${x.openPositions}/${x.pendingEntries} | ${fmtPct(x.winRatePct)} | ${x.expectancyR ?? '—'} | ${fmtUsd(e.netRealizedPnlUsd)} | ${fmtPct(e.maxDrawdownPct)} | ${e.sampleStatus || '—'} |`;
  });
  const blockedRows = SLEEVE_LIST.map((s) => {
    const b = a[s.id].blockedSetups;
    return `| ${s.id} | ${b.total} | ${b.closed} | ${b.open + b.pendingExit} | ${fmtPct(b.closedWinRatePct)} | ${b.closedExpectancyR ?? '—'} | ${b.closedTotalR} | ${fmtUsd(b.closedTotalPnlUsd)} |`;
  });
  const lines = [
    '# Strategy Lab — five independent paper sleeve accounts (diagnostic only)',
    '',
    `Status: **${r.status}**`,
    `Label: ${r.label}`,
    `Generated: ${r.generatedAt}`,
    `Pre-registration: \`${r.preRegistration}\``,
    `First eligible prospective decision close: **${r.firstEligibleDecisionClose}** (bar open ${r.firstEligibleBarOpen})`,
    `Five separate accounts start flat at $${r.start.startEquity}.`,
    `Review checkpoints — observation: **${r.reviewCheckpoints.observation.at}**; primary: **${r.reviewCheckpoints.primary.at}**; final: **${r.reviewCheckpoints.final.at}**.`,
    '',
    '> Paper only, diagnostic only, not live trading. The five accounts are separate; do not sum them as one portfolio and do not read simultaneous signals as an allocation recommendation. No automatic promotion or retuning.',
    '',
    '## Per-sleeve accounts',
    '',
    '| Sleeve | Status | Fired signals (exec/blocked) | Closed/Open/Pending | Win % | Exp. R | Net realized P&L | Max DD | Sample |',
    '|---|---|---:|---:|---:|---:|---:|---:|---|',
    ...rows,
    '',
    '## Blocked eligible setups — hypothetical outcomes only',
    '',
    '| Sleeve | Blocked | Closed hyp. | Open/pending exit hyp. | Win % | Exp. R | Total R | P&L $ |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
    ...blockedRows,
    '',
    'Blocked outcomes use the same frozen entry/exit/cost rules from the next open but are never executed and are excluded from account fills, trades and P&L.',
    '',
    '## Signal coverage (diagnostic)',
    '',
    `- Common full UTC days: **${r.summary.unionCoverage.commonFullUtcDays}**; days with any fired signal: **${r.summary.unionCoverage.anyFiredSignalDays}** (${fmtPct(r.summary.unionCoverage.anyFiredSignalDayRatePct)}); executable-only: **${r.summary.unionCoverage.anyExecutableSignalDays}** (${fmtPct(r.summary.unionCoverage.anyExecutableSignalDayRatePct)}).`,
    `- Sleeves with any signal: ${r.summary.sleevesWithSignals.length ? r.summary.sleevesWithSignals.join(', ') : 'none'}; with closed trades: ${r.summary.sleevesWithClosedTrades.length ? r.summary.sleevesWithClosedTrades.join(', ') : 'none'}.`,
    `- ${r.summary.unionCoverage.note}`,
    '',
    '## Per-sleeve day coverage and samples',
    '',
    '| Sleeve | Full UTC days | Fired day rate | Executable day rate | Exec signals | Blocked signals | Closed trades | Exp. R | Total R |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...SLEEVE_LIST.map((s) => {
      const x = a[s.id];
      const d = x.firedDayMetrics;
      const e = x.dayMetrics;
      return `| ${s.id} | ${d.fullUtcDays} | ${fmtPct(d.daySignalRatePct)} | ${fmtPct(e.daySignalRatePct)} | ${x.executableSignals} | ${x.blockedSignals} | ${x.closedTrades} | ${x.expectancyR ?? '—'} | ${x.totalClosedR} |`;
    }),
    '',
    '## Data quality',
    '',
    `- Run status counts: \`${JSON.stringify(r.dataQuality.statusCounts)}\``,
    `- Stale/missed-data run events: **${r.dataQuality.dataFailureRuns}**; failed runs: **${r.dataQuality.failedRuns}**; combined non-market runs: **${r.dataQuality.nonMarketRuns}**.`,
    `- Last stale/missed-data run: ${r.dataQuality.lastDataFailure ? `${r.dataQuality.lastDataFailure.at} (${r.dataQuality.lastDataFailure.status})` : 'none'}; last failed run: ${r.dataQuality.lastFailedRun ? r.dataQuality.lastFailedRun.at : 'none'}.`,
    `- Incomplete expected full UTC days are tracked per sleeve in \`data/strategy_lab/lab.json\`; missing/NO_DATA observations are never counted as market NO_SIGNAL.`,
    '',
    '## Files',
    '',
    '- Global summary: `data/strategy_lab/lab.json`; start registration: `data/strategy_lab/start.json`; run log: `data/strategy_lab/runs.jsonl`.',
    ...SLEEVE_LIST.map((s) => `- ${s.id}: \`${a[s.id].stateFile}\`, \`${a[s.id].signalLog}\`, \`${a[s.id].blockedLog}\`, \`${a[s.id].fillLog}\`, \`${a[s.id].tradeLog}\`, \`${a[s.id].runLog}\`.`),
    '- View/advance: `node scripts/strategy_lab.js --summary`, `node scripts/strategy_lab.js`, `node scripts/strategy_lab.js --verify`.',
    '',
  ];
  return lines.join('\n');
}

function writeLabSummaryFiles(outDir, report) {
  const p = labPaths(outDir);
  writeJsonAtomic(p.report, report);
  fs.writeFileSync(p.markdown, renderReportMarkdown(report), 'utf8');
}

function loadAllStates(outDir) {
  const states = {};
  for (const s of SLEEVE_LIST) {
    states[s.id] = readJson(accountPaths(outDir, s.id).state, null);
  }
  return states;
}

function ensureEmptyAccountFiles(outDir, sleeveId, state) {
  const ap = accountPaths(outDir, sleeveId);
  if (!fs.existsSync(ap.state)) writeJsonAtomic(ap.state, state);
  if (!fs.existsSync(ap.trades)) writeJsonl(ap.trades, []);
  if (!fs.existsSync(ap.fills)) writeJsonl(ap.fills, []);
  if (!fs.existsSync(ap.signals)) writeJsonl(ap.signals, []);
  if (!fs.existsSync(ap.blocked)) writeJsonl(ap.blocked, []);
  if (!fs.existsSync(ap.runs)) writeJsonl(ap.runs, []);
}

function ensureEmptyIfAbsent(outDir, sleeveId, start, now) {
  const ap = accountPaths(outDir, sleeveId);
  if (!fs.existsSync(ap.state)) writeJsonAtomic(ap.state, makeEmptyState(sleeveId, start, now));
  if (!fs.existsSync(ap.trades)) writeJsonl(ap.trades, []);
  if (!fs.existsSync(ap.fills)) writeJsonl(ap.fills, []);
  if (!fs.existsSync(ap.signals)) writeJsonl(ap.signals, []);
  if (!fs.existsSync(ap.blocked)) writeJsonl(ap.blocked, []);
  if (!fs.existsSync(ap.runs)) writeJsonl(ap.runs, []);
}

function initializeLab({ outDir = DEFAULT_OUT_DIR, registeredAt = null, now = Date.now() } = {}) {
  const paths = labPaths(outDir);
  if (!Number.isFinite(now)) throw new Error('invalid now');
  let start = readJson(paths.start, null);
  if (start) {
    start = readStart(outDir);
  } else {
    const regMs = registeredAt ? Date.parse(registeredAt) : now;
    if (!Number.isFinite(regMs)) {
      throw new Error(`invalid registration time ${registeredAt}`);
    }
    if (regMs > now) {
      throw new Error(`invalid registration time ${registeredAt}; must not be after now ${iso(now)}`);
    }
    start = makeStartRecord(iso(regMs));
    writeJsonAtomic(paths.start, start);
  }
  for (const s of SLEEVE_LIST) {
    ensureEmptyIfAbsent(outDir, s.id, start, now);
  }
  if (!fs.existsSync(paths.runs)) writeJsonl(paths.runs, []);
  const states = loadAllStates(outDir);
  const statuses = SLEEVE_IDS.map((id) => states[id] && states[id].lastStatus);
  const allGood = SLEEVE_IDS.every((id) => states[id] && states[id].lastGoodAt);
  const firstCloseMs = Date.parse(start.firstEligibleDecisionClose);
  const status = now < firstCloseMs
    ? 'WAITING_FOR_START'
    : (statuses.includes('STALE_DATA') ? 'STALE_DATA'
      : statuses.includes('FAILED') ? 'FAILED'
        : (allGood ? 'OK' : 'INITIALIZED'));
  const report = buildLabReport({
    start,
    states,
    runEvents: readJsonl(paths.runs),
    now,
    status,
    currentRun: {
      at: iso(now),
      status,
      firstEligibleDecisionClose: start.firstEligibleDecisionClose,
    },
  });
  writeLabSummaryFiles(outDir, report);
  return { status: report.status, start, states, report };
}

// Run logs are append-only. Store only merge counters, never accumulated
// decisions/trades arrays, so the log cannot grow quadratically past the repo
// file-size ceiling.
function compactMergeSummary(m) {
  if (!m) return null;
  const { decisions, trades, ...summary } = m;
  return summary;
}

function writeAccountFiles({ outDir, sleeveId, state, tradeRows, fillRows, signalRows, blockedRows, mergeInfo, tradeMerge, runEvent, nowIso }) {
  const ap = accountPaths(outDir, sleeveId);
  writeJsonAtomic(ap.state, state);
  writeJsonl(ap.trades, tradeRows || []);
  writeJsonl(ap.fills, fillRows || []);
  writeJsonl(ap.signals, signalRows || []);
  writeJsonl(ap.blocked, blockedRows || []);
  appendJsonl(ap.runs, {
    at: nowIso,
    accountId: sleeveId,
    sleeve: sleeveId,
    version: state.version ? state.version.strategy : null,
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
  for (const s of SLEEVE_LIST) {
    const ap = accountPaths(outDir, s.id);
    const prior = readJson(ap.state, null) || makeEmptyState(s.id, start, now);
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
      accountId: s.id,
      sleeve: s.id,
      version: s.version,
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
      unchangedDecisions: arr(prior.decisions).length,
    });
    states[s.id] = state;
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
  appendJsonl(labPaths(outDir).runs, {
    ...currentRun,
    kind: 'RUN',
    unchangedDecisions: Object.fromEntries(SLEEVE_IDS.map((id) => [id, arr(states[id].decisions).length])),
  });
  const report = buildLabReport({
    start,
    states,
    runEvents: readJsonl(labPaths(outDir).runs),
    now,
    status,
    currentRun,
  });
  writeLabSummaryFiles(outDir, report);
  return { status, report, states };
}

function executeLab({
  now = Date.now(),
  barsBySym = null,
  dailyBySym = null,
  fileMtimes = null,
  outDir = DEFAULT_OUT_DIR,
} = {}) {
  if (!Number.isFinite(now)) throw new Error(`invalid now: ${now}`);
  const start = readStart(outDir);
  const paths = labPaths(outDir);
  const firstCloseMs = Date.parse(start.firstEligibleDecisionClose);
  const startMs = Date.parse(start.firstEligibleBarOpen);

  if (now < firstCloseMs) {
    for (const s of SLEEVE_LIST) ensureEmptyIfAbsent(outDir, s.id, start, now);
    if (!fs.existsSync(paths.runs)) writeJsonl(paths.runs, []);
    const states = loadAllStates(outDir);
    const report = buildLabReport({
      start,
      states,
      runEvents: readJsonl(paths.runs),
      now,
      status: 'WAITING_FOR_START',
      currentRun: {
        at: iso(now),
        status: 'WAITING_FOR_START',
        firstEligibleDecisionClose: start.firstEligibleDecisionClose,
        note: 'No prospective close is due yet; no results viewed or processed.',
      },
    });
    writeLabSummaryFiles(outDir, report);
    return { status: 'WAITING_FOR_START', report, states };
  }

  let feedError = null;
  if (!barsBySym || !dailyBySym) {
    try {
      const feed = loadLabFeed(now);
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

  let archivePlan;
  try {
    archivePlan = planBarArchive(outDir, barsBySym, dailyBySym);
  } catch (e) {
    return recordDataOrRunFailure({
      outDir,
      start,
      now,
      status: 'FAILED',
      reasons: ['bar archive read error'],
      freshness,
      error: e,
    });
  }
  const replayBars = archivePlan.barsBySym;
  const replayDaily = archivePlan.dailyBySym;
  const archiveStats = archivePlan.stats;

  let runs;
  let indBySym;
  try {
    runs = {};
    for (const s of SLEEVE_LIST) runs[s.id] = runSleeveReplay(s, replayBars, replayDaily, { startMs });
    indBySym = computeIndicators(replayBars);
  } catch (e) {
    return recordDataOrRunFailure({
      outDir,
      start,
      now,
      status: 'FAILED',
      reasons: ['sleeve replay error'],
      freshness,
      error: e,
    });
  }
  try {
    // Persist the merged archive only after the fresh-feed replay succeeded.
    writeBarArchive(outDir, replayBars, replayDaily);
  } catch (e) {
    return recordDataOrRunFailure({
      outDir,
      start,
      now,
      status: 'FAILED',
      reasons: ['bar archive write error'],
      freshness,
      error: e,
    });
  }

  const nowIso = iso(now);
  const states = {};
  const accountRunDetails = {};
  for (const s of SLEEVE_LIST) {
    const ap = accountPaths(outDir, s.id);
    const prior = readJson(ap.state, null) || makeEmptyState(s.id, start, now);
    const run = runs[s.id];
    const merge = mergeDecisions(arr(prior.decisions), run.observations, nowIso, s.id);
    const incomingTrades = buildTradeRecords(arr(run.res.trades), run.observations, s.id);
    const tradeMerge = mergeTrades(arr(prior.closedTrades), incomingTrades, nowIso);
    const openPositions = annotateOpenPositions(arr(run.res.openPositions), merge.decisions, s.id);
    const pending = annotatePending(arr(run.res.pending), s.id);
    const execution = buildExecution({
      res: run.res,
      closedTrades: tradeMerge.trades,
      openPositions,
      startEquity: start.startEquity,
      startMs,
    });
    execution.pendingEntries = pending.length;
    const blockedSetups = computeBlockedSetups({
      sleeve: s,
      decisions: merge.decisions,
      closedTrades: tradeMerge.trades,
      openPositions,
      pending,
      barsBySym: replayBars,
      indBySym,
      priorBlocked: arr(prior.blockedSetups),
      startEquity: start.startEquity,
    });
    const signalRows = buildSignalsLog({
      decisions: merge.decisions,
      closedTrades: tradeMerge.trades,
      openPositions,
      pending,
      blockedSetups,
      accountId: s.id,
    });
    const fillRows = buildFillsLog({
      closedTrades: tradeMerge.trades,
      openPositions,
      accountId: s.id,
    });
    const processedCloses = maxCloses(run.observations, prior.processedCloses || {});
    const obsBreakdown = classifyObservations(merge.decisions);
    const state = {
      ...accountMeta(s.id, start),
      start: {
        registeredAt: start.registeredAt,
        firstEligibleDecisionClose: start.firstEligibleDecisionClose,
        firstEligibleBarOpen: start.firstEligibleBarOpen,
        startEquity: start.startEquity,
        startState: start.startState,
        reviewCheckpoints: start.reviewCheckpoints,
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
      blockedSetups,
      execution,
      stats: {
        closed: execution.closedTrades,
        open: execution.openPositions,
        pending: execution.pendingEntries,
        signals: obsBreakdown.signals,
        executableSignals: obsBreakdown.executableSignals,
        blockedSignals: obsBreakdown.blockedSignals,
        blockedSetupsTotal: blockedSetups.length,
        netPnlUsd: execution.netMtmPnlUsd,
        maxDDPct: execution.maxDrawdownPct,
        sampleStatus: execution.sampleStatus,
      },
      costs: { ...FUT },
      source: sleeveSource(start),
      lastMerge: {
        at: nowIso,
        decisionsAdded: merge.added,
        duplicateDecisionsSeen: merge.duplicates,
        decisionConflicts: merge.conflicts,
        tradesAdded: tradeMerge.added,
        duplicateTradesSeen: tradeMerge.duplicates,
        tradeConflicts: tradeMerge.conflicts,
      },
      sleeveInfo: { id: s.id, key: s.key, name: s.name },
    };
    const signalsIncoming = run.observations.filter(isSignal);
    const blockedIncoming = signalsIncoming.filter(isBlockedShadowSignal);
    const runEvent = {
      observationsInRun: run.observations.length,
      signalsInRun: signalsIncoming.length,
      executableSignalsInRun: signalsIncoming.length - blockedIncoming.length,
      blockedSignalsInRun: blockedIncoming.length,
      observationsAdded: merge.added,
      signalsAdded: signalsIncoming.filter((d) => !arr(prior.decisions).some((p) => (p.key || `${p.sym}@${p.at}`) === d.key)).length,
      blockedSetupsTotal: blockedSetups.length,
      closedTradesAdded: tradeMerge.added,
      fillEventsTotal: fillRows.length,
      equity: execution.mtmEquity,
      decisionsTotal: merge.decisions.length,
    };
    writeAccountFiles({
      outDir,
      sleeveId: s.id,
      state,
      tradeRows: tradeMerge.trades,
      fillRows,
      signalRows,
      blockedRows: blockedSetups,
      mergeInfo: merge,
      tradeMerge,
      runEvent,
      nowIso,
    });
    states[s.id] = state;
    accountRunDetails[s.id] = {
      ...runEvent,
      merge: compactMergeSummary(merge),
      tradeMerge: compactMergeSummary(tradeMerge),
    };
  }

  const summaryForRun = {
    at: nowIso,
    kind: 'RUN',
    status: 'OK',
    dataFailure: false,
    failedRun: false,
    barArchive: archiveStats,
    accounts: accountRunDetails,
  };
  appendJsonl(paths.runs, summaryForRun);
  const report = buildLabReport({
    start,
    states,
    runEvents: readJsonl(paths.runs),
    now,
    status: 'OK',
    currentRun: {
      at: nowIso,
      status: 'OK',
      freshness,
      barArchive: archiveStats,
      accounts: summaryForRun.accounts,
    },
  });
  writeLabSummaryFiles(outDir, report);
  return { status: 'OK', report, states, runs, barArchive: archiveStats };
}

// --- Verifier --------------------------------------------------------------

function verifyLabOutputs(outDir = DEFAULT_OUT_DIR) {
  const failures = [];
  const fail = (msg) => failures.push(msg);
  const paths = labPaths(outDir);
  let start = null;
  try {
    start = readStart(outDir);
  } catch (e) {
    fail(e.message);
    return failures;
  }
  const firstDecisionMs = Date.parse(start.firstEligibleDecisionClose);
  const states = {};
  const decisionKeySets = {};
  for (const s of SLEEVE_LIST) {
    const id = s.id;
    const ap = accountPaths(outDir, id);
    const state = readJson(ap.state, null);
    if (!state) { fail(`missing state ${ap.state}`); continue; }
    states[id] = state;
    if (state.accountId !== id) fail(`${id}: accountId ${state.accountId}`);
    if (state.sleeve !== id) fail(`${id}: sleeve ${state.sleeve}`);
    if (state.accountKind !== ACCOUNT_KIND) fail(`${id}: wrong accountKind ${state.accountKind}`);
    if (state.paperOnly !== true || state.diagnosticOnly !== true) fail(`${id}: must be paper-only diagnostic`);
    if (!state.version || state.version.strategy !== start.sleeves[id].version) fail(`${id}: strategy version mismatch`);
    if (!state.start || state.start.firstEligibleDecisionClose !== start.firstEligibleDecisionClose
      || state.start.firstEligibleBarOpen !== start.firstEligibleBarOpen
      || state.start.registeredAt !== start.registeredAt || state.start.startEquity !== start.startEquity) {
      fail(`${id}: start metadata mismatch`);
    }
    if (!state.costs || stable(state.costs) !== stable(FUT)) fail(`${id}: costs mismatch`);

    const decisions = arr(state.decisions);
    const keys = new Set();
    const decisionByKey = new Map();
    for (const d of decisions) {
      if (!d.key) fail(`${id}: decision missing key`);
      if (keys.has(d.key)) fail(`${id}: duplicate decision key ${d.key}`);
      keys.add(d.key);
      decisionByKey.set(d.key, d);
      if (d.key !== `${d.sym}@${d.at}`) fail(`${id}: decision key mismatch ${d.key}`);
      if (d.accountId !== id) fail(`${id}: decision cross-account/missing accountId ${d.key} (${d.accountId})`);
      if (d.sleeve !== id) fail(`${id}: decision sleeve mismatch ${d.key} (${d.sleeve})`);
      if (d.strategy !== id) fail(`${id}: decision strategy mismatch ${d.key} (${d.strategy})`);
      if (Date.parse(d.at) < firstDecisionMs) fail(`${id}: historical decision counted ${d.key}`);
      if (d.blockedBy === 'POSITION' && !d.shadow) fail(`${id}: held decision not marked shadow ${d.key}`);
      if (d.blockedBy === 'POSITION' && d.entryCheckStatus !== 'HELD_POSITION') fail(`${id}: held decision status mismatch ${d.key}`);
    }
    decisionKeySets[id] = keys;

    const lastBySym = {};
    for (const d of decisions) {
      if (!lastBySym[d.sym] || Date.parse(d.at) > Date.parse(lastBySym[d.sym])) lastBySym[d.sym] = d.at;
    }
    const pA = Object.keys(lastBySym).sort().map((k) => [k, lastBySym[k]]);
    const pB = Object.keys(state.processedCloses || {}).sort().map((k) => [k, state.processedCloses[k]]);
    if (JSON.stringify(pA) !== JSON.stringify(pB)) fail(`${id}: processedCloses != max decision close`);

    const tradeRows = readJsonl(ap.trades);
    const tradeKeys = new Set();
    const tradeByKey = new Map();
    for (const t of tradeRows) {
      if (!t.tradeId) fail(`${id}: trade missing tradeId`);
      if (tradeKeys.has(t.tradeId)) fail(`${id}: duplicate trade log id ${t.tradeId}`);
      tradeKeys.add(t.tradeId);
      if (t.accountId !== id || t.sleeve !== id) fail(`${id}: trade cross-account/missing accountId ${t.tradeId}`);
      if (t.entryT < firstDecisionMs) fail(`${id}: historical trade counted ${t.tradeId}`);
      if (t.strategy !== id) fail(`${id}: trade strategy mismatch ${t.tradeId} (${t.strategy})`);
      const rec = decisionByKey.get(t.signalKey);
      if (!rec) fail(`${id}: trade missing decision ${t.tradeId} ${t.signalKey}`);
      if (rec) {
        if (!isSignal(rec) || isBlockedShadowSignal(rec)) fail(`${id}: trade decision is not an executable signal ${t.tradeId}`);
        const owner = rec.tradeOwner || rec.ownerStrategy || rec.strategy;
        if (t.strategy !== owner) fail(`${id}: trade owner mismatch ${t.tradeId}`);
      }
      tradeByKey.set(t.signalKey, t);
    }
    const stateTrades = arr(state.closedTrades);
    for (const t of stateTrades) {
      if (t.accountId !== id) fail(`${id}: state trade cross-account/missing accountId ${t.tradeId}`);
    }
    const stateTradeKeys = stateTrades.map((t) => t.tradeId).sort();
    if (JSON.stringify(stateTradeKeys) !== JSON.stringify([...tradeKeys].sort())) {
      fail(`${id}: state closedTrades != trade log`);
    }

    const openKeys = new Set();
    for (const p of arr(state.openPositions)) {
      if (p.accountId !== id) fail(`${id}: open position cross-account/missing accountId ${p.sym}`);
      if (p.entryT < firstDecisionMs) fail(`${id}: historical open position ${p.sym}`);
      if (p.strategy !== id) fail(`${id}: open position strategy mismatch ${p.sym}`);
      const rec = decisionByKey.get(p.signalKey);
      if (!rec) fail(`${id}: open position missing decision ${p.signalKey}`);
      if (rec && (!isSignal(rec) || isBlockedShadowSignal(rec))) fail(`${id}: open position decision is not executable signal ${p.signalKey}`);
      openKeys.add(p.signalKey);
    }
    for (const p of arr(state.pending)) {
      if (p.accountId !== id) fail(`${id}: pending cross-account/missing accountId ${p.sym}`);
      if (Date.parse(p.nextOpenAt) < firstDecisionMs) fail(`${id}: pending next open before start ${p.sym}`);
      const rec = decisionByKey.get(p.signalKey);
      if (!rec) fail(`${id}: pending missing decision ${p.signalKey}`);
      if (rec) {
        const side = p.dir === 1 ? 'LONG' : 'SHORT';
        if (rec.entryResult !== side) fail(`${id}: pending side mismatch ${p.signalKey}`);
        if (isBlockedShadowSignal(rec)) fail(`${id}: pending uses shadow blocked signal ${p.signalKey}`);
      }
    }

    if (state.execution) {
      if (state.execution.closedTrades !== stateTrades.length) fail(`${id}: execution.closedTrades mismatch`);
      if (state.execution.openPositions !== arr(state.openPositions).length) fail(`${id}: execution.openPositions mismatch`);
      if (state.execution.pendingEntries !== arr(state.pending).length) fail(`${id}: execution.pendingEntries mismatch`);
    }

    // signals.jsonl must contain every decision signal exactly once.
    const signalRows = readJsonl(ap.signals);
    const signalIds = new Set();
    for (const r of signalRows) {
      if (!r.signalId) fail(`${id}: signal row missing signalId`);
      if (signalIds.has(r.signalId)) fail(`${id}: duplicate signal id ${r.signalId}`);
      signalIds.add(r.signalId);
      if (r.accountId !== id || r.sleeve !== id) fail(`${id}: signal cross-account ${r.signalId}`);
      const rec = decisionByKey.get(r.signalId);
      if (!rec) fail(`${id}: signal log row without decision ${r.signalId}`);
      if (rec && isBlockedShadowSignal(rec) && r.fillStatus !== 'BLOCKED_POSITION') fail(`${id}: blocked signal fillStatus mismatch ${r.signalId}`);
      if (rec && !isBlockedShadowSignal(rec) && r.fillStatus === 'BLOCKED_POSITION') fail(`${id}: executable signal marked blocked ${r.signalId}`);
    }
    const decisionSignalIds = decisions.filter(isSignal).map((d) => d.key).sort();
    if (JSON.stringify([...signalIds].sort()) !== JSON.stringify(decisionSignalIds)) {
      fail(`${id}: signal log does not match decision signals`);
    }

    // blocked_setups.jsonl must match held shadow signals and state.blockedSetups.
    const blockedRows = readJsonl(ap.blocked);
    const blockedIds = new Set();
    for (const b of blockedRows) {
      if (!b.setupId) fail(`${id}: blocked row missing setupId`);
      if (blockedIds.has(b.setupId)) fail(`${id}: duplicate blocked id ${b.setupId}`);
      blockedIds.add(b.setupId);
      if (b.accountId !== id || b.sleeve !== id) fail(`${id}: blocked cross-account ${b.setupId}`);
      if (b.executed !== false || b.diagnosticOnly !== true) fail(`${id}: blocked row not marked non-executed diagnostic ${b.setupId}`);
      if (!b.hypotheticalOutcome || typeof b.hypotheticalOutcome.status !== 'string') fail(`${id}: blocked row missing hypothetical outcome ${b.setupId}`);
      const rec = decisionByKey.get(b.setupId);
      if (!rec || !isSignal(rec)) fail(`${id}: blocked row is not a fired decision signal ${b.setupId}`);
      if (b.blockedBy === 'POSITION' && (!rec || rec.blockedBy !== 'POSITION')) fail(`${id}: blocked-by-position mismatch ${b.setupId}`);
    }
    const shadowBlockedIds = decisions.filter(isBlockedShadowSignal).map((d) => d.key).sort();
    for (const key of shadowBlockedIds) {
      if (!blockedIds.has(key)) fail(`${id}: blocked setup missing from blocked log ${key}`);
    }
    const stateBlocked = arr(state.blockedSetups);
    if (JSON.stringify(stateBlocked.map((b) => b.setupId).sort()) !== JSON.stringify([...blockedIds].sort())) {
      fail(`${id}: state blockedSetups != blocked_setups log`);
    }
    for (const b of stateBlocked) {
      if (b.accountId !== id) fail(`${id}: state blocked cross-account ${b.setupId}`);
    }

    // fills.jsonl reconciliation with closed trades and open positions.
    const fillRows = readJsonl(ap.fills);
    const fillIds = new Set();
    for (const f of fillRows) {
      if (!f.fillId) fail(`${id}: fill missing fillId`);
      if (fillIds.has(f.fillId)) fail(`${id}: duplicate fill id ${f.fillId}`);
      fillIds.add(f.fillId);
      if (f.accountId !== id || f.sleeve !== id) fail(`${id}: fill cross-account ${f.fillId}`);
      if (Date.parse(f.at) < firstDecisionMs) fail(`${id}: historical fill ${f.fillId}`);
      if (!(f.feeUsd >= 0) || !(f.fundingUsd >= 0)) fail(`${id}: invalid fill costs ${f.fillId}`);
    }
    const expectedFillIds = [];
    for (const t of stateTrades) {
      const key = `${t.sym}@${t.entryT}`;
      expectedFillIds.push(`${key}:ENTRY`, `${key}:EXIT`);
      const entryFill = fillRows.find((f) => f.fillId === `${key}:ENTRY`);
      const exitFill = fillRows.find((f) => f.fillId === `${key}:EXIT`);
      if (!entryFill || !exitFill) fail(`${id}: trade missing entry/exit fills ${t.tradeId}`);
      else {
        if (entryFill.price !== r2(t.entryFill) || exitFill.price !== r2(t.exitFill)) fail(`${id}: fill price mismatch ${t.tradeId}`);
        if (Math.abs((entryFill.feeUsd || 0) + (exitFill.feeUsd || 0) - t.fees) > 0.02) fail(`${id}: fill fee sum mismatch ${t.tradeId}`);
        if (r2(exitFill.fundingUsd || 0) !== r2(t.funding)) fail(`${id}: fill funding mismatch ${t.tradeId}`);
      }
    }
    for (const p of arr(state.openPositions)) {
      const key = `${p.sym}@${p.entryT}`;
      expectedFillIds.push(`${key}:ENTRY`);
      const entryFill = fillRows.find((f) => f.fillId === `${key}:ENTRY`);
      if (!entryFill) fail(`${id}: open position missing entry fill ${key}`);
      else if (entryFill.price !== r2(p.entryFill)) fail(`${id}: open fill price mismatch ${key}`);
    }
    if (JSON.stringify([...fillIds].sort()) !== JSON.stringify(expectedFillIds.sort())) {
      fail(`${id}: fill log does not reconcile with trades/open positions`);
    }

    for (const r of readJsonl(ap.runs)) {
      if (r.accountId !== id) fail(`${id}: run log cross-account/missing accountId at ${r.at}`);
      if (r.sleeve !== id) fail(`${id}: run log sleeve mismatch at ${r.at}`);
      if (r.kind !== 'RUN') fail(`${id}: run log kind mismatch at ${r.at}`);
    }
  }

  // All five accounts must have processed the same forward closes/keys.
  const idsWithState = SLEEVE_IDS.filter((id) => states[id]);
  if (idsWithState.length === SLEEVE_IDS.length) {
    const baseId = SLEEVE_IDS[0];
    const baseKeys = decisionKeySets[baseId];
    for (const id of SLEEVE_IDS.slice(1)) {
      const keys = decisionKeySets[id];
      if (baseKeys.size !== keys.size || [...baseKeys].some((k) => !keys.has(k))) {
        fail(`sleeve accounts did not process the same decision close keys (${baseId} vs ${id})`);
      }
      if (stable(states[baseId].processedCloses) !== stable(states[id].processedCloses)) {
        fail(`sleeve accounts have different processedCloses (${baseId} vs ${id})`);
      }
    }
  }

  const report = readJson(paths.report, null);
  if (!report) fail(`missing lab report ${paths.report}`);
  else {
    if (report.label !== LABEL) fail('lab report label mismatch');
    if (report.paperOnly !== true || report.diagnosticOnly !== true || report.notLiveTrading !== true) {
      fail('lab report must be paper-only / diagnostic / not-live-trading');
    }
    if (report.firstEligibleDecisionClose !== start.firstEligibleDecisionClose
      || report.firstEligibleBarOpen !== start.firstEligibleBarOpen
      || !report.start || report.start.registeredAt !== start.registeredAt
      || report.start.firstEligibleDecisionClose !== start.firstEligibleDecisionClose) {
      fail('lab report start mismatch');
    }
    if (!report.reviewCheckpoints
      || report.reviewCheckpoints.primary?.at !== start.reviewCheckpoints.primary.at
      || report.reviewCheckpoints.final?.at !== start.reviewCheckpoints.final.at
      || report.reviewCheckpoints.observation?.at !== start.reviewCheckpoints.observation.at) {
      fail('lab report review checkpoints mismatch');
    }
    for (const s of SLEEVE_LIST) {
      const a = report.accounts && report.accounts[s.id];
      const st = states[s.id];
      if (!a) { fail(`lab report missing account ${s.id}`); continue; }
      if (!st) continue;
      const signals = arr(st.decisions).filter(isSignal);
      const closed = arr(st.closedTrades);
      if (a.signalsTotal !== signals.length) fail(`${s.id}: report signal count mismatch`);
      if (a.executableSignals !== signals.filter((d) => !isBlockedShadowSignal(d)).length) fail(`${s.id}: report executable signal count mismatch`);
      if (a.blockedSignals !== signals.filter(isBlockedShadowSignal).length) fail(`${s.id}: report blocked signal count mismatch`);
      if (a.closedTrades !== closed.length) fail(`${s.id}: report closed trade count mismatch`);
      if (a.openPositions !== arr(st.openPositions).length) fail(`${s.id}: report open position count mismatch`);
      if (a.pendingEntries !== arr(st.pending).length) fail(`${s.id}: report pending count mismatch`);
      if (a.lastStatus !== st.lastStatus) fail(`${s.id}: report lastStatus mismatch`);
      if (a.stateFile !== `data/strategy_lab/accounts/${s.key}/state.json`) fail(`${s.id}: report stateFile mismatch`);
      if (!a.blockedSetups || a.blockedSetups.hypotheticalOnly !== true) fail(`${s.id}: report blocked outcomes not marked hypothetical`);
    }
    if (report.summary && report.summary.unionCoverage && report.summary.unionCoverage.hypotheticalOnly !== true) {
      fail('report union coverage not marked diagnostic/hypothetical');
    }
  }
  // First-seen closed-bar archive: sorted, unique, aligned, closed, and it
  // must contain the 4H bar behind every recorded decision close.
  const archiveTimes = {};
  let archivePresent = false;
  const generatedMs = report && Number.isFinite(Date.parse(report.generatedAt)) ? Date.parse(report.generatedAt) : null;
  for (const sym of ['BTC', 'ETH']) {
    for (const tf of ['4h', '1d']) {
      const key = `${sym}_${tf}`;
      const file = paths.bars[key];
      archiveTimes[key] = null;
      if (!fs.existsSync(file)) continue;
      archivePresent = true;
      const rows = readJsonl(file);
      const times = new Set();
      archiveTimes[key] = times;
      const tfMs = tf === '4h' ? H4 : DAY;
      let prevT = -Infinity;
      for (const b of rows) {
        if (![b.t, b.open, b.high, b.low, b.close].every(Number.isFinite)) {
          fail(`bar archive ${key}: non-finite OHLC/timestamp`);
          break;
        }
        if (b.t % tfMs !== 0) fail(`bar archive ${key}: unaligned bar ${iso(b.t)}`);
        if (b.t <= prevT) fail(`bar archive ${key}: duplicate/unsorted bar ${iso(b.t)}`);
        prevT = b.t;
        if (generatedMs !== null && b.t + tfMs > generatedMs) {
          fail(`bar archive ${key}: unclosed/future bar ${iso(b.t)}`);
        }
        if (!(b.low > 0 && b.high >= b.low
          && b.high >= Math.max(b.open, b.close) && b.low <= Math.min(b.open, b.close))) {
          fail(`bar archive ${key}: invalid OHLC at ${iso(b.t)}`);
        }
        times.add(b.t);
      }
    }
  }
  const anyDecisions = SLEEVE_IDS.some((id) => states[id] && arr(states[id].decisions).length > 0);
  if (anyDecisions && !archivePresent) fail('missing bar archive for forward decisions');
  if (archivePresent) {
    for (const id of SLEEVE_IDS) {
      const st = states[id];
      if (!st) continue;
      for (const d of arr(st.decisions)) {
        const times = archiveTimes[`${d.sym}_4h`];
        if (!times) { fail(`${id}: missing 4h bar archive for decision ${d.key}`); continue; }
        if (!times.has(Date.parse(d.at) - H4)) fail(`${id}: decision ${d.key} has no archived 4h bar`);
      }
    }
  }

  if (!fs.existsSync(paths.markdown)) fail(`missing report markdown ${paths.markdown}`);
  return failures;
}

// --- CLI -------------------------------------------------------------------

function printSummary(report) {
  console.log(report.label);
  console.log(`status ${report.status} | generated ${report.generatedAt}`);
  console.log(`first eligible close ${report.firstEligibleDecisionClose} | start equity $${report.start.startEquity}`);
  console.log(`checkpoints observation ${report.reviewCheckpoints.observation.at} | primary ${report.reviewCheckpoints.primary.at} | final ${report.reviewCheckpoints.final.at}`);
  for (const s of SLEEVE_LIST) {
    const x = report.accounts[s.id];
    if (!x) continue;
    const e = x.execution || {};
    console.log(`--- ${s.id} (${x.label}) ---`);
    console.log(`  state ${x.lastStatus} | signals ${x.signalsTotal} (exec ${x.executableSignals}, blocked ${x.blockedSignals}) | fills ${x.fillsTotal} (${x.fillEventsTotal} fill events) | closed ${x.closedTrades} | open ${x.openPositions} | pending ${x.pendingEntries}`);
    console.log(`  closed W/L ${x.wins}/${x.losses} | win ${fmtPct(x.winRatePct)} | exp R ${x.expectancyR ?? '—'} | total R ${x.totalClosedR} | net realized ${fmtUsd(e.netRealizedPnlUsd)} | max DD ${fmtPct(e.maxDrawdownPct)} | sample ${e.sampleStatus || '—'}`);
    console.log(`  full UTC days ${x.dayMetrics.fullUtcDays} | fired day rate ${fmtPct(x.firedDayMetrics.daySignalRatePct)} | exec day rate ${fmtPct(x.dayMetrics.daySignalRatePct)} | blocked setups ${x.blockedSetupsTotal} (closed ${x.blockedSetups.closed}, hyp exp R ${x.blockedSetups.closedExpectancyR ?? '—'})`);
  }
  const u = report.summary && report.summary.unionCoverage;
  if (u) {
    console.log(`union diagnostic: full days ${u.commonFullUtcDays} | any fired ${u.anyFiredSignalDays} (${fmtPct(u.anyFiredSignalDayRatePct)}) | executable-only ${u.anyExecutableSignalDays} (${fmtPct(u.anyExecutableSignalDayRatePct)})`);
  }
  console.log(`view ${path.join(DEFAULT_OUT_DIR, 'report.md')} | json ${path.join(DEFAULT_OUT_DIR, 'lab.json')}`);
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
    const failures = verifyLabOutputs(DEFAULT_OUT_DIR);
    if (failures.length) {
      for (const f of failures) console.error(`FAIL ${f}`);
      process.exitCode = 1;
    } else {
      const r = readJson(labPaths(DEFAULT_OUT_DIR).report, null);
      const n = r && r.summary ? r.summary.totalFiredSignalsAcrossAccounts : 0;
      console.log(`OK: Strategy Lab verified (${r ? r.status : 'missing report?'}, ${n} fired signals across 5 sleeves)`);
    }
    return;
  }
  if (process.argv.includes('--summary')) {
    const r = readJson(labPaths(DEFAULT_OUT_DIR).report, null);
    if (!r) {
      console.error('No Strategy Lab report yet. Run node scripts/strategy_lab.js --init');
      process.exitCode = 1;
      return;
    }
    printSummary(r);
    return;
  }
  if (process.argv.includes('--init')) {
    const out = initializeLab({ outDir: DEFAULT_OUT_DIR, now });
    console.log(`initialized Strategy Lab: start ${out.start.firstEligibleDecisionClose} (${out.status})`);
    printSummary(out.report);
    return;
  }
  try {
    const out = executeLab({ now, outDir: DEFAULT_OUT_DIR });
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
  nextEligibleCloseAfter,
  addUtcMonths,
  reviewCheckpointsFor,
  MAX_HOLD_BARS,
  MAX_POSITIONS,
  TOTAL_RISK_CAP,
  NOTIONAL_CAP,
  STOP_ATR_MULT,
  FULL_HOURS,
  PRE_REGISTRATION,
  LABEL,
  ACCOUNT_KIND,
  SLEEVES,
  SLEEVE_IDS,
  SLEEVE_BY_ID,
  accountPaths,
  labPaths,
  makeStartRecord,
  readStart,
  makeEmptyState,
  initializeLab,
  loadLabFeed,
  makeLabSleeveStrat,
  runSleeveReplay,
  mergeDecisions,
  buildTradeRecords,
  mergeTrades,
  annotateOpenPositions,
  annotatePending,
  computeDayMetrics,
  fullUtcDaysFor,
  classifyObservations,
  computeBlockedSetups,
  simulateHypotheticalTrade,
  buildSignalsLog,
  buildFillsLog,
  blockedOutcomeSummary,
  summarizeAccount,
  buildLabReport,
  renderReportMarkdown,
  executeLab,
  recordDataOrRunFailure,
  verifyLabOutputs,
};

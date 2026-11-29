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
//   4. records the chooser decision (choice, reason, chooser version) BEFORE
//      the chosen strategy's entry check, then only that strategy runs;
//   5. keys decisions by symbol + close timestamp, so reruns cannot duplicate
//      a decision;
//   6. persists decisions + paper state to data/v2/chooser_state.json and
//      publishes web/data/chooser.json for the dashboard;
//   7. marks fills reconstructed after their close as catch-up simulations.
//
// Pre-registration: analysis/STRATEGY_CHOOSER.md
//
// Usage:
//   node scripts/v2_chooser_paper.js            # run, persist, publish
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
const { makeChooserStrat, CHOOSER_STRATEGIES } = require('./v2_chooser_strat');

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
      map.set(key, {
        ...existing,
        processedInRun: false,
        conflict: conflict || existing.conflict === true,
        lastSeenAt: iso(now),
      });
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

// PENDING / FILLED / BLOCKED / NO_SIGNAL / WAIT for one decision.
// nextOpen == decision.at: a decision at a bar's close fills at the next open,
// which is the same instant. The paper engine processes that open when the
// next bar is present in the closed-bar replay.
function inferSignalState(decision, { pending = [], open = [], closed = [], hasNextBar = false }) {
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
    const signalState = inferSignalState(d, { pending, open, closed, hasNextBar });
    return {
      ...d,
      chooserVersion: d.chooserVersion || CHOOSER_VERSION,
      signalState,
      catchUp: Date.parse(d.at) < now - H4,
      side: d.entryResult === 'LONG' ? 'LONG' : d.entryResult === 'SHORT' ? 'SHORT' : null,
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
    decision: latest ? {
      key: latest.key,
      at: latest.at,
      strategy: latest.strategy,
      outcome: latest.outcome,
      reason_code: latest.reason_code,
      reason: latest.reason,
      entryResult: latest.entryResult,
      side: latest.side,
      signalState: latest.signalState,
      catchUp: latest.catchUp,
      chooserVersion: latest.chooserVersion,
    } : null,
    position,
    pending,
    recent: symDecisions.slice(-PER_SYMBOL_LIMIT).map((d) => ({
      key: d.key,
      at: d.at,
      strategy: d.strategy,
      reason_code: d.reason_code,
      entryResult: d.entryResult,
      side: d.side,
      signalState: d.signalState,
      catchUp: d.catchUp,
    })),
  };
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
}) {
  const payload = buildPayload(res, {
    strategy: 'Experimental Strategy Chooser — DONCHIAN_4H vs FAILED_BREAKOUT_REVERSAL vs NO_TRADE (paper only)',
    rules: 'Chooser v1: closed 4H + completed daily context only; choose a regime before any entry check; run only the chosen strategy; no fallback. Trend-aligned -> 4H Donchian 20/10 + dual daily gate + native 4H SMA200. Range/chop -> failed-breakout reversal (close outside prior 20-bar range, close back inside within 3 bars) + dual daily gate + native 4H SMA200. Otherwise NO_TRADE. 2.5xATR stop; 0.75% risk/trade; max 2 positions; max hold 360 4H bars; futures costs.',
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
      preRegistration: 'analysis/STRATEGY_CHOOSER.md',
      universe: ['BTC', 'ETH'],
      timeframe: '4H',
      costs: { ...FUT },
      sizing: { riskFrac: 0.0075, maxPositions: 2, totalRiskCap: 0.015, notionalCap: 0.60, maxHoldBars: MAX_HOLD_BARS },
      freshness,
      processedCloses,
      decisionsAddedThisRun: added,
      decisions,
      recentDecisions: decisions.slice(-RECENT_LIMIT),
      catchUp: {
        count: (res.trades || []).filter((t) => t.entryT < now - H4).length
          + (res.openPositions || []).filter((p) => p.entryT < now - H4).length,
        note: 'A fill whose entry is older than the latest completed 4H close was reconstructed by the closed-bar replay after its close. It is a catch-up simulation, not a live fill.',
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

  payload.symbols = {};
  for (const sym of ['BTC', 'ETH']) {
    payload.symbols[sym] = symbolSummary(sym, { barsBySym, dailyBySym, now, decisions, payload });
  }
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
    };
  }
  return {
    schema: 1,
    status: 'STALE_DATA',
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
  runMeta = {},
} = {}) {
  const freshness = freshnessReport({ barsBySym, dailyBySym, now, fileMtimes });
  if (freshness.status !== 'OK') return { status: 'STALE_DATA', freshness };

  const strategies = {};
  const makeStrat = strategyFactory
    ? (sym, bars, ind) => {
      const s = strategyFactory(sym, bars, ind, { dailyBars: dailyBySym[sym] });
      strategies[sym] = s;
      return s;
    }
    : (sym, bars, ind) => {
      const s = makeChooserStrat(sym, bars, ind, { dailyBars: dailyBySym[sym] });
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
    for (const d of strategies[sym].decisions || []) {
      incoming.push({ ...d, key: decisionKey(sym, d.at), chooserVersion: CHOOSER_VERSION });
    }
  }
  const merged = mergeDecisions(previousState && previousState.decisions ? previousState.decisions : [], incoming, now);
  const processedCloses = maxCloseBySym(merged.decisions);

  // Build once to know the fills, then decorate the decisions with the states.
  const draft = buildChooserPayload({
    res, decisions: merged.decisions, freshness, barsBySym, dailyBySym, now,
    startMs, processedCloses, added: merged.added, runMeta,
  });
  const decorated = decorateDecisions(merged.decisions, { payload: draft, barsBySym, now });
  const payload = buildChooserPayload({
    res, decisions: decorated, freshness, barsBySym, dailyBySym, now,
    startMs, processedCloses, added: merged.added, runMeta,
  });

  return {
    status: 'OK',
    freshness,
    res,
    payload,
    decisions: decorated,
    processedCloses,
    added: merged.added,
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
    symbols: Object.fromEntries(Object.entries(payload.symbols || {}).map(([k, v]) => [k, {
      status: v.status,
      strategy: v.decision ? v.decision.strategy : null,
      reason_code: v.decision ? v.decision.reason_code : null,
      entryResult: v.decision ? v.decision.entryResult : null,
      signalState: v.decision ? v.decision.signalState : null,
      closeT: v.lastCandle ? v.lastCandle.closeT : null,
    }])),
  };
}

function writeOutputs({ payload, decisions, processedCloses, now, statePath = STATE_PATH, viewPath = VIEW_PATH }) {
  const state = {
    schema: 1,
    chooserVersion: CHOOSER_VERSION,
    paperStart: payload.paperStart,
    updatedAt: iso(now),
    lastRunAt: iso(now),
    lastStatus: 'OK',
    lastGoodAt: iso(now),
    processedCloses,
    decisions,
    payload,
  };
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
  for (const d of decisions) {
    if (!d.key) fail(`decision missing key: ${d.sym} ${d.at}`);
    if (keys.has(d.key)) fail(`duplicate decision key ${d.key}`);
    keys.add(d.key);
    if (!CHOOSER_STRATEGIES.includes(d.strategy)) fail(`bad strategy ${d.strategy} at ${d.key}`);
    if (!['LONG', 'SHORT', 'NO_SIGNAL', null].includes(d.entryResult)) fail(`bad entryResult ${d.entryResult} at ${d.key}`);
    if (!['WAIT', 'NO_SIGNAL', 'PENDING', 'FILLED', 'BLOCKED'].includes(d.signalState)) fail(`bad signalState ${d.signalState} at ${d.key}`);
    if (d.strategy === 'NO_TRADE' && d.entryResult !== 'NO_SIGNAL') fail(`NO_TRADE must not carry an entry at ${d.key}`);
    if (d.strategy !== 'NO_TRADE' && d.entryResult !== null && !['LONG', 'SHORT', 'NO_SIGNAL'].includes(d.entryResult)) fail(`bad selected entryResult at ${d.key}`);
  }
  if (payload.status === 'OK') {
    if (!payload.stats) fail('OK payload missing stats');
    if (!Number.isFinite(payload.equity)) fail('OK payload missing finite equity');
    if (!payload.updatedAt || !payload.paperStart) fail('OK payload missing timestamps');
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
    console.log(`  ${sym}: ${v.status} | ${v.strategy || '—'} ${v.reason_code || ''} | entry ${v.entryResult || '—'} | last close ${v.closeT || '—'}`);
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
  const out = runChooser({ now, barsBySym, dailyBySym, fileMtimes, previousState });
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
    writeOutputs({ payload: out.payload, decisions: out.decisions, processedCloses: out.processedCloses, now });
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

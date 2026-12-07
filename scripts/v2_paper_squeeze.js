// Volatility-squeeze breakout — standalone local paper forward test.
//
// LOCAL ONLY. This script:
//   - reads closed BTC/ETH 4H and daily candles from data/live/;
//   - refuses to run on stale or gapped candles (prints STALE_DATA, exit 2);
//   - reuses squeezeBreakoutStrat, runPortfolio, and buildPayload unchanged;
//   - writes only data/v2/paper_squeeze_state.json and
//     data/v2/paper_squeeze_runs.jsonl;
//   - never writes web/data, never touches the chooser or Donchian state, and
//     never calls a model or places an order.
//
// The strategy is NOT selectable by the chooser yet. It must build a standalone
// forward record first.
//
// Pre-registration: analysis/STRATEGY_CHOOSER_V2.md (frozen 2026-12-07).
//
// Usage:
//   node scripts/v2_paper_squeeze.js              # check freshness, run, write state
//   node scripts/v2_paper_squeeze.js --check      # freshness check only, no writes
//   node scripts/v2_paper_squeeze.js --no-write   # run and print, no writes
//   node scripts/v2_paper_squeeze.js --json       # print the full payload
//   node scripts/v2_paper_squeeze.js --now 2026-12-07T16:03:00Z

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { runPortfolio } = require('./v2_portfolio');
const { buildPayload, START_EQUITY } = require('./v2_paperlib');
const { squeezeBreakoutStrat } = require('./v2_squeeze');
const { FUT } = require('./v2_timeframes');
const {
  H4,
  DAY,
  loadLiveBars,
  liveFileMtime,
  closedBars,
  freshnessReport,
  topWinnerDependence,
  appendRunLog,
} = require('./v2_paper_rev');

const STATE_PATH = path.join(__dirname, '..', 'data', 'v2', 'paper_squeeze_state.json');
const RUN_LOG_PATH = path.join(__dirname, '..', 'data', 'v2', 'paper_squeeze_runs.jsonl');

// Pre-registered before the first forward trade. Scoring v2 starts on the same
// date; the standalone account starts here so its record is not backfilled.
const START_MS = Date.parse('2026-12-07T00:00:00Z');
const START_ISO = new Date(START_MS).toISOString();
const STRATEGY_VERSION = 'squeeze-breakout@2026-12-07-v1';
const STRATEGY_FILE = path.join(__dirname, 'v2_squeeze.js');
const STRATEGY_SHA256 = fs.existsSync(STRATEGY_FILE)
  ? crypto.createHash('sha256').update(fs.readFileSync(STRATEGY_FILE)).digest('hex')
  : null;

const MAX_HOLD_BARS = 180;
const REVIEW_CHECKPOINT_TRADES = 30;

const REFERENCE = {
  label: 'No historical standalone squeeze result. This is a forward-only test; do not infer an edge from it.',
  development: null,
  holdout: null,
  note: '30 closed trades is a review checkpoint, not proof of an edge. Judge on ex-top-3.',
};

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

function runForward({
  now = Date.now(),
  barsBySym,
  dailyBySym,
  fileMtimes = null,
  startMs = START_MS,
  write = false,
  statePath = STATE_PATH,
} = {}) {
  const freshness = freshnessReport({ barsBySym, dailyBySym, now, fileMtimes });
  if (freshness.status !== 'OK') return { status: 'STALE_DATA', freshness };

  const res = runPortfolio(barsBySym, {
    allowShort: true,
    startMs,
    makeStrat: (sym, bars, ind) => squeezeBreakoutStrat(bars, ind),
    maxHoldBars: MAX_HOLD_BARS,
    ...FUT,
  });

  const dependence = topWinnerDependence(res.trades);
  const payload = buildPayload(res, {
    strategy: 'Volatility-squeeze breakout, 4H, BTC+ETH shared paper account (standalone forward test)',
    rules: '4H volatility squeeze then breakout: for the 6 closed bars before the breakout, ATR14% and the 20-bar bandwidth each had to sit at or below 80% of their own 50-bar mean; the latest closed bar closes above the prior 10-bar high (long) or below the prior 10-bar low (short); exit on close through the opposite 10-bar channel or at 180 bars; 2.5xATR14 stop; 0.75% risk/trade; max 2 positions; futures costs',
    paperStart: new Date(startMs).toISOString(),
    startEquity: START_EQUITY,
    killRule: 'Review at 30 closed trades; continue only if net R > 0 and ex-top-3 avg R > 0; halt if drawdown > 25% or 15 consecutive losers; no retuning',
    reference: REFERENCE,
    now,
    daysTotal: 90,
    extra: {
      candidate: 'SQUEEZE_BREAKOUT',
      strategyVersion: STRATEGY_VERSION,
      strategyFile: 'scripts/v2_squeeze.js',
      strategyFileSha256: STRATEGY_SHA256,
      preRegistration: 'analysis/STRATEGY_CHOOSER_V2.md',
      reviewCheckpointTrades: REVIEW_CHECKPOINT_TRADES,
      rBasis: 'actual (pnl / capital actually risked); no historical reference table',
      universe: ['BTC', 'ETH'],
      timeframe: '4H',
      costs: { ...FUT },
      sizing: { riskFrac: 0.0075, maxPositions: 2, totalRiskCap: 0.015, notionalCap: 0.60, maxHoldBars: MAX_HOLD_BARS },
      topWinnerDependence: dependence,
      freshness,
      stateFile: 'data/v2/paper_squeeze_state.json',
    },
  });

  if (write) {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(payload, null, 2), 'utf8');
  }

  return { status: 'OK', freshness, res, payload, dependence, statePath };
}

function summarize(payload) {
  const s = payload.stats || {};
  const d = payload.topWinnerDependence || {};
  return {
    status: 'OK',
    asOf: payload.updatedAt,
    paperStart: payload.paperStart,
    equity: payload.equity,
    closed: s.closed,
    open: s.open,
    netR: s.totalR,
    expectancyR: s.expectancyR,
    winRatePct: s.winRatePct,
    profitFactor: s.profitFactor,
    maxDDPct: s.maxDDPct,
    halted: payload.halted,
    sampleStatus: s.sampleStatus,
    reviewCheckpointTrades: payload.reviewCheckpointTrades,
    top1R: d.top1R,
    top3R: d.top3R,
    top1ContributionPct: d.top1ContributionPct,
    top3ContributionPct: d.top3ContributionPct,
    exTop1AvgR: d.exTop1AvgR,
    exTop3AvgR: d.exTop3AvgR,
    netRWithoutTop3: d.netRWithoutTop3,
  };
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
  console.log(`SQUEEZE_PAPER ${s.status} ${s.asOf}`);
  console.log(`  start ${s.paperStart} | equity $${s.equity} | closed ${s.closed} | open ${s.open}`);
  console.log(`  net R ${s.netR} | avg R ${s.expectancyR} | max DD ${s.maxDDPct}% | win ${s.winRatePct}% | PF ${s.profitFactor}`);
  console.log(`  top-1 contribution ${s.top1ContributionPct}% | top-3 contribution ${s.top3ContributionPct}% | ex-top-3 avg R ${s.exTop3AvgR}`);
  if (s.halted) console.log('  HALTED — review required (kill rule)');
  console.log(`  review checkpoint: ${s.reviewCheckpointTrades} closed trades (not proof of an edge)`);
  console.log(`  state data/v2/paper_squeeze_state.json`);
}

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : null;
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
    console.error('No state written. Refresh data/live with:');
    console.error('  node scripts/fetch_history.js --live --intervals 4h');
    console.error('  node scripts/fetch_history.js --live --intervals 1d');
    process.exitCode = 2;
    return;
  }

  const freshness = freshnessReport({ barsBySym, dailyBySym, now, fileMtimes });
  if (freshness.status !== 'OK') {
    console.error('STALE_DATA');
    printFreshness(freshness);
    console.error('No state written; a missing candle is not a no-signal result.');
    console.error('Refresh data/live with:');
    console.error('  node scripts/fetch_history.js --live --intervals 4h');
    console.error('  node scripts/fetch_history.js --live --intervals 1d');
    if (!noWrite && !checkOnly) {
      appendRunLog({ at: iso(now), status: 'STALE_DATA', freshness }, RUN_LOG_PATH);
    }
    process.exitCode = 2;
    return;
  }

  if (checkOnly) {
    printFreshness(freshness);
    console.log('OK: closed candles are fresh.');
    return;
  }

  const out = runForward({ now, barsBySym, dailyBySym, fileMtimes, write: !noWrite });
  if (out.status !== 'OK') {
    console.error('STALE_DATA');
    printFreshness(out.freshness);
    console.error('No state written.');
    if (!noWrite) appendRunLog({ at: iso(now), status: 'STALE_DATA', freshness: out.freshness }, RUN_LOG_PATH);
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
    appendRunLog({ at: iso(now), ...summary }, RUN_LOG_PATH);
    console.log(`run log appended: data/v2/paper_squeeze_runs.jsonl`);
  }
}

if (require.main === module) main();

module.exports = {
  START_MS,
  START_ISO,
  STATE_PATH,
  RUN_LOG_PATH,
  STRATEGY_VERSION,
  STRATEGY_SHA256,
  REVIEW_CHECKPOINT_TRADES,
  runForward,
  summarize,
};

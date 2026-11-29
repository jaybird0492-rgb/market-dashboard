// Failed-breakout reversal — standalone local paper forward test.
//
// LOCAL ONLY. This script:
//   - reads closed BTC/ETH 4H and daily candles from data/live/;
//   - refuses to run on stale or gapped candles (prints STALE_DATA, exit 2);
//   - reuses failedBreakoutStrat, runPortfolio, and buildPayload unchanged;
//   - writes only data/v2/paper_rev_state.json and data/v2/paper_rev_runs.jsonl;
//   - never writes web/data, never touches the daily/4H Donchian state files,
//     and never calls a model or places an order.
//
// Pre-registration: analysis/REVERSAL_PAPER.md
//
// Usage:
//   node scripts/v2_paper_rev.js              # check freshness, run, write state
//   node scripts/v2_paper_rev.js --check      # freshness check only, no writes
//   node scripts/v2_paper_rev.js --no-write   # run and print, no writes
//   node scripts/v2_paper_rev.js --json       # print the full payload
//   node scripts/v2_paper_rev.js --now 2026-11-27T16:03:00Z

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { smaArr } = require('./v2_backtest');
const { runPortfolio } = require('./v2_portfolio');
const { buildPayload, START_EQUITY } = require('./v2_paperlib');
const { failedBreakoutStrat } = require('./v2_failedbreakout');
const { FUT } = require('./v2_timeframes');

const H4 = 144e5;
const DAY = 864e5;

const LIVE_DIR = path.join(__dirname, '..', 'data', 'live');
const STATE_PATH = path.join(__dirname, '..', 'data', 'v2', 'paper_rev_state.json');
const RUN_LOG_PATH = path.join(__dirname, '..', 'data', 'v2', 'paper_rev_runs.jsonl');

// Pre-registered in analysis/REVERSAL_PAPER.md before the first forward trade.
const START_MS = Date.parse('2026-11-27T16:00:00Z');
const START_ISO = new Date(START_MS).toISOString();
const STRATEGY_VERSION = 'failed-breakout-reversal@683dd1b';
const STRATEGY_FILE = path.join(__dirname, 'v2_failedbreakout.js');
const STRATEGY_SHA256 = fs.existsSync(STRATEGY_FILE)
  ? crypto.createHash('sha256').update(fs.readFileSync(STRATEGY_FILE)).digest('hex')
  : null;

const MAX_HOLD_BARS = 360;
const REVIEW_CHECKPOINT_TRADES = 30;

const REFERENCE = {
  label: 'Historical standalone reversal (analysis/SELECTOR_PROTOTYPE.md); not a forward result',
  development: { trades: 109, winRatePct: 7.3, avgR: 0.30, exTop3AvgR: -0.30, netRetPct: 19.0, maxDDPct: -15.2 },
  holdout: { trades: 110, winRatePct: 10.0, avgR: 0.18, exTop3AvgR: -0.10, netRetPct: 15.6, maxDDPct: -19.8 },
  note: '30 closed trades is a review checkpoint, not proof of an edge. Judge on ex-top-3.',
};

const r2 = (v) => (Number.isFinite(v) ? +v.toFixed(2) : null);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

// Latest bar that should have closed by `now`.
// A bar opened at t closes at t + tf. At 16:03Z, the latest closed 4H open is
// 12:00Z and the latest closed daily open is yesterday 00:00Z.
function expectedLatestOpen(now, tfMs) {
  return Math.floor(now / tfMs) * tfMs - tfMs;
}

function loadCsv(file) {
  const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(1);
  return lines
    .map((line) => {
      const p = line.split(',');
      return { t: Date.parse(p[0]), open: +p[1], high: +p[2], low: +p[3], close: +p[4] };
    })
    .filter((b) => Number.isFinite(b.t) && b.close > 0)
    .sort((a, b) => a.t - b.t);
}

function loadLiveBars(sym, tf) {
  const file = path.join(LIVE_DIR, `${sym}_${tf}_live.csv`);
  if (!fs.existsSync(file)) throw new Error(`missing live candle file: ${file}`);
  return loadCsv(file);
}

function liveFileMtime(sym, tf) {
  const file = path.join(LIVE_DIR, `${sym}_${tf}_live.csv`);
  return fs.existsSync(file) ? fs.statSync(file).mtimeMs : null;
}

function closedBars(bars, tfMs, now) {
  return bars.filter((b) => b.t + tfMs <= now);
}

// Freshness is judged from candle close times, never from web/data JSON stamps.
function seriesFreshness(sym, tf, bars, now, fileMtimeMs = null) {
  const tfMs = tf === '4h' ? H4 : DAY;
  const minBars = tf === '4h' ? 225 : 200;
  const tail = tf === '4h' ? 50 : 30;
  const latest = bars.length ? bars[bars.length - 1].t : null;
  const latestClose = Number.isFinite(latest) ? latest + tfMs : null;
  const expected = expectedLatestOpen(now, tfMs);

  const gaps = [];
  const start = Math.max(1, bars.length - tail);
  for (let k = start; k < bars.length; k++) {
    const diff = bars[k].t - bars[k - 1].t;
    if (diff !== tfMs) {
      gaps.push({ from: iso(bars[k - 1].t), to: iso(bars[k].t), diffHours: diff / 36e5 });
    }
  }

  const seen = new Set();
  const duplicates = [];
  for (const b of bars) {
    if (seen.has(b.t)) duplicates.push(iso(b.t));
    else seen.add(b.t);
  }

  const reasons = [];
  if (bars.length < minBars) reasons.push(`only ${bars.length} closed ${tf} bars; need ${minBars}`);
  if (latest !== expected) {
    reasons.push(`latest closed ${tf} bar ${iso(latest) || 'none'} != expected ${iso(expected)}`);
  }
  if (gaps.length) reasons.push(`${gaps.length} gap(s) in the last ${tail} ${tf} bars`);
  if (duplicates.length) reasons.push(`${duplicates.length} duplicate ${tf} timestamp(s)`);
  if (Number.isFinite(fileMtimeMs) && latestClose !== null && fileMtimeMs < latestClose) {
    reasons.push(`candle file written ${iso(fileMtimeMs)}, before the latest closed ${tf} bar finished at ${iso(latestClose)}; refresh data/live`);
  }

  return {
    sym,
    tf,
    rows: bars.length,
    minBars,
    latest: iso(latest),
    latestClose: iso(latestClose),
    expected: iso(expected),
    fileMtime: iso(fileMtimeMs),
    stale: reasons.length > 0,
    reasons,
    gaps,
    duplicates,
  };
}

function freshnessReport({ barsBySym, dailyBySym, now, fileMtimes = null }) {
  const symbols = {};
  const reasons = [];
  for (const sym of ['BTC', 'ETH']) {
    const mt = (fileMtimes && fileMtimes[sym]) || {};
    const h4 = seriesFreshness(sym, '4h', barsBySym[sym] || [], now, mt.h4);
    const daily = seriesFreshness(sym, '1d', dailyBySym[sym] || [], now, mt.daily);
    symbols[sym] = { h4, daily };
    for (const r of h4.reasons) reasons.push(`${sym} 4H: ${r}`);
    for (const r of daily.reasons) reasons.push(`${sym} daily: ${r}`);
  }
  return {
    status: reasons.length ? 'STALE_DATA' : 'OK',
    checkedAt: iso(now),
    expected: { h4: iso(expectedLatestOpen(now, H4)), daily: iso(expectedLatestOpen(now, DAY)) },
    symbols,
    reasons,
  };
}

// Exact same branch order as dailyGateFactory in scripts/v2_timeframes.js.
// This copy exists because dailyGateFactory reads data/history (which can lag
// the live 4H feed); the forward test must gate on closed live daily candles.
function buildReversalGate(dailyBars) {
  const closes = dailyBars.map((b) => b.close);
  const s50 = smaArr(closes, 50);
  const s200 = smaArr(closes, 200);
  return (t) => {
    let lo = 0, hi = dailyBars.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (dailyBars[mid].t + DAY <= t) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (ans < 0 || s200[ans] === null) return null;
    const px = dailyBars[ans].close;
    let long, short;
    if (px > s50[ans]) { long = true; short = false; }
    else if (px < s200[ans]) { long = false; short = true; }
    else { long = true; short = true; }
    return {
      long,
      short,
      px,
      sma50: s50[ans],
      sma200: s200[ans],
      at: new Date(dailyBars[ans].t).toISOString().slice(0, 10),
    };
  };
}

function topWinnerDependence(trades) {
  const rs = (trades || [])
    .map((t) => (Number.isFinite(t.rMultipleActual) ? t.rMultipleActual : t.rMultiple))
    .filter(Number.isFinite);
  const n = rs.length;
  if (!n) {
    return {
      n: 0,
      totalR: 0,
      top1R: null,
      top3R: null,
      top1ContributionPct: null,
      top3ContributionPct: null,
      exTop1AvgR: null,
      exTop3AvgR: null,
      netRWithoutTop1: null,
      netRWithoutTop3: null,
    };
  }
  const sorted = [...rs].sort((a, b) => b - a);
  const total = sum(rs);
  const top1 = sorted[0];
  const top3 = sum(sorted.slice(0, 3));
  const ex1 = sorted.slice(1);
  const ex3 = sorted.slice(3);
  return {
    n,
    totalR: r2(total),
    top1R: r2(top1),
    top3R: r2(top3),
    top1ContributionPct: total > 0 ? r2((top1 / total) * 100) : null,
    top3ContributionPct: total > 0 ? r2((top3 / total) * 100) : null,
    exTop1AvgR: ex1.length ? r2(mean(ex1)) : null,
    exTop3AvgR: ex3.length ? r2(mean(ex3)) : null,
    netRWithoutTop1: r2(total - top1),
    netRWithoutTop3: r2(total - top3),
  };
}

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
    makeStrat: (sym, bars, ind) => {
      const gate = buildReversalGate(dailyBySym[sym]);
      return failedBreakoutStrat(bars, ind, gate);
    },
    maxHoldBars: MAX_HOLD_BARS,
    ...FUT,
  });

  const dependence = topWinnerDependence(res.trades);
  const payload = buildPayload(res, {
    strategy: 'Failed-breakout reversal, 4H, BTC+ETH shared paper account (standalone forward test)',
    rules: '4H failed-breakout reversal: close outside prior 20-bar Donchian range, then a close back inside the frozen range within 3 completed 4H bars; reversal direction; daily gate (long > daily SMA50, short < daily SMA200, both in band) + native 4H SMA200; exit on close back beyond the frozen failed level; 2.5xATR stop; 0.75% risk/trade; max 2 positions; max hold 360 4H bars; futures costs',
    paperStart: new Date(startMs).toISOString(),
    startEquity: START_EQUITY,
    killRule: 'Review at 30 closed trades; continue only if net R > 0 and ex-top-3 avg R > 0; halt if drawdown > 25% or 15 consecutive losers; no retuning',
    reference: REFERENCE,
    now,
    daysTotal: 90,
    extra: {
      candidate: 'FAILED_BREAKOUT_REVERSAL',
      strategyVersion: STRATEGY_VERSION,
      strategyFile: 'scripts/v2_failedbreakout.js',
      strategyFileSha256: STRATEGY_SHA256,
      preRegistration: 'analysis/REVERSAL_PAPER.md',
      reviewCheckpointTrades: REVIEW_CHECKPOINT_TRADES,
      rBasis: 'actual (pnl / capital actually risked); historical reference table is nominal R',
      universe: ['BTC', 'ETH'],
      timeframe: '4H',
      costs: { ...FUT },
      sizing: { riskFrac: 0.0075, maxPositions: 2, totalRiskCap: 0.015, notionalCap: 0.60, maxHoldBars: MAX_HOLD_BARS },
      topWinnerDependence: dependence,
      freshness,
      stateFile: 'data/v2/paper_rev_state.json',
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

function appendRunLog(entry, logPath = RUN_LOG_PATH) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\n', 'utf8');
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
  console.log(`REVERSAL_PAPER ${s.status} ${s.asOf}`);
  console.log(`  start ${s.paperStart} | equity $${s.equity} | closed ${s.closed} | open ${s.open}`);
  console.log(`  net R ${s.netR} | avg R ${s.expectancyR} | max DD ${s.maxDDPct}% | win ${s.winRatePct}% | PF ${s.profitFactor}`);
  console.log(`  top-1 contribution ${s.top1ContributionPct}% | top-3 contribution ${s.top3ContributionPct}% | ex-top-3 avg R ${s.exTop3AvgR}`);
  if (s.halted) console.log('  HALTED — review required (kill rule)');
  console.log(`  review checkpoint: ${s.reviewCheckpointTrades} closed trades (not proof of an edge)`);
  console.log(`  state data/v2/paper_rev_state.json`);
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

  const out = runForward({ now, barsBySym, dailyBySym, fileMtimes, write: !noWrite });
  if (out.status !== 'OK') {
    console.error('STALE_DATA');
    printFreshness(out.freshness);
    console.error('No state written.');
    if (!noWrite) appendRunLog({ at: iso(now), status: 'STALE_DATA', freshness: out.freshness });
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
    appendRunLog({ at: iso(now), ...summary });
    console.log(`run log appended: data/v2/paper_rev_runs.jsonl`);
  }
}

if (require.main === module) main();

module.exports = {
  H4,
  DAY,
  START_MS,
  START_ISO,
  STATE_PATH,
  RUN_LOG_PATH,
  STRATEGY_VERSION,
  STRATEGY_SHA256,
  REVIEW_CHECKPOINT_TRADES,
  expectedLatestOpen,
  loadCsv,
  loadLiveBars,
  liveFileMtime,
  closedBars,
  seriesFreshness,
  freshnessReport,
  buildReversalGate,
  topWinnerDependence,
  runForward,
  summarize,
  appendRunLog,
};

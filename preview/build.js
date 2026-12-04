// LOCAL PREVIEW BUILDER — untracked, not deployed.
// Reads committed/public paper payloads (origin/main) + local live candles,
// runs a labelled historical Failed-Breakout-Reversal replay through the REAL
// failedBreakoutStrat + runPortfolio, and emits a self-contained preview/index.html.
// It never writes web/data, data/v2, or any deployed file.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const { loadLiveBars, closedBars, buildReversalGate, freshnessReport, H4, DAY } = require('../scripts/v2_paper_rev');
const { runPortfolio } = require('../scripts/v2_portfolio');
const { failedBreakoutStrat } = require('../scripts/v2_failedbreakout');
const { FUT } = require('../scripts/v2_timeframes');
const { smaArr } = require('../scripts/v2_backtest');

const ROOT = path.join(__dirname, '..');
const NOW = Date.now();
const DEPLOY = process.argv.includes('--deploy');
const OUT_HTML = DEPLOY ? path.join(ROOT, 'web', 'preview.html') : path.join(__dirname, 'index.html');

const gitJson = (p) => JSON.parse(execSync(`git show origin/main:${p}`, { cwd: ROOT, maxBuffer: 80 * 1024 * 1024 }).toString('utf8'));
const iso = (ms) => new Date(ms).toISOString();
const r2 = (v) => (Number.isFinite(v) ? +v.toFixed(2) : null);

// ---------- data ----------
const daily = gitJson('web/data/v2.json');
const h4 = gitJson('web/data/v2_4h.json');
const chooser = gitJson('web/data/chooser.json');

const candles4h = {};
const candles1d = {};
for (const sym of ['BTC', 'ETH']) {
  candles4h[sym] = closedBars(loadLiveBars(sym, '4h'), H4, NOW);
  candles1d[sym] = closedBars(loadLiveBars(sym, '1d'), DAY, NOW);
}
const freshness = freshnessReport({ barsBySym: candles4h, dailyBySym: candles1d, now: NOW });
if (freshness.status !== 'OK') throw new Error('stale local candles: ' + JSON.stringify(freshness.reasons));

// ---------- replay (real logic) ----------
const REPLAY_START = Date.parse('2026-03-24T00:00:00Z');
const replay = runPortfolio(candles4h, {
  allowShort: true,
  startMs: REPLAY_START,
  makeStrat: (sym, bars, ind) => failedBreakoutStrat(bars, ind, buildReversalGate(candles1d[sym])),
  maxHoldBars: 360,
  ...FUT,
});
const replayTrades = replay.trades.map((t) => ({
  sym: t.sym,
  side: t.dir > 0 ? 'LONG' : 'SHORT',
  entryT: iso(t.entryT),
  exitT: iso(t.exitT),
  entry: r2(t.entryFill),
  stop: r2(t.stop),
  exit: r2(t.exitFill),
  reason: t.reason,
  r: r2(t.rMultipleActual),
  bars: t.barsHeld,
  pnl: r2(t.pnl),
}));
const replayOpen = replay.openPositions.map((p) => ({
  sym: p.sym,
  side: p.dir > 0 ? 'LONG' : 'SHORT',
  entryT: iso(p.entryT),
  entry: r2(p.entryFill),
  stop: r2(p.stop),
  mark: r2(p.mark),
  unrealR: r2(p.unrealR),
}));

// Chosen illustrative replay trade: a clean single-bar SIGNAL failure.
const REPLAY_PICK = replayTrades.find((t) => t.sym === 'BTC' && t.entryT === '2026-10-28T16:00:00.000Z')
  || replayTrades[replayTrades.length - 1];

// ---------- chooser signal details ----------
function decisionChecks(sym) {
  const c = chooser.symbols[sym].context;
  const d = chooser.symbols[sym].decision;
  const sign = (v) => (v > 0 ? 1 : v < 0 ? -1 : 0);
  const dailySign = sign(c.dailyCloseOverSma200Pct);
  const maSign = sign(c.dailySma50OverSma200Pct);
  const slopeSign = sign(c.sma200Slope24Pct);
  const pxSign = sign(c.closeOverSma200Pct);
  const aligned = dailySign !== 0 && dailySign === maSign && maSign === slopeSign && slopeSign === pxSign;
  const R = {
    trendSlopeMin: 0.0015, trendDailyDistMin: 0.02, trendDirectionalityMin: 0.35,
    trendAtrRankMin: 0.15, trendAtrMin: 0.006, trendAtrMax: 0.06,
    chopSlopeMax: 0.01, chopDirectionalityMax: 0.45, chopNearSmaMax: 0.06,
    chopAtrRankMin: 0.05, chopAtrRankMax: 0.85, chopAtrMin: 0.008, chopAtrMax: 0.06,
  };
  const pct = (v) => (v * 100).toFixed(2) + '%';
  const rows = [
    ['Signs aligned (daily px, SMA50/200, 4H slope, 4H px vs SMA200)', [dailySign, maSign, slopeSign, pxSign].join(' / '), 'all equal, non-zero', aligned],
    ['|4H SMA200 24-bar slope| (trend)', pct(c.sma200Slope24Pct), '>= ' + pct(R.trendSlopeMin), Math.abs(c.sma200Slope24Pct) >= R.trendSlopeMin],
    ['|daily close / daily SMA200 - 1| (trend)', pct(c.dailyCloseOverSma200Pct), '>= ' + pct(R.trendDailyDistMin), Math.abs(c.dailyCloseOverSma200Pct) >= R.trendDailyDistMin],
    ['directionality20 (trend)', c.directionality20.toFixed(2), '>= ' + R.trendDirectionalityMin, c.directionality20 >= R.trendDirectionalityMin],
    ['ATR% (trend band)', pct(c.atrPct), pct(R.trendAtrMin) + ' .. ' + pct(R.trendAtrMax), c.atrPct >= R.trendAtrMin && c.atrPct <= R.trendAtrMax],
    ['ATR rank 100 (trend)', (c.atrRank100 * 100).toFixed(0) + '%', '>= 15%', c.atrRank100 >= R.trendAtrRankMin],
    ['|4H SMA200 24-bar slope| (chop)', pct(c.sma200Slope24Pct), '< ' + pct(R.chopSlopeMax), Math.abs(c.sma200Slope24Pct) < R.chopSlopeMax],
    ['directionality20 (chop)', c.directionality20.toFixed(2), '<= ' + R.chopDirectionalityMax, c.directionality20 <= R.chopDirectionalityMax],
    ['|4H close / 4H SMA200 - 1| (chop)', pct(c.closeOverSma200Pct), '<= ' + pct(R.chopNearSmaMax), Math.abs(c.closeOverSma200Pct) <= R.chopNearSmaMax],
    ['ATR% (chop band)', pct(c.atrPct), pct(R.chopAtrMin) + ' .. ' + pct(R.chopAtrMax), c.atrPct >= R.chopAtrMin && c.atrPct <= R.chopAtrMax],
    ['ATR rank 100 (chop)', (c.atrRank100 * 100).toFixed(0) + '%', '5% .. 85%', c.atrRank100 >= R.chopAtrRankMin && c.atrRank100 <= R.chopAtrRankMax],
  ].map(([label, value, threshold, pass]) => ({ label, value, threshold, pass }));
  return { rows, aligned, decision: d };
}

const symbols = {};
for (const sym of ['BTC', 'ETH']) {
  const s = chooser.symbols[sym];
  const last = candles4h[sym][candles4h[sym].length - 1];
  const pos4h = (h4.open || []).find((p) => p.sym === sym) || null;
  const pos1d = (daily.open || []).find((p) => p.sym === sym) || null;
  symbols[sym] = {
    sym,
    price: last.close,
    lastCandleOpen: iso(last.t),
    lastCandleClose: iso(last.t + H4),
    chooserStatus: s.status,
    chooserDecisionAt: s.decision ? s.decision.at : null,
    chooserDecision: s.decision,
    fixedEngineProcessedClose: s.lastCandle ? s.lastCandle.closeT : null,
    pos4h,
    pos1d,
    checks: decisionChecks(sym),
  };
}

// ---------- chart configs ----------
function windowOf(sym, endT, bars) {
  const all = candles4h[sym];
  const end = all.findIndex((b) => b.t === Date.parse(endT));
  const e = end === -1 ? all.length - 1 : end;
  const s = Math.max(0, e - bars + 1);
  return all.slice(s, e + 1).map((b) => ({
    t: iso(b.t), open: b.open, high: b.high, low: b.low, close: b.close,
  }));
}

const paperTrades = (h4.closed || []).map((t) => ({
  sym: t.sym, side: t.side, openedAt: t.openedAt, closedAt: t.closedAt,
  entry: t.entry, exit: t.exit, r: t.r, reason: t.reason, stop: null,
  stopNote: 'Closed-trade schema does not publish the stop price.',
}));

const charts = {};
for (const sym of ['BTC', 'ETH']) {
  const ann = [];
  for (const t of paperTrades.filter((x) => x.sym === sym)) {
    ann.push({ type: 'entry', t: t.openedAt, price: t.entry, label: 'PAPER 4H entry ' + t.side, source: 'paper4h' });
    ann.push({ type: 'exit', t: t.closedAt, price: t.exit, label: 'PAPER 4H exit ' + t.reason + ' ' + (t.r > 0 ? '+' : '') + t.r + 'R', source: 'paper4h' });
  }
  const p = symbols[sym].pos4h;
  if (p) {
    ann.push({ type: 'entry', t: p.openedAt, price: p.entry, label: 'PAPER 4H open ' + p.side, source: 'paper4h' });
    ann.push({ type: 'stop', t: p.openedAt, endT: symbols[sym].lastCandleOpen, price: p.stop, label: 'PAPER 4H stop ' + p.stop, source: 'paper4h' });
  }
  charts[sym] = { sym, candles: windowOf(sym, symbols[sym].lastCandleOpen, 190), annotations: ann };
}

const replayCandles = (() => {
  const sym = REPLAY_PICK.sym;
  const all = candles4h[sym];
  const i = all.findIndex((b) => b.t === Date.parse(REPLAY_PICK.entryT));
  const s = Math.max(0, i - 28);
  const e = Math.min(all.length - 1, i + 28);
  return all.slice(s, e + 1).map((b) => ({ t: iso(b.t), open: b.open, high: b.high, low: b.low, close: b.close }));
})();
const replayAnnotations = [
  { type: 'entry', t: REPLAY_PICK.entryT, price: REPLAY_PICK.entry, label: 'REPLAY entry ' + REPLAY_PICK.side, source: 'replay' },
  { type: 'stop', t: REPLAY_PICK.entryT, endT: REPLAY_PICK.exitT, price: REPLAY_PICK.stop, label: 'REPLAY stop ' + REPLAY_PICK.stop, source: 'replay' },
  { type: 'exit', t: REPLAY_PICK.exitT, price: REPLAY_PICK.exit, label: 'REPLAY exit ' + REPLAY_PICK.reason + ' ' + (REPLAY_PICK.r > 0 ? '+' : '') + REPLAY_PICK.r + 'R', source: 'replay' },
];

const payload = {
  builtAt: new Date().toISOString(),
  asOf: NOW,
  data: {
    chooserUpdatedAt: chooser.updatedAt,
    dailyUpdatedAt: daily.updatedAt,
    h4UpdatedAt: h4.updatedAt,
    freshness,
    candlesSource: 'local data/live CSVs (refreshed by scripts/fetch_history.js --live)',
  },
  symbols,
  charts,
  paper: {
    daily: daily.open || [],
    h4open: h4.open || [],
    h4closed: h4.closed || [],
    statsDaily: daily.stats,
    stats4h: h4.stats,
    dailyEquity: daily.equity,
    dailyRealized: daily.realizedEquity,
    h4Equity: h4.equity,
    h4Realized: h4.realizedEquity,
  },
  replay: {
    start: iso(REPLAY_START),
    tradeCount: replayTrades.length,
    trades: replayTrades,
    open: replayOpen,
    pick: REPLAY_PICK,
    candles: replayCandles,
    annotations: replayAnnotations,
  },
};

// ---------- HTML ----------
const html = fs.readFileSync(path.join(__dirname, 'template.html'), 'utf8');
fs.writeFileSync(OUT_HTML, html.replace('/*__PAYLOAD__*/null', JSON.stringify(payload)), 'utf8');
console.log('wrote', OUT_HTML);
console.log('replay trades', replayTrades.length, 'pick', REPLAY_PICK.entryT, REPLAY_PICK.reason, REPLAY_PICK.r + 'R');

// v2 strategy-selector prototype — A/B/C replay over identical data.
// PAPER-ONLY PROTOTYPE (local branch strategy-selector-prototype). Writes the
// decision log but changes NO bot state, NO website, NO workflow.
//
// Variants, same BTC+ETH 4H history, same start equity ($10k), risk sizing
// (0.75% risk/trade), portfolio constraints (max 2 open, 1.5% total risk cap,
// notional cap, maxHoldBars 360), modeled costs (futures: fee 0.05%/side,
// slippage 0.02%/side, funding 0.03%/day):
//   A — current 4H Donchian alone (dual daily gate + native 4H SMA200)
//   B — failed-breakout reversal alone
//   C — selector choosing A, B, or NO_TRADE
//
// Usage: node scripts/v2_selector_replay.js [--log] [--no-tally] [--json path]
//   --log       write analysis/selector_decision_log.jsonl
//   --no-tally  skip the (slow) per-bar selector tally
//   --json      write the compact period summary JSON (default analysis/selector_periods.json)

const fs = require('fs');
const path = require('path');
const { loadBars } = require('./v2_backtest');
const { runPortfolio, portfolioStats, START_EQUITY } = require('./v2_portfolio');
const { dualGateStrat, FUT, dailyGateFactory } = require('./v2_timeframes');
const { failedBreakoutStrat: failedBreakoutStratImpl } = require('./v2_failedbreakout');
const { buildSnapshot, selectStrategy, makeSelectedStrat, H4 } = require('./v2_selector');

const MAX_HOLD_BARS = 360;
const LOG_PATH = path.join(__dirname, '..', 'analysis', 'selector_decision_log.jsonl');
// Frozen split documented in analysis/V2_VALIDATION.md: in-sample <= 2022 vs
// out-of-sample 2023+ by ENTRY date. Nothing is retuned on the holdout.
const DEV_END = Date.parse('2023-01-01T00:00:00Z');

function makeA(sym, bars, ind) { return dualGateStrat(sym)(bars, ind); }
function makeB(sym, bars, ind) { return failedBreakoutStratImpl(bars, ind, (t) => dailyGateFactory(sym)(t)); }

function runVariant(barsBySym, makeStrat) {
  const strats = {};
  const capture = (sym, bars, ind) => { const s = makeStrat(sym, bars, ind); strats[sym] = s; return s; };
  const res = runPortfolio(barsBySym, { allowShort: true, makeStrat: capture, maxHoldBars: MAX_HOLD_BARS, ...FUT });
  return { res, strats };
}

function summarize(res, barsBySym) {
  const s = portfolioStats(res, barsBySym);
  const trades = res.trades || [];
  const perCoin = {};
  for (const t of trades) {
    perCoin[t.sym] = perCoin[t.sym] || { n: 0, pnl: 0, expR: 0 };
    perCoin[t.sym].n++;
    perCoin[t.sym].pnl += t.pnl;
    perCoin[t.sym].expR += t.rMultiple;
  }
  for (const k of Object.keys(perCoin)) {
    const g = perCoin[k];
    g.expR = g.n ? g.expR / g.n : 0;
    // Attributed P&L curve for this coin (sum of its trade P&L on the shared
    // $10k account). Not a standalone account: sizing used shared equity.
    const ts = trades.filter((t) => t.sym === k).sort((a, b) => a.exitT - b.exitT);
    let cum = 0, peak = 0, dd = 0, wins = 0;
    for (const t of ts) {
      cum += t.pnl;
      if (t.pnl > 0) wins++;
      peak = Math.max(peak, cum);
      dd = Math.min(dd, (START_EQUITY + cum) / (START_EQUITY + peak) - 1);
    }
    g.ret = cum / START_EQUITY;
    g.maxDD = dd;
    g.winRate = g.n ? wins / g.n : 0;
  }
  const exp = (ts) => (ts.length ? ts.reduce((a, t) => a + t.rMultiple, 0) / ts.length : 0);
  const oos = trades.filter((t) => t.entryT >= Date.parse('2023-01-01T00:00:00Z'));
  const byStrategy = {};
  for (const t of trades) {
    const k = t.openedBy || 'UNKNOWN';
    const g = byStrategy[k] = byStrategy[k] || { n: 0, expR: 0, pnl: 0, wins: 0 };
    g.n++; g.expR += t.rMultiple; g.pnl += t.pnl; if (t.pnl > 0) g.wins++;
  }
  for (const k of Object.keys(byStrategy)) {
    const g = byStrategy[k];
    g.expR = g.n ? g.expR / g.n : 0;
    g.winRate = g.n ? g.wins / g.n : 0;
  }
  return {
    n: trades.length,
    winRate: s.winRate,
    expectancyR: s.expectancyR,
    ci95: s.ci95,
    profitFactor: s.profitFactor,
    totalRet: s.totalRet,
    cagr: s.cagr,
    maxDD: s.maxDD,
    isExpR: s.isExpR,
    isN: s.isN,
    oosExpR: s.oosExpR,
    oosN: s.oosN,
    perCoin,
    byStrategy,
  };
}

function selectionTally(barsBySym) {
  const tally = { DONCHIAN_4H: 0, FAILED_BREAKOUT_REVERSAL: 0, NO_TRADE: 0, BREAKOUT_BLOCKED: 0, FAILED_BREAKOUT: 0, FAILED_BREAKOUT_BLOCKED: 0, NO_BREAKOUT: 0, INSUFFICIENT_CLOSED_DATA: 0 };
  const decisions = [];
  const syms = Object.keys(barsBySym);
  for (const sym of syms) {
    const bars = barsBySym[sym];
    const bars1d = loadBars(sym, '1d');
    const bars1h = loadBars(sym, '1h');
    const gate = dailyGateFactory(sym);
    // Start at the strategy warmup (200) so the tally counts actionable
    // decisions rather than the pre-warmup history.
    for (let i = 200; i < bars.length; i++) {
      const utcMs = bars[i].t + H4;
      const s = buildSnapshot({ sym, bars4h: bars, bars1d, bars1h, utcMs, gate });
      const d = selectStrategy(s);
      tally[d.strategy] = (tally[d.strategy] || 0) + 1;
      tally[d.reason_code] = (tally[d.reason_code] || 0) + 1;
      decisions.push({ at: new Date(utcMs).toISOString(), barOpenT: new Date(bars[i].t).toISOString(), sym, utcDay: s.utcDay, utcHour: s.utcHour, regime: s.regime, close: s.h4 ? +s.h4.close.toFixed(2) : null, priorHigh: s.h4 ? +s.h4.priorHigh.toFixed(2) : null, priorLow: s.h4 ? +s.h4.priorLow.toFixed(2) : null, sma200_4h: s.h4 ? +s.h4.sma200_4h.toFixed(2) : null, gate: s.gate, strategy: d.strategy, outcome: d.outcome, reason_code: d.reason_code, reason: d.reason });
    }
  }
  return { tally, decisions };
}

function exTop3(trades) {
  if (trades.length <= 3) return null;
  const rest = [...trades].sort((a, b) => b.rMultiple - a.rMultiple).slice(3);
  return rest.reduce((a, t) => a + t.rMultiple, 0) / rest.length;
}

function profitFactor(trades) {
  const gp = trades.filter((t) => t.pnl > 0).reduce((a, t) => a + t.pnl, 0);
  const gl = -trades.filter((t) => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0);
  return gl > 0 ? gp / gl : Infinity;
}

function equityAt(curve, t) {
  let eq = START_EQUITY;
  for (const p of curve) { if (p.t <= t) eq = p.eq; else break; }
  return eq;
}

// One side of the frozen split. Trade metrics use ENTRY date (documented
// convention); net return / maxDD use the shared-account equity curve over the
// period's calendar window, so a dev-entered trade that exits in the holdout
// still contributes its P&L to the holdout curve.
function periodStats(res, startT, endT, startEq) {
  const trades = res.trades.filter((t) => t.entryT >= startT && t.entryT < endT);
  const curve = res.curve.filter((p) => p.t >= startT && p.t < endT);
  const eqEnd = curve.length ? curve[curve.length - 1].eq : startEq;
  let peak = startEq, dd = 0;
  for (const p of curve) {
    peak = Math.max(peak, p.eq);
    dd = Math.min(dd, p.eq / peak - 1);
  }
  const exp = (ts) => (ts.length ? ts.reduce((a, t) => a + t.rMultiple, 0) / ts.length : 0);
  const wins = trades.filter((t) => t.pnl > 0).length;
  const perCoin = {};
  for (const sym of ['BTC', 'ETH']) {
    const ts = trades.filter((t) => t.sym === sym).sort((a, b) => a.exitT - b.exitT);
    let cum = 0, p = 0, d = 0, w = 0;
    for (const t of ts) {
      cum += t.pnl;
      if (t.pnl > 0) w++;
      p = Math.max(p, cum);
      d = Math.min(d, (startEq + cum) / (startEq + p) - 1);
    }
    perCoin[sym] = {
      n: ts.length,
      winRate: ts.length ? w / ts.length : 0,
      expR: exp(ts),
      exTop3: exTop3(ts),
      ret: cum / startEq, // attributed contribution to the shared account
      maxDD: d,           // attributed additive P&L drawdown, not a standalone account
      pnl: cum,
    };
  }
  const byOpener = {};
  for (const t of trades) {
    const k = t.openedBy || 'UNKNOWN';
    const g = byOpener[k] = byOpener[k] || { n: 0, wins: 0, expR: 0, pnl: 0, trades: [] };
    g.n++;
    if (t.pnl > 0) g.wins++;
    g.expR += t.rMultiple;
    g.pnl += t.pnl;
    g.trades.push(t);
  }
  for (const k of Object.keys(byOpener)) {
    const g = byOpener[k];
    g.expR = g.n ? g.expR / g.n : 0;
    g.winRate = g.n ? g.wins / g.n : 0;
    g.ret = g.pnl / startEq;
    g.exTop3 = exTop3(g.trades);
    delete g.trades;
  }
  return {
    start: startT === -Infinity ? null : new Date(startT).toISOString(),
    end: endT === Infinity ? null : new Date(endT).toISOString(),
    startEq, endEq: eqEnd,
    ret: eqEnd / startEq - 1,
    maxDD: dd,
    n: trades.length,
    winRate: trades.length ? wins / trades.length : 0,
    expR: exp(trades),
    exTop3: exTop3(trades),
    profitFactor: profitFactor(trades),
    perCoin,
    byOpener,
  };
}

function tallyByPeriod(decisions) {
  const out = { dev: {}, holdout: {} };
  for (const d of decisions) {
    const p = Date.parse(d.at) < DEV_END ? 'dev' : 'holdout';
    out[p][d.strategy] = (out[p][d.strategy] || 0) + 1;
    out[p][d.reason_code] = (out[p][d.reason_code] || 0) + 1;
  }
  return out;
}

function pct(x) { return x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(1)}%`; }
function r2(x) { return x === null || x === undefined ? 'n/a' : x.toFixed(2); }

function printPeriod(label, st) {
  console.log(`${label}: n=${st.n} win=${pct(st.winRate)} expR=${r2(st.expR)} exTop3=${r2(st.exTop3)} PF=${st.profitFactor.toFixed(2)} ret=${pct(st.ret)} maxDD=${pct(st.maxDD)}`);
  for (const sym of ['BTC', 'ETH']) {
    const p = st.perCoin[sym];
    console.log(`   ${sym}: n=${p.n} win=${pct(p.winRate)} expR=${r2(p.expR)} exTop3=${r2(p.exTop3)} ret=${pct(p.ret)} maxDD=${pct(p.maxDD)}`);
  }
  if (Object.keys(st.byOpener).length && !Object.keys(st.byOpener).every((k) => k === 'UNKNOWN')) {
    console.log('   by opener: ' + Object.entries(st.byOpener).map(([k, v]) => `${k} n=${v.n} expR=${r2(v.expR)} exTop3=${r2(v.exTop3)} ret=${pct(v.ret)}`).join(' | '));
  }
}

function main() {
  const barsBySym = { BTC: loadBars('BTC', '4h'), ETH: loadBars('ETH', '4h') };
  const variants = {
    A: (sym, bars, ind) => dualGateStrat(sym)(bars, ind),
    B: makeB,
    C: (sym, bars, ind) => makeSelectedStrat(sym, bars, ind, selectStrategy),
  };
  const results = {};
  for (const name of ['A', 'B', 'C']) {
    const out = runVariant(barsBySym, variants[name]);
    let res = out.res;
    if (name === 'C') {
      // Tag each trade with the strategy that opened it: the last selector
      // decision on the symbol before the fill bar.
      const tagged = res.trades.map((t) => {
        const ds = (out.strats[t.sym] && out.strats[t.sym].decisions) || [];
        let last = null;
        for (const d of ds) { if (d.i < t.entryBar) last = d; else break; }
        return { ...t, openedBy: last ? last.strategy : 'UNKNOWN', openReason: last ? last.reason_code : null };
      });
      res = { ...res, trades: tagged };
    }
    results[name] = { res, stats: summarize(res, barsBySym) };
    const st = results[name].stats;
    console.log(`VARIANT ${name}: n=${st.n} win=${(st.winRate * 100).toFixed(1)}% expR=${st.expectancyR.toFixed(2)}±${st.ci95.toFixed(2)} PF=${st.profitFactor.toFixed(2)} ret=${(st.totalRet * 100).toFixed(1)}% CAGR=${(st.cagr * 100).toFixed(1)}% maxDD=${(st.maxDD * 100).toFixed(1)}% IS expR=${st.isExpR.toFixed(2)}(${st.isN}) OOS expR=${st.oosExpR.toFixed(2)}(${st.oosN})`);
    console.log(`   per coin: BTC n=${st.perCoin.BTC ? st.perCoin.BTC.n : 0} ETH n=${st.perCoin.ETH ? st.perCoin.ETH.n : 0}`);
    if (name === 'C') {
      console.log('   C by opener: ' + Object.entries(st.byStrategy).map(([k, v]) => `${k} n=${v.n} expR=${v.expR.toFixed(2)} win=${(v.winRate * 100).toFixed(1)}%`).join(' | '));
    }
  }
  // Period tables on the frozen split (analysis/V2_VALIDATION.md:
  // in-sample <= 2022 vs out-of-sample 2023+ by ENTRY date).
  for (const name of ['A', 'B', 'C']) {
    const res = results[name].res;
    const dev = periodStats(res, -Infinity, DEV_END, START_EQUITY);
    const holdoutStartEq = equityAt(res.curve, DEV_END - 1);
    const holdout = periodStats(res, DEV_END, Infinity, holdoutStartEq);
    results[name].periods = { dev, holdout };
    console.log(`\n=== ${name} — development (entries before 2023-01-01) ===`);
    printPeriod('DEV', dev);
    console.log(`=== ${name} — holdout (entries from 2023-01-01) ===`);
    printPeriod('HOLDOUT', holdout);
  }

  let tallyInfo = null;
  const skipTally = process.argv.includes('--no-tally');
  if (!skipTally) {
    tallyInfo = selectionTally(barsBySym);
    console.log('\nSELECTOR DECISION TALLY (all evaluated closed bars, i>=200):');
    for (const [k, v] of Object.entries(tallyInfo.tally)) console.log(`   ${k}: ${v}`);
    const tp = tallyByPeriod(tallyInfo.decisions);
    console.log('   dev: ' + JSON.stringify(tp.dev));
    console.log('   holdout: ' + JSON.stringify(tp.holdout));
    if (process.argv.includes('--log')) {
      fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
      fs.writeFileSync(LOG_PATH, tallyInfo.decisions.map((d) => JSON.stringify(d)).join('\n') + '\n', 'utf8');
      console.log('DECISION_LOG_WRITTEN ' + LOG_PATH);
    }
  }
  console.log('COMPARISON (pooled + per coin):');
  for (const name of ['A', 'B', 'C']) {
    const st = results[name].stats;
    const per = (k) => {
      const p = st.perCoin[k];
      return p ? `${k} n=${p.n} expR=${p.expR.toFixed(2)} ret=${(p.ret * 100).toFixed(1)}% maxDD=${(p.maxDD * 100).toFixed(1)}%` : `${k} n=0`;
    };
    console.log(`   ${name}: pooled expR=${st.expectancyR.toFixed(2)} maxDD=${(st.maxDD * 100).toFixed(1)}% ret=${(st.totalRet * 100).toFixed(1)}% | ${per('BTC')} | ${per('ETH')}`);
  }
  const jsonIdx = process.argv.indexOf('--json');
  if (jsonIdx !== -1) {
    const next = process.argv[jsonIdx + 1];
    const outPath = next && !next.startsWith('--') ? next : path.join(__dirname, '..', 'analysis', 'selector_replay.json');
    const payload = {};
    for (const name of ['A', 'B', 'C']) payload[name] = { stats: results[name].stats, periods: results[name].periods };
    payload.tallyByPeriod = tallyInfo ? tallyByPeriod(tallyInfo.decisions) : null;
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
    console.log('REPLAY_JSON_WRITTEN ' + outPath);
  }
}

if (require.main === module) main();
module.exports = { runVariant, summarize, selectionTally, main };

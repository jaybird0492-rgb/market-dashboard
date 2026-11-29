// Experimental Strategy Chooser — controlled demo harness.
//
// FIXTURES ONLY. Everything produced here is labelled DEMO and is written to
// data/v2/chooser_demo_report.json, never to web/data/chooser.json. It must
// never be read as a current signal or as a forward result.
//
// It drives the SAME code paths as the paper runner:
//   runChooser() -> buildChooserPayload() -> verifyPayload()
// with deterministic synthetic candles and labelled stub entry detectors, so
// each required behaviour can be observed without pretending a fixture is
// live data.
//
// Cases:
//   1. DONCHIAN_4H selected + LONG signal -> simulated fill
//   2. FAILED_BREAKOUT_REVERSAL selected + SHORT signal -> simulated fill
//   3. selected strategy returns NO_SIGNAL, unchosen strategy is never called
//   4. NO_TRADE runs neither entry detector
//   5. STALE_DATA is distinct from NO_TRADE
//   6. rerunning the same closes adds no duplicate decisions
//
// Usage: node scripts/v2_chooser_demo.js [--json]

const fs = require('fs');
const path = require('path');

const { runChooser, buildStaleView, verifyPayload, summarize } = require('./v2_chooser_paper');
const { makeChooserStrat } = require('./v2_chooser_strat');
const { H4, DAY } = require('./v2_paper_rev');

const OUT_PATH = path.join(__dirname, '..', 'data', 'v2', 'chooser_demo_report.json');
const T0 = Date.parse('2026-01-01T00:00:00Z');
const N4 = 320;

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

function bar(t, close, rangePct) {
  return {
    t,
    open: close,
    high: close * (1 + rangePct),
    low: close * (1 - rangePct),
    close,
  };
}

function mk4h(closeFn, rangeFn = 0.0075) {
  return Array.from({ length: N4 }, (_, i) => {
    const r = typeof rangeFn === 'function' ? rangeFn(i) : rangeFn;
    return bar(T0 + i * H4, closeFn(i), r);
  });
}

function mkDailyThrough(now, closeFn, rangePct = 0.0075, n = 260) {
  const expectedOpen = Math.floor(now / DAY) * DAY - DAY;
  return Array.from({ length: n }, (_, i) => {
    const t = expectedOpen - (n - 1 - i) * DAY;
    return bar(t, closeFn(i), rangePct);
  });
}

// Deterministic synthetic series. These are shapes, not market data.
const SHAPES = {
  trendUp: (i) => 100 * Math.pow(1.0015, i),
  trendDown: (i) => 200 * Math.pow(0.9985, i),
  chop: (i) => 100 + 3 * Math.sin(i / 5),
  dailyUp: (i) => 100 * Math.pow(1.004, i),
  dailyDown: (i) => 200 * Math.pow(0.996, i),
  dailyFlat: (i) => 100 + 2 * Math.sin(i / 12),
};

// The trend fixture needs a recent volatility expansion, otherwise a perfectly
// smooth exponential trend makes the current ATR% the lowest of 100 bars and
// the chooser (correctly) refuses to call it a trend. This is a fixture shape,
// not a rule.
const trendRange = (i) => (i > 300 ? 0.02 : 0.0075);

function scenario(kind) {
  const shape4 = kind === 'donchian' ? SHAPES.trendUp
    : kind === 'reversal' ? SHAPES.chop
      : kind === 'no_trade' ? SHAPES.trendDown
        : SHAPES.trendUp;
  const shapeD = kind === 'no_trade' ? SHAPES.dailyUp
    : kind === 'reversal' ? SHAPES.dailyDown
      : SHAPES.dailyUp;
  const bars = mk4h(shape4, kind === 'donchian' ? trendRange : 0.0075);
  const last = bars[bars.length - 1];
  const now = last.t + H4 + 36e5; // one hour after the last closed 4H bar
  const daily = mkDailyThrough(now, shapeD);
  const fireIndex = bars.length - 2; // decide on the last-but-one bar; fill next open
  return {
    barsBySym: { BTC: bars, ETH: bars.map((b) => ({ ...b })) },
    dailyBySym: { BTC: daily, ETH: daily.map((b) => ({ ...b })) },
    now,
    startMs: bars[fireIndex].t,
    fireIndex,
  };
}

function stubStrategy(id, { dir, fireIndex, calls }) {
  return {
    warmup: 24,
    entryDir(i) {
      calls.push({ id, i });
      return i === fireIndex ? dir : 0;
    },
    exitHit() { return false; },
  };
}

function makeFactory({ donDir = 0, revDir = 0, fireIndex, donCalls, revCalls }) {
  return (sym, bars, ind, { dailyBars }) => makeChooserStrat(sym, bars, ind, {
    dailyBars,
    makeDonchian: () => stubStrategy('DONCHIAN_4H', { dir: donDir, fireIndex, calls: donCalls }),
    makeReversal: () => stubStrategy('FAILED_BREAKOUT_REVERSAL', { dir: revDir, fireIndex, calls: revCalls }),
  });
}

function runCase(kind, opts = {}) {
  const s = scenario(kind);
  const donCalls = [];
  const revCalls = [];
  const out = runChooser({
    now: s.now,
    barsBySym: s.barsBySym,
    dailyBySym: s.dailyBySym,
    startMs: s.startMs,
    previousState: opts.previousState || null,
    strategyFactory: makeFactory({ ...opts, fireIndex: s.fireIndex, donCalls, revCalls }),
  });
  return { s, out, donCalls, revCalls };
}

function decisionOf(out, sym = 'BTC') {
  return (out.decisions || []).find((d) => d.sym === sym) || null;
}

function firstTrade(out) {
  const p = out.payload || {};
  return (p.open || [])[0] || (p.closed || [])[0] || null;
}

function runDemo() {
  const report = {
    demo: true,
    label: 'DEMO FIXTURES — NOT CURRENT SIGNALS — NOT FORWARD RESULTS',
    generatedAt: new Date().toISOString(),
    cases: {},
  };

  // 1. Donchian selected + LONG signal -> fill.
  {
    const { s, out, donCalls, revCalls } = runCase('donchian', { donDir: 1 });
    const d = decisionOf(out);
    const t = firstTrade(out);
    report.cases.donchianSignal = {
      expected: 'DONCHIAN_4H selected, LONG signal, simulated fill',
      status: out.status,
      decision: d && { strategy: d.strategy, reason_code: d.reason_code, entryResult: d.entryResult, signalState: d.signalState },
      donchianEntryCalls: donCalls.length,
      reversalEntryCalls: revCalls.length,
      fill: t && { sym: t.sym, side: t.side, openedAt: t.openedAt, entry: t.entry, catchUpSimulation: t.catchUpSimulation },
      verify: out.payload ? verifyPayload(out.payload) : ['no payload'],
      _fixtureNow: iso(s.now),
    };
  }

  // 2. Reversal selected + SHORT signal -> fill.
  {
    const { s, out, donCalls, revCalls } = runCase('reversal', { revDir: -1 });
    const d = decisionOf(out);
    const t = firstTrade(out);
    report.cases.reversalSignal = {
      expected: 'FAILED_BREAKOUT_REVERSAL selected, SHORT signal, simulated fill',
      status: out.status,
      decision: d && { strategy: d.strategy, reason_code: d.reason_code, entryResult: d.entryResult, signalState: d.signalState },
      donchianEntryCalls: donCalls.length,
      reversalEntryCalls: revCalls.length,
      fill: t && { sym: t.sym, side: t.side, openedAt: t.openedAt, entry: t.entry, catchUpSimulation: t.catchUpSimulation },
      verify: out.payload ? verifyPayload(out.payload) : ['no payload'],
      _fixtureNow: iso(s.now),
    };
  }

  // 3. Selected strategy returns NO_SIGNAL; no fallback.
  {
    const { out, donCalls, revCalls } = runCase('donchian', { donDir: 0, revDir: -1 });
    const d = decisionOf(out);
    report.cases.selectedNoSignal = {
      expected: 'DONCHIAN_4H selected, NO_SIGNAL, reversal never called',
      status: out.status,
      decision: d && { strategy: d.strategy, reason_code: d.reason_code, entryResult: d.entryResult, signalState: d.signalState },
      donchianEntryCalls: donCalls.length,
      reversalEntryCalls: revCalls.length,
      fallbackUsed: revCalls.length > 0,
      verify: out.payload ? verifyPayload(out.payload) : ['no payload'],
    };
  }

  // 4. NO_TRADE runs neither entry detector.
  {
    const { out, donCalls, revCalls } = runCase('no_trade', { donDir: 1, revDir: -1 });
    const d = decisionOf(out);
    report.cases.noTrade = {
      expected: 'NO_TRADE, neither entry detector called',
      status: out.status,
      decision: d && { strategy: d.strategy, reason_code: d.reason_code, entryResult: d.entryResult, signalState: d.signalState },
      donchianEntryCalls: donCalls.length,
      reversalEntryCalls: revCalls.length,
      verify: out.payload ? verifyPayload(out.payload) : ['no payload'],
    };
  }

  // 5. STALE_DATA distinct from NO_TRADE.
  {
    const ok = runCase('no_trade', { donDir: 1, revDir: -1 });
    const prev = ok.out.payload
      ? { payload: ok.out.payload, decisions: ok.out.decisions, lastGoodAt: iso(ok.s.now) }
      : null;
    const staleNow = ok.s.now + 3 * DAY; // no fresh candles for this clock
    const freshness = {
      status: 'STALE_DATA',
      checkedAt: iso(staleNow),
      expected: { h4: iso(Math.floor(staleNow / H4) * H4 - H4), daily: iso(Math.floor(staleNow / DAY) * DAY - DAY) },
      symbols: {},
      reasons: ['DEMO: latest closed candle is older than the clock expects'],
    };
    const stale = buildStaleView({ freshness, now: staleNow, previousState: prev });
    report.cases.staleVsNoTrade = {
      expected: 'NO_TRADE (OK, a market decision) is distinct from STALE_DATA (no decision)',
      noTrade: { status: ok.out.status, strategy: decisionOf(ok.out).strategy, reason_code: decisionOf(ok.out).reason_code },
      stale: {
        status: stale.status,
        reasons: stale.reasons,
        symbolStatus: stale.symbols.BTC.status,
        note: stale.note,
      },
      distinct: ok.out.status !== stale.status && decisionOf(ok.out).strategy === 'NO_TRADE',
      verifyStale: verifyPayload(stale),
    };
  }

  // 6. Rerun adds no duplicate decisions.
  {
    const first = runCase('donchian', { donDir: 1 });
    const state = {
      payload: first.out.payload,
      decisions: first.out.decisions,
      lastGoodAt: iso(first.s.now),
    };
    const second = runCase('donchian', { donDir: 1, previousState: state });
    const keys = second.out.decisions.map((d) => d.key);
    report.cases.rerunNoDuplicate = {
      expected: 'same closes reprocessed, zero new decisions, unique keys',
      firstRunDecisions: first.out.decisions.length,
      secondRunDecisions: second.out.decisions.length,
      addedOnRerun: second.out.added,
      uniqueKeys: new Set(keys).size === keys.length,
      verify: second.out.payload ? verifyPayload(second.out.payload) : ['no payload'],
    };
  }

  report.summary = {
    donchianSignal: report.cases.donchianSignal.decision,
    reversalSignal: report.cases.reversalSignal.decision,
    selectedNoSignal: report.cases.selectedNoSignal.decision,
    noTrade: report.cases.noTrade.decision,
    staleVsNoTrade: report.cases.staleVsNoTrade.distinct,
    rerunNoDuplicate: report.cases.rerunNoDuplicate.addedOnRerun === 0
      && report.cases.rerunNoDuplicate.uniqueKeys,
  };
  report.allPassed = Object.values(report.cases).every((c) => {
    if (Array.isArray(c.verify)) return c.verify.length === 0;
    if (Array.isArray(c.verifyStale)) return c.verifyStale.length === 0;
    return true;
  })
    && report.cases.donchianSignal.decision?.strategy === 'DONCHIAN_4H'
    && report.cases.donchianSignal.decision?.entryResult === 'LONG'
    && report.cases.donchianSignal.fill
    && report.cases.reversalSignal.decision?.strategy === 'FAILED_BREAKOUT_REVERSAL'
    && report.cases.reversalSignal.decision?.entryResult === 'SHORT'
    && report.cases.reversalSignal.fill
    && report.cases.selectedNoSignal.decision?.entryResult === 'NO_SIGNAL'
    && report.cases.selectedNoSignal.reversalEntryCalls === 0
    && report.cases.noTrade.decision?.strategy === 'NO_TRADE'
    && report.cases.noTrade.donchianEntryCalls === 0
    && report.cases.noTrade.reversalEntryCalls === 0
    && report.cases.staleVsNoTrade.distinct
    && report.cases.rerunNoDuplicate.addedOnRerun === 0
    && report.cases.rerunNoDuplicate.uniqueKeys;
  return report;
}

function printReport(r) {
  console.log(r.label);
  console.log(`generated ${r.generatedAt}\n`);
  for (const [name, c] of Object.entries(r.cases)) {
    console.log(`[${name}] ${c.expected}`);
    if (c.decision) console.log(`  decision: ${c.decision.strategy} ${c.decision.reason_code} -> entry ${c.decision.entryResult} (${c.decision.signalState})`);
    if (c.noTrade) console.log(`  no-trade: ${c.noTrade.status} ${c.noTrade.strategy} ${c.noTrade.reason_code}`);
    if (c.stale) console.log(`  stale:    ${c.stale.status} ${c.stale.symbolStatus} | ${c.stale.reasons.join('; ')}`);
    if (c.donchianEntryCalls !== undefined) console.log(`  entry calls: donchian=${c.donchianEntryCalls} reversal=${c.reversalEntryCalls}`);
    if (c.fill) console.log(`  fill: ${c.fill.side} ${c.fill.sym} @ ${c.fill.entry} opened ${c.fill.openedAt} catchUp=${c.fill.catchUpSimulation}`);
    if (c.firstRunDecisions !== undefined) console.log(`  decisions: first=${c.firstRunDecisions} second=${c.secondRunDecisions} added=${c.addedOnRerun} unique=${c.uniqueKeys}`);
    if (c.distinct !== undefined) console.log(`  distinct=${c.distinct}`);
    console.log('');
  }
  console.log(`ALL PASSED: ${r.allPassed}`);
}

function main() {
  const report = runDemo();
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), 'utf8');
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    printReport(report);
    console.log(`report: data/v2/chooser_demo_report.json`);
  }
  if (!report.allPassed) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = { runDemo, scenario, makeFactory, OUT_PATH };

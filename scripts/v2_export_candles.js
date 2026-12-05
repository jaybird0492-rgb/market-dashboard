// Bounded 4H candle export for the chart-first dashboard.
//
// The chart must draw the same timestamped candles the paper engine used. This
// script reads the same data/live CSVs, filters to closed bars only, and uses
// the chooser run's `updatedAt` as the cutoff when it is available. That makes
// a candle snapshot line up with the published chooser snapshot even if the
// export runs a few seconds later.
//
// It never writes accounts or decisions. Output: web/data/candles.json.
//
// Usage:
//   node scripts/v2_export_candles.js
//   node scripts/v2_export_candles.js --now 2026-12-04T02:16:09Z
//   node scripts/v2_export_candles.js --check
const fs = require('fs');
const path = require('path');

const { loadLiveBars, closedBars, H4 } = require('./v2_paper_rev');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'web', 'data', 'candles.json');
const CHOOSER = path.join(ROOT, 'web', 'data', 'chooser.json');
const MAX_BARS = 300;

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const r = (v) => (Number.isFinite(v) ? +v.toFixed(8) : null);

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : null;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function chooseCutoff(explicit) {
  if (explicit) {
    const ms = Date.parse(explicit);
    if (!Number.isFinite(ms)) throw new Error(`invalid --now value: ${explicit}`);
    return { ms, source: '--now' };
  }
  const chooser = readJson(CHOOSER);
  if (chooser && chooser.updatedAt) {
    const ms = Date.parse(chooser.updatedAt);
    if (Number.isFinite(ms)) return { ms, source: 'chooser.updatedAt' };
  }
  return { ms: Date.now(), source: 'clock' };
}

function assertBar(b, sym, i) {
  if (!Number.isFinite(b.t) || !Number.isFinite(b.open) || !Number.isFinite(b.high)
    || !Number.isFinite(b.low) || !Number.isFinite(b.close) || b.close <= 0) {
    throw new Error(`${sym} bar ${i} has invalid OHLC`);
  }
  if (b.high < Math.max(b.open, b.close) || b.low > Math.min(b.open, b.close)) {
    throw new Error(`${sym} bar ${i} has impossible OHLC range`);
  }
}

function buildCandlePayload({ now, source = 'clock', symbols = ['BTC', 'ETH'], maxBars = MAX_BARS } = {}) {
  const cutoff = Number.isFinite(now) ? now : Date.now();
  const out = {
    schema: 1,
    updatedAt: iso(Date.now()),
    cutoff: iso(cutoff),
    cutoffSource: source,
    timeframe: '4H',
    source: 'data/live/{SYM}_4h_live.csv (closed bars only)',
    maxBars,
    symbols: {},
  };
  for (const sym of symbols) {
    const all = loadLiveBars(sym, '4h');
    const closed = closedBars(all, H4, cutoff);
    if (!closed.length) throw new Error(`${sym}: no closed 4H bars at ${iso(cutoff)}`);
    const tail = closed.slice(-maxBars);
    tail.forEach((b, i) => assertBar(b, sym, i));
    for (let i = 1; i < tail.length; i++) {
      if (tail[i].t <= tail[i - 1].t) throw new Error(`${sym}: bars not strictly increasing at ${i}`);
    }
    const last = tail[tail.length - 1];
    out.symbols[sym] = {
      sym,
      count: tail.length,
      firstOpen: iso(tail[0].t),
      lastOpen: iso(last.t),
      lastClose: iso(last.t + H4),
      lastPrice: r(last.close),
      bars: tail.map((b) => ({
        t: iso(b.t),
        o: r(b.open),
        h: r(b.high),
        l: r(b.low),
        c: r(b.close),
      })),
    };
  }
  return out;
}

function verifyCandlePayload(payload) {
  const failures = [];
  const fail = (m) => failures.push(m);
  if (!payload || payload.schema !== 1) fail('schema must be 1');
  if (!payload.updatedAt || !payload.cutoff) fail('missing updatedAt/cutoff');
  for (const sym of ['BTC', 'ETH']) {
    const s = payload.symbols && payload.symbols[sym];
    if (!s) { fail(`missing ${sym}`); continue; }
    if (!Array.isArray(s.bars) || s.bars.length < 2) fail(`${sym}: too few bars`);
    if (!Number.isFinite(s.lastPrice)) fail(`${sym}: lastPrice`);
    if (!s.lastClose) fail(`${sym}: lastClose`);
    if (s.bars.length) {
      const last = s.bars[s.bars.length - 1];
      if (last.t !== s.lastOpen) fail(`${sym}: lastOpen mismatch`);
      if (+last.c !== s.lastPrice) fail(`${sym}: lastPrice mismatch`);
    }
    for (let i = 0; i < (s.bars || []).length; i++) {
      const b = s.bars[i];
      if (!b.t || !Number.isFinite(b.o) || !Number.isFinite(b.h) || !Number.isFinite(b.l) || !Number.isFinite(b.c)) {
        fail(`${sym}: bad bar ${i}`);
        break;
      }
      if (b.h < Math.max(b.o, b.c) || b.l > Math.min(b.o, b.c)) {
        fail(`${sym}: impossible OHLC at ${i}`);
        break;
      }
      if (i && Date.parse(b.t) <= Date.parse(s.bars[i - 1].t)) { fail(`${sym}: bars not increasing at ${i}`); break; }
    }
  }
  return failures;
}

function main() {
  const nowArg = argValue('--now');
  const cutoff = chooseCutoff(nowArg);
  const payload = buildCandlePayload({ now: cutoff.ms, source: cutoff.source });
  const failures = verifyCandlePayload(payload);
  if (failures.length) {
    for (const f of failures) console.error(`FAIL ${f}`);
    process.exitCode = 1;
    return;
  }
  if (process.argv.includes('--check')) {
    console.log(`OK candles: ${Object.values(payload.symbols).map((s) => `${s.sym} ${s.count} bars to ${s.lastClose}`).join(' | ')} (cutoff ${payload.cutoff}, ${payload.cutoffSource})`);
    return;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2), 'utf8');
  console.log(`wrote ${OUT}: ${Object.values(payload.symbols).map((s) => `${s.sym} ${s.count} bars to ${s.lastClose}`).join(' | ')} (cutoff ${payload.cutoff}, ${payload.cutoffSource})`);
}

if (require.main === module) main();

module.exports = { buildCandlePayload, verifyCandlePayload, MAX_BARS };

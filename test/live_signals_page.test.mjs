// Tests for the read-only Live Signals & P/L page.
// Run: node --test test/live_signals_page.test.mjs
//
// Pinned properties:
//   1. the dashboard/history navigation exposes the Live Signals & P/L tab;
//   2. the page reads only the three published read-only JSON snapshots, keeps
//      paper-only / diagnostic labels, and never posts orders;
//   3. Strategy Lab open positions and fired signals show profit/loss, with
//      each system kept in its own clearly labelled section;
//   4. if a refresh fails, the last good published view is still shown with a
//      visible refresh-problem note instead of blanking the page.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const read = (file) => readFileSync(join(here, '..', file), 'utf8');
const page = read('web/live-signals.html');
const index = read('web/index.html');
const history = read('web/history.html');
const css = read('web/styles.css');

test('navigation exposes the Live Signals & P/L tab from the dashboard and history', () => {
  assert.match(index, /<nav class="tabs" aria-label="Dashboard sections">/);
  assert.match(index, /<a href="live-signals\.html">Live Signals &amp; P\/L<\/a>/);
  assert.match(history, /<a href="live-signals\.html">Live Signals &amp; P\/L<\/a>/);
  assert.match(page, /<a class="active" href="live-signals\.html" aria-current="page">Live Signals &amp; P\/L<\/a>/);
  assert.match(index, /styles\.css\?v=20270102signals/);
  assert.match(history, /styles\.css\?v=20270102signals/);
  assert.match(page, /styles\.css\?v=20270102signals/);
  assert.match(css, /\.tabs\s*\{/);
});

test('page uses the published read-only snapshots and keeps paper-only labels', () => {
  for (const path of ['data/strategy_lab.json', 'data/v4_forward.json', 'data/chooser.json']) {
    assert.ok(page.includes(path), 'missing snapshot source ' + path);
  }
  assert.match(page, /DIAGNOSTIC PAPER ONLY - NOT LIVE TRADING/);
  assert.match(page, /PAPER ONLY - NOT LIVE TRADING/);
  assert.match(page, /PAPER TEST - NOT LIVE TRADING/);
  assert.match(page, /not a combined portfolio/i);
  assert.match(page, /cache: 'no-store'/);
  assert.match(page, /Promise\.allSettled/);
  assert.ok(!/method\s*:\s*['"]POST['"]/i.test(page), 'page must not submit orders');
});

function makeHarness() {
  const ids = [
    'built', 'dataBadge', 'refreshed', 'refresh', 'pageErrors',
    'strategyLabSignals', 'v4Signals', 'chooserSignals', 'foot',
  ];
  const elements = {};
  for (const id of ids) {
    elements[id] = {
      id,
      innerHTML: '',
      textContent: '',
      className: '',
      listeners: {},
      addEventListener(type, fn) {
        (this.listeners[type] || (this.listeners[type] = [])).push(fn);
      },
    };
  }
  const document = {
    visibilityState: 'visible',
    getElementById: (id) => elements[id] || null,
    addEventListener: () => {},
  };
  const fixtures = {
    'data/strategy_lab.json': {
      generatedAt: '2027-01-02T09:46:19.060Z',
      status: 'OK',
      start: { firstEligibleDecisionClose: '2026-12-29T16:00:00.000Z' },
      summary: {
        totalOpenPositionsAcrossAccounts: 1,
        totalFiredSignalsAcrossAccounts: 1,
        totalExecutableSignalsAcrossAccounts: 1,
        totalBlockedSignalsAcrossAccounts: 0,
        totalClosedTradesAcrossAccounts: 0,
      },
      sleeves: [
        {
          accountId: 'DONCHIAN_4H', name: 'Donchian 4H', lastStatus: 'OK',
          openPositions: 1, closedTrades: 0, lastGoodAt: '2027-01-02T09:46:19.060Z',
          execution: {
            openUnrealizedPnlUsd: 20.41, netRealizedPnlUsd: 0,
            netMtmPnlUsd: 20.41, mtmEquity: 10020.41,
          },
          open: [{
            sym: 'BTC', side: 'SHORT', openedAt: '2027-01-02T00:00:00.000Z',
            entry: 47371.53, stop: 49528.53, mark: 46784.56,
            unrealPnlUsd: 20.41, unrealR: 0.27,
          }],
        },
        {
          accountId: 'PULLBACK_TREND', name: 'Pullback trend', lastStatus: 'OK',
          openPositions: 0, closedTrades: 0, lastGoodAt: '2027-01-02T09:46:19.060Z',
          execution: {
            openUnrealizedPnlUsd: 0, netRealizedPnlUsd: 0,
            netMtmPnlUsd: 0, mtmEquity: 10000,
          },
          open: [],
        },
      ],
      recentSignals: [{
        signalId: 'BTC@2027-01-02T00:00:00.000Z',
        accountId: 'DONCHIAN_4H', sleeve: 'DONCHIAN_4H', sym: 'BTC',
        at: '2027-01-02T00:00:00.000Z', direction: 'SHORT',
        fillStatus: 'FILLED_OPEN', outcomeStatus: 'OPEN',
        outcomePnlUsd: 20.41, outcomeR: 0.27,
        hypothetical: false, blockedBy: null,
      }],
    },
    'data/v4_forward.json': {
      generatedAt: '2027-01-02T09:46:19.010Z',
      status: 'OK',
      summary: {
        signalsTotal: 4, firstChoiceSignals: 4, runnerUpSignals: 0,
        execution: {
          openPositions: 1, closedTrades: 3, pendingEntries: 0,
          wins: 0, losses: 3, netRealizedPnlUsd: -231.98,
          netMtmPnlUsd: -212.04, mtmEquity: 9787.96, maxDrawdownPct: -2.32,
        },
      },
      symbols: {
        BTC: {
          position: {
            sym: 'BTC', side: 'SHORT', strategy: 'DONCHIAN_4H',
            openedAt: '2027-01-02T00:00:00.000Z',
            entry: 47371.53, stop: 49528.53, mark: 46784.56,
            unrealPnl: 19.94, unrealR: 0.27,
          },
        },
      },
      recentSignals: [{
        sym: 'BTC', at: '2027-01-02T00:00:00.000Z',
        topChoice: 'DONCHIAN_4H', entryResult: 'SHORT',
        entryCheckStatus: 'EVALUATED', blockedBy: null,
      }],
    },
    'data/chooser.json': {
      updatedAt: '2027-01-02T09:46:17.339Z',
      status: 'OK',
      equity: 9718.85,
      realizedEquity: 9853.3,
      open: [{
        sym: 'BTC', side: 'SHORT', strategy: 'DONCHIAN_4H',
        openedAt: '2027-01-02T00:00:00.000Z',
        entry: 47371.53, stop: 49528.53, mark: 46784.56,
        unrealUsd: 19.8, unrealR: 0.27,
      }],
      pending: [],
      closed: [{
        closedAt: '2026-12-31T00:00:00.000Z', sym: 'ETH', side: 'SHORT',
        strategy: 'SQUEEZE_BREAKOUT', entry: 1530.9, exit: 1604.54,
        pnlUsd: -77.04, r: -1.04, reason: 'STOP',
      }],
    },
  };
  let failAll = false;
  const fetchCalls = [];
  const fetch = async (url, opts) => {
    fetchCalls.push({ url, opts });
    if (failAll) throw new Error('network down');
    const key = Object.keys(fixtures).find((k) => url.startsWith(k));
    if (!key) throw new Error('unexpected url ' + url);
    return { ok: true, status: 200, json: async () => fixtures[key] };
  };
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  const run = new Function('document', 'fetch', 'setInterval', script);
  run(document, fetch, () => 1);
  return {
    elements,
    fetchCalls,
    setFailAll: (value) => { failAll = value; },
  };
}

async function waitFor(check, label) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('timed out waiting for ' + label);
}

test('renders Strategy Lab signals and open P/L, keeps other systems separate, and preserves last good view on refresh failure', async () => {
  const h = makeHarness();
  await waitFor(() => h.elements.foot.textContent.includes('Strategy Lab 2027-01-02 09:46'), 'initial render');
  assert.equal(h.fetchCalls.length, 3);
  for (const call of h.fetchCalls) {
    assert.equal(call.opts.cache, 'no-store');
    assert.match(call.url, /\?v=\d+$/);
  }

  const lab = h.elements.strategyLabSignals.innerHTML;
  assert.match(lab, /Latest signal P\/L/);
  assert.match(lab, /DONCHIAN_4H/);
  assert.match(lab, /BTC/);
  assert.match(lab, /SHORT/);
  assert.match(lab, /FILLED OPEN/);
  assert.match(lab, /\+\$20\.41/);
  assert.match(lab, /\+0\.27R/);
  assert.match(lab, /\$10,020\.41/);
  assert.match(lab, /DIAGNOSTIC PAPER ONLY - NOT LIVE TRADING/);
  assert.match(lab, /do not sum sleeve P\/L as one portfolio|Do not sum sleeve P\/L as one portfolio/i);

  const v4 = h.elements.v4Signals.innerHTML;
  assert.match(v4, /V4 comparison - paper account/);
  assert.match(v4, /\+\$19\.94/);
  assert.match(v4, /PAPER TEST - NOT LIVE TRADING/);

  const ch = h.elements.chooserSignals.innerHTML;
  assert.match(ch, /Production chooser - paper account/);
  assert.match(ch, /\+\$19\.80|19\.80/);
  assert.match(ch, /-\$77\.04/);
  assert.match(ch, /PAPER ONLY - NOT LIVE TRADING/);

  assert.equal(h.elements.dataBadge.textContent, 'OK');

  // A failed refresh keeps the last good rendered data visible.
  h.setFailAll(true);
  h.elements.refresh.listeners.click[0]();
  await waitFor(() => h.elements.pageErrors.innerHTML.includes('Refresh problem'), 'error banner');
  assert.match(h.elements.pageErrors.innerHTML, /network down/);
  assert.match(h.elements.strategyLabSignals.innerHTML, /\+\$20\.41/);
  assert.match(h.elements.strategyLabSignals.innerHTML, /showing the last good view/);
  assert.match(h.elements.v4Signals.innerHTML, /\+\$19\.94/);
  assert.match(h.elements.chooserSignals.innerHTML, /-\$77\.04/);
  assert.equal(h.elements.dataBadge.textContent, 'PARTIAL');
});

# Proposal — unattended v4-runner-up forward paper comparison workflow

**Status: APPLIED / ENABLED with explicit owner approval on 2026-12-20.**
The recommended Option A diff below was applied to `.github/workflows/update.yml`
together with the committed v4 runner and registered initial isolated state.
Production v3 remains the live chooser; `data/v2/`, `web/data/`, and v3 rules
are unchanged by this comparison. Paper only; no live orders and no v4
promotion.

This document records the applied unattended workflow change for the
pre-registered v4-runner-up forward paper comparison
(`analysis/STRATEGY_CHOOSER_V4_RUNNER_UP.md`). Production v3 stays the live
chooser; `data/v2/`, `web/data/`, and production rules/state are not changed
by this comparison. Paper only; no live orders.

## Approval gate (satisfied)

The project owner approved applying the reviewed diff and committing the
required runner and isolated initial state on 2026-12-20:

1. `.github/workflows/update.yml` was edited with the Option A step below and
   pushed to `main`.
2. The v4 forward runner code, tests, documentation, and registered initial
   state (`scripts/v4_forward_compare.js`, `scripts/v4_runner_up_strat.js`,
   `scripts/v4_runner_up_replay.js`, `test/v4_runner_up.test.mjs`,
   `test/v4_forward_compare.test.mjs`, `data/v4/forward/start.json`, and the
   isolated initial account files) were committed so the workflow cleanup can
   restore tracked files from `HEAD`.
3. GitHub Actions is allowed to commit and push `data/v4/forward/` updates
   from the scheduled job. The registered start timestamp and review
   checkpoints are unchanged.

Manual operation remains available: advance with
`node scripts/v4_forward_compare.js` after refreshing live bars, and verify
with `node scripts/v4_forward_compare.js --verify`.

## Applied change (Option A: existing workflow, new step)

Reuses the existing scheduled `*/15 * * * *` and `workflow_dispatch` triggers
in `.github/workflows/update.yml`, the existing fresh Binance fetch
(`fetch_history.js --intervals 1d` + `fetch_history.js --live`), the existing
`node --test test/*.mjs` regression step, and the existing `contents: write`
permission. No new secrets or triggers are needed.

Applied in this change: a new step inserted after **Verify dashboard data** and
before **Commit paper state**:

```yaml
      - name: Advance isolated v4 forward paper comparison (not live trading)
        run: |
          set +e
          node scripts/v4_forward_compare.js
          code=$?
          set -e
          # Exit 2 = STALE_DATA: state/decisions were not advanced, a stale
          # banner and failure log were recorded, and the last good state is
          # kept. Any other non-zero exit is a failed run: discard partial v4
          # writes so production and the last good comparison keep publishing.
          if [ "$code" -ne 0 ] && [ "$code" -ne 2 ]; then
            echo "ERROR: v4 forward comparison failed (exit $code). Discarding partial v4 writes."
            git restore --source=HEAD --worktree -- data/v4/forward 2>/dev/null || true
            git clean -f -- data/v4/forward 2>/dev/null || true
            exit 0
          fi
          if ! node scripts/v4_forward_compare.js --verify; then
            echo "ERROR: v4 forward comparison failed verification. Discarding partial v4 writes."
            git restore --source=HEAD --worktree -- data/v4/forward 2>/dev/null || true
            git clean -f -- data/v4/forward 2>/dev/null || true
            exit 0
          fi
          if [ "$code" -eq 2 ]; then
            echo "STALE_DATA verified: v4 decisions/state unchanged; stale status recorded."
          else
            echo "v4 forward comparison OK and verified."
          fi
```

Change the existing commit step staging line from:

```yaml
          git add data/v2 web/data
```

to:

```yaml
          git add data/v2 web/data data/v4/forward
```

### Why these safeguards

- The runner writes only `data/v4/forward/`; it never writes `data/v2/` or
  `web/data/` and never places orders.
- On `STALE_DATA` (exit 2), the runner does not advance decisions, trades, or
  equity; it records the stale attempt in the run logs/state and exits 2.
  The workflow verifies and commits that audit status while keeping the last
  good decisions.
- On a crash/failed run or failed `--verify`, v4 writes are restored from the
  pushed `HEAD` (previous good commit), matching the existing chooser
  safeguard. This depends on the v4 runner + `data/v4/forward/` initial files
  being committed first; without that prerequisite `git restore` cannot
  recover untracked files.
- Idempotent reruns process the same closes without duplicate decisions; a
  rerun after a partial stale/failed attempt reuses the same state.
- The original `data/v4/forward/start.json` registration timestamp is never
  rewritten; `initializeForward`/`executeForward` validate it on every run.

## Optional change (Option B: separate workflow)

If isolation from the production dashboard job is preferred, add a separate
`.github/workflows/v4-forward.yml` with:

- `on.schedule: - cron: '*/15 * * * *'` and `workflow_dispatch`;
- `permissions: contents: write`;
- `concurrency: group: v4-forward, cancel-in-progress: false`;
- steps: checkout, setup-node 22, `node scripts/fetch_history.js --intervals 1d`,
  `node scripts/fetch_history.js --live`, `node --test test/*.mjs`, the same
  run/verify/cleanup block as above, then commit and push only
  `data/v4/forward/`.

This requires the same approval and the same prerequisite commit of the v4
runner and initial forward files. Option A is recommended because it avoids
duplicating the fetch job and reuses the already-verified production feed
steps.

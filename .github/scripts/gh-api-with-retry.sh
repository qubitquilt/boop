#!/usr/bin/env bash
# Retry `gh api` (and other `gh` subcommands whose stdout is JSON)
# on the transient "(HTTP 403)" that fires intermittently when the
# trigger is `workflow_run` and the runner is on `boop-runner-set`.
# Every data point in the Oct 12–16 sync-image-digests failure
# history recovered by the second attempt within ~30s, with no
# change to the job-scoped GITHUB_TOKEN — the recovery mechanism
# is downstream of the token (API-side eventual consistency, an
# ARC controller warm-up, rate-limit buffering, or similar), and
# the exact cause is not known. The empirical fix is a short
# bounded retry.
#
# Bounded at 3 attempts with 5s/10s backoff, ~15s total. A real
# 403 (failed login, dropped token, malformed request) still
# fails loud on the final attempt rather than being misread as
# flapping.
#
# Stdout and stderr are captured separately on every call. The
# success path returns ONLY stdout, so callers parsing the
# result with `head -1`, `jq`, etc. don't see gh's stderr
# warnings on HTTP 200 (e.g. "gh: rate limit remaining 4999,
# reset 14:32 UTC") corrupted into the data. Stderr is surfaced
# verbatim on both success and failure paths so warnings remain
# visible. The retry predicate matches the stable "(HTTP 403)"
# suffix — gh has rewording the lead sentence "Resource not
# accessible by integration" twice in the past three years,
# but the status-tag suffix is invariant.
#
# Usage:
#
#   source .github/scripts/gh-api-with-retry.sh
#   out=$(gh_api_with_retry gh api /repos/.../commits/$SHA \
#       --jq '.files[]?.filename // empty')
#
# Add the `source` line at the top of any `run:` block that
# uses `gh api` or `gh pr`. Wrapping a non-`gh` command is fine
# too — the predicate is "any command whose stderr happens to
# contain (HTTP 403) on exit".
gh_api_with_retry() {
  local attempts=0 max=3 backoff out rc stderr_path stderr_content
  while [ "$attempts" -lt "$max" ]; do
    attempts=$((attempts + 1))
    # Per-attempt temp file: a slow 200 with a warning on attempt
    # N doesn't leak into attempt N+1's stderr buffer.
    stderr_path=$(mktemp)
    if out=$("$@" 2> "$stderr_path"); then
      rc=0
    else
      rc=$?
    fi
    stderr_content=$(< "$stderr_path")
    rm -f -- "$stderr_path"
    if [ "$rc" -eq 0 ]; then
      # Success: surface stderr to the script's stderr but DO NOT
      # mix it into stdout that the caller is `head -1`-parsing.
      if [ -n "$stderr_content" ]; then
        printf '%s\n' "$stderr_content" >&2
      fi
      printf '%s\n' "$out"
      return 0
    fi
    # Match gh's "(HTTP 403)" — the part of the line that survives
    # a lead-sentence rewording. Broaden to other 4xx/5xx only
    # after a real second failure mode shows up; for now, a 401 or
    # 404 is a real code bug, not flapping, and should fail loud
    # on attempt 1.
    if ! printf '%s\n' "$stderr_content" | grep -qF '(HTTP 403)'; then
      printf '%s\n' "$stderr_content" >&2
      return "$rc"
    fi
    if [ "$attempts" -lt "$max" ]; then
      backoff=$((attempts * 5))
      echo "::warning::gh_api_with_retry attempt ${attempts}/${max} returned 403; backing off ${backoff}s" >&2
      sleep "$backoff"
    fi
  done
  printf '%s\n' "$stderr_content" >&2
  return "$rc"
}

#!/usr/bin/env bash
#
# Install the official ReviewBench Harbor runtime (BOOP-461/462).
#
# One uv-managed isolated Python 3.12 environment carrying Harbor, the
# reviewbench_harbor plugin (the separate verifier + judge), and the
# reviewbench-check-job / reviewbench-check-dataset checkers. It is the
# upstream command from ReviewBench PR #51's docs/HARBOR.md §2, pinned as
# the ticket requires -- the PR ref is a temporary pre-release source, so
# resolved versions or commit SHAs must be recorded with every run's
# evidence (harbor --version; reviewbench-harbor's git ref below).
#
# Usage:  benchmark/harbor/install.sh        (idempotent; --refresh updates)
#
# Requires: uv (https://docs.astral.sh/uv/), ~1 GB disk under
# $UV_TOOL_DIR, network access to github.com and pypi.org.
set -euo pipefail

REF="refs/pull/51/head"

if ! command -v uv >/dev/null 2>&1; then
  echo "uv is not installed: curl -LsSf https://astral.sh/uv/install.sh | sh" >&2
  exit 1
fi

uv tool install --force ${1:+--refresh} --python 3.12 --with-executables-from harbor \
  "reviewbench-harbor @ git+https://github.com/review-bench/ReviewBench.git@${REF}"

echo
echo "Resolved runtime (record these SHAs/versions with every run):"
echo "  harbor:               $(harbor --version 2>/dev/null || echo '?')"
echo "  reviewbench-harbor:   $(uv tool list 2>/dev/null | awk '/^reviewbench-harbor/{print $2}' || echo '?')"
echo "  ReviewBench ref:      $REF"
echo "  head commit:          $(git ls-remote "https://github.com/review-bench/ReviewBench.git" "$REF" | cut -f1)"
echo
echo "Executables on PATH: harbor, reviewbench-check-job, reviewbench-check-dataset"
echo "Next: benchmark/harbor/INTEGRATION.md (readiness), then README.md (the loop)."

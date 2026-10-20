#!/usr/bin/env bash
# Contract test for ci-workflow-guard.sh.
#
# The guard is the only thing standing between a `branches:` filter
# under `pull_request:` and a stacked pull request that never runs
# CI, so the scans have to be proven to catch a violation — not just
# to run. Each fixture is a small workflow tree, and each assertion
# is about the exit code and what the guard says.
set -euo pipefail
SOURCE=".github/scripts/ci-workflow-guard.sh"
GUARD=".github/scripts/ci-workflow-guard.sh"

if command -v shellcheck >/dev/null 2>&1; then
  shellcheck "$SOURCE" "$GUARD" || { echo "shellcheck failed"; exit 1; }
else
  echo "shellcheck not installed; skipping static check"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "FAIL: $1"
  exit 1
}

# A workflow tree with one clean workflow in it.
make_fixture() {
  local dir="$1"
  mkdir -p "${dir}/.github/workflows"
  cat > "${dir}/.github/workflows/clean.yaml" <<'YAML'
name: clean
on:
  push:
    branches: [main]
    paths:
      - 'apps/thing/**'
  pull_request:
    paths:
      - 'apps/thing/**'
jobs:
  build:
    runs-on: boop-runner-set
    steps:
      - run: echo hello
YAML
}

# --- 1. A clean tree passes -------------------------------------------
make_fixture "${work}/clean"
out="$(bash "$GUARD" "${work}/clean/.github/workflows" 2>&1)" || fail "a clean tree should pass, got: ${out}"
echo "ok: a clean tree passes"

# --- 2. A hosted runner is caught --------------------------------------
make_fixture "${work}/hosted"
cat >> "${work}/hosted/.github/workflows/clean.yaml" <<'YAML'
  hosted:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
YAML
rc=0
out="$(bash "$GUARD" "${work}/hosted/.github/workflows" 2>&1)" || rc=$?
[ "$rc" -eq 1 ] || fail "a hosted runner should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "GitHub-hosted runner" || fail "the hosted runner was not named: ${out}"
echo "ok: a hosted runner is caught and named"

# --- 3. A branch filter under pull_request is caught -------------------
make_fixture "${work}/filtered"
sed -i.bak 's|^  pull_request:$|  pull_request:\n    branches: [main]|' \
  "${work}/filtered/.github/workflows/clean.yaml"
rm -f "${work}/filtered/.github/workflows/clean.yaml.bak"
grep -q "branches: \[main\]" "${work}/filtered/.github/workflows/clean.yaml" \
  || fail "the fixture did not get a branch filter"
rc=0
out="$(bash "$GUARD" "${work}/filtered/.github/workflows" 2>&1)" || rc=$?
[ "$rc" -eq 1 ] || fail "a pull_request branch filter should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "branch filter under pull_request" || fail "the branch filter was not named: ${out}"
echo "ok: a branch filter under pull_request is caught and named"

# --- 4. A branch filter under push is NOT a violation ------------------
# The push trigger is how an image stays main-only. Only the
# pull_request trigger is the problem.
make_fixture "${work}/pushfilter"
cat > "${work}/pushfilter/.github/workflows/pushonly.yaml" <<'YAML'
name: pushonly
on:
  push:
    branches: [main]
  pull_request:
    paths:
      - 'apps/thing/**'
jobs:
  build:
    runs-on: boop-runner-set
    steps:
      - run: echo hello
YAML
rc=0
out="$(bash "$GUARD" "${work}/pushfilter/.github/workflows" 2>&1)" || rc=$?
[ "$rc" -eq 0 ] || fail "a branch filter under push should pass, got ${rc}: ${out}"
echo "ok: a branch filter under push is not a violation"

# --- 5. A workflow in a subdirectory is covered -----------------------
# The hosted-runner scan is recursive, so the branch-filter scan is
# too; a workflow moved into a subdirectory must not slip past.
make_fixture "${work}/nested"
mkdir -p "${work}/nested/.github/workflows/sub"
cp "${work}/filtered/.github/workflows/clean.yaml" "${work}/nested/.github/workflows/sub/deep.yaml"
rc=0
out="$(bash "$GUARD" "${work}/nested/.github/workflows" 2>&1)" || rc=$?
[ "$rc" -eq 1 ] || fail "a nested workflow's branch filter should exit 1, got ${rc}: ${out}"
echo "ok: a workflow in a subdirectory is covered"

# --- 6. A scan that cannot run is not a clean tree --------------------
# A workflow directory that is not there makes grep fail. The guard
# has to report that the scan broke, not that the tree is clean.
#
# A missing directory is used rather than an unreadable file: a root
# user reads a file whatever its mode says, so the unreadable-file
# shape would go red for the wrong reason — and would leave the
# exit-2 path unexercised on a root runner.
rc=0
out="$(bash "$GUARD" "${work}/no-such-directory" 2>&1)" || rc=$?
[ "$rc" -eq 2 ] || fail "a missing workflow directory should exit 2, got ${rc}: ${out}"
echo "${out}" | grep -q "could not run" || fail "the broken scan was not reported: ${out}"
echo "ok: a scan that cannot run is reported, not passed"

# --- 7. Each scan fails closed on its own -----------------------------
# The two scans are independent, and the case above only proves the
# first one failed closed — the second never ran. Driving each one
# directly is what pins the second one's fail-closed path: without
# this, reverting it would leave the suite green.
#
# shellcheck source=.github/scripts/ci-workflow-guard.sh
source "$GUARD"
for scan in scan_hosted_runners scan_pull_request_branch_filter; do
  rc=0
  "${scan}" "${work}/no-such-directory" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 2 ] || fail "${scan} should exit 2 on a missing directory, got ${rc}"
done
echo "ok: each scan fails closed on its own"

echo "all ci-workflow-guard tests passed"

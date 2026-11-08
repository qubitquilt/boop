#!/usr/bin/env bash
# Contract test for ci-workflow-guard.sh.
#
# The guard protects runner billing, PR trigger reachability, and the
# privileged AMD64 runner's trust boundary. The scans must be proven to
# catch violations, not just run. Each fixture is a workflow tree, and each assertion
# is about the exit code and what the guard says.
set -euo pipefail
GUARD=".github/scripts/ci-workflow-guard.sh"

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
# The scans are independent, and the case above only reaches the first
# scan's fail-closed path. Driving each directly pins every fail-closed
# path, including the privileged-runner scan.
#
# The script is sourced, so the harness's shell options are in
# effect. The scans capture every exit status themselves, so their
# behaviour does not depend on those options, and this case pins
# that: it is the guard's own fail-closed path being exercised, not
# the harness's.
#
# shellcheck source=.github/scripts/ci-workflow-guard.sh
source "$GUARD"
for scan in scan_hosted_runners scan_pull_request_branch_filter scan_bench_runner_isolation; do
  rc=0
  "${scan}" "${work}/no-such-directory" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 2 ] || fail "${scan} should exit 2 on a missing directory, got ${rc}"
done
echo "ok: each scan fails closed on its own"

# --- 8. A path that is not a directory fails closed too ----------------
# The scans take a directory. A path that is a file, or a directory
# that cannot be read, is not a tree the guard can vouch for.
printf 'not a directory\n' > "${work}/a-file"
for scan in scan_hosted_runners scan_pull_request_branch_filter scan_bench_runner_isolation; do
  rc=0
  "${scan}" "${work}/a-file" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 2 ] || fail "${scan} should exit 2 on a non-directory, got ${rc}"
done
rc=0
out="$(bash "$GUARD" "${work}/a-file" 2>&1)" || rc=$?
[ "$rc" -eq 2 ] || fail "the guard should exit 2 on a non-directory, got ${rc}: ${out}"
echo "ok: a path that is not a directory fails closed"

# --- 9. A tool that is not there fails closed -------------------------
# Each scan runs a tool the runner image is not guaranteed to have:
# the hosted scan needs grep, the branch-filter scan needs awk. The
# directory here is fine, so the directory check does not fire and
# the missing tool is the only thing that can.
#
# The bin directory is built by symlinking everything except the one
# tool under test, so only that one is missing.
make_bin_without() {
  local missing="$1"
  local dir="$2"
  local cmd tool
  mkdir -p "${dir}"
  for cmd in grep mktemp cat rm awk; do
    [ "${cmd}" = "${missing}" ] && continue
    tool="$(command -v "${cmd}" 2>/dev/null || true)"
    [ -n "${tool}" ] && ln -sf "${tool}" "${dir}/${cmd}"
  done
}

make_fixture "${work}/withbin"
make_bin_without awk "${work}/bin-no-awk"
rc=0
out="$(
  PATH="${work}/bin-no-awk"
  export PATH
  scan_pull_request_branch_filter "${work}/withbin/.github/workflows" 2>&1
)" || rc=$?
[ "$rc" -eq 2 ] || fail "the branch-filter scan should exit 2 without awk, got ${rc}"
echo "${out}" | grep -q "awk is not available" \
  || fail "the missing tool was not named: ${out}"

make_bin_without grep "${work}/bin-no-grep"
rc=0
out="$(
  PATH="${work}/bin-no-grep"
  export PATH
  scan_pull_request_branch_filter "${work}/withbin/.github/workflows" 2>&1
)" || rc=$?
[ "$rc" -eq 2 ] || fail "the branch-filter scan should exit 2 without grep, got ${rc}"
echo "${out}" | grep -q "grep is not available" \
  || fail "the missing tool was not named: ${out}"
echo "ok: a tool that is not there fails closed"

# --- 10. A missing mktemp fails closed -------------------------------
# The branch-filter scan writes its line list to a temporary file. If
# mktemp is not there, the list is empty and the scan would read
# nothing and report a clean tree over a tree it never looked at.
make_bin_without mktemp "${work}/bin-no-mktemp"
rc=0
out="$(
  PATH="${work}/bin-no-mktemp"
  export PATH
  scan_pull_request_branch_filter "${work}/withbin/.github/workflows" 2>&1
)" || rc=$?
[ "$rc" -eq 2 ] || fail "the branch-filter scan should exit 2 without mktemp, got ${rc}: ${out}"
echo "${out}" | grep -q "mktemp is not available" \
  || fail "the missing tool was not named: ${out}"
echo "ok: a missing mktemp fails closed"

# --- 11. A directory with no workflow files is clean -------------------
# `grep` exits 1 when it selected no lines, and 2 when it could not
# read the tree. Only the second is a failure. This case is what pins
# that: the scan reads grep's own status, so an empty directory is
# clean, and it is clean whether or not the caller had `pipefail` on.
mkdir -p "${work}/empty/.github/workflows"
rc=0
scan_pull_request_branch_filter "${work}/empty/.github/workflows" >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] || fail "an empty workflow directory should be clean, got ${rc}"
rc=0
(
  set +o pipefail
  scan_pull_request_branch_filter "${work}/empty/.github/workflows" >/dev/null 2>&1
) || rc=$?
[ "$rc" -eq 0 ] || fail "an empty workflow directory should be clean without pipefail, got ${rc}"
echo "ok: a directory with no workflow files is clean"

# --- 12. The scan reads grep's own status, not the pipeline's --------
# A file grep cannot read makes grep exit 2 while awk succeeds. The
# scan must fail closed on that, whether or not the caller had
# `pipefail` on: the status it acts on is grep's own.
if [ "$(id -u)" -eq 0 ]; then
  echo "skip: the unreadable-file case cannot be set up as root"
else
  make_fixture "${work}/unreadable"
  chmod 000 "${work}/unreadable/.github/workflows/clean.yaml"
  rc=0
  (
    set +o pipefail
    scan_pull_request_branch_filter "${work}/unreadable/.github/workflows" >/dev/null 2>&1
  ) || rc=$?
  chmod 644 "${work}/unreadable/.github/workflows/clean.yaml"
  [ "$rc" -eq 2 ] || fail "an unreadable workflow should fail closed without pipefail, got ${rc}"
  echo "ok: the scan reads grep's own status, not the pipeline's"
fi

# --- 13. An exit status the guard does not know is a failure ---------
# The scans only return 0, 1 or 2. A status the guard has never seen
# means something changed that it does not understand, and it has to
# treat that as a failure to run rather than as a clean tree.
[ "$(guard_overall_rc 0)" = "0" ] || fail "a clean scan should stay 0"
[ "$(guard_overall_rc 1)" = "1" ] || fail "a violation should be 1"
[ "$(guard_overall_rc 2)" = "2" ] || fail "a scan that could not run should be 2"
[ "$(guard_overall_rc 3)" = "2" ] || fail "an unknown status should be 2"
[ "$(guard_overall_rc 127)" = "2" ] || fail "an unknown status should be 2"
echo "ok: an exit status the guard does not know is a failure"

# --- 14. The annotation names the file and the line -------------------
# The `::error file=...,line=...` form is what points a reviewer at
# the violation, so the mapping is asserted rather than assumed.
make_fixture "${work}/annotated"
sed -i.bak 's|^  pull_request:$|  pull_request:\n    branches: [main]|' \
  "${work}/annotated/.github/workflows/clean.yaml"
rm -f "${work}/annotated/.github/workflows/clean.yaml.bak"
out="$(bash "$GUARD" "${work}/annotated/.github/workflows" 2>&1)" || true
echo "${out}" | grep -qE "::error file=.*clean\.yaml,line=[0-9]+::a branch filter under pull_request" \
  || fail "the annotation did not name the file and the line: ${out}"
echo "ok: the annotation names the file and the line"

# --- 15. A branches-ignore filter is a violation too -------------------
# GitHub matches `branches-ignore` against the pull request's base
# branch the same way it matches `branches`, so it can exclude the
# base a stacked pull request targets. `branches-ignore: [main]`
# excludes main itself. A guard that only knew `branches:` would let
# either one through.
mkdir -p "${work}/ignore/.github/workflows"
cat > "${work}/ignore/.github/workflows/ignored.yaml" <<'YAML'
name: ignored
on:
  pull_request:
    branches-ignore: [main]
    paths:
      - 'apps/thing/**'
jobs:
  build:
    runs-on: boop-runner-set
    steps:
      - run: echo hello
YAML
rc=0
out="$(bash "$GUARD" "${work}/ignore/.github/workflows" 2>&1)" || rc=$?
[ "$rc" -eq 1 ] || fail "a branches-ignore filter should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "branches-ignore" || fail "the filter was not named: ${out}"
echo "ok: a branches-ignore filter is a violation too"

# --- 16. The block ends at the next key in the same file --------------
# The parser resets on the next key at the same two-space indent. The
# earlier case relied on the file traversal order to reach that reset;
# here the reset is inside one file: `pull_request:` comes first and
# the `push:` block that follows carries a `branches:` filter, which is
# not a violation.
mkdir -p "${work}/reset/.github/workflows"
cat > "${work}/reset/.github/workflows/reset.yaml" <<'YAML'
name: reset
on:
  pull_request:
    paths:
      - 'apps/thing/**'
  push:
    branches: [main]
    paths:
      - 'apps/thing/**'
jobs:
  build:
    runs-on: boop-runner-set
    steps:
      - run: echo hello
YAML
rc=0
out="$(bash "$GUARD" "${work}/reset/.github/workflows" 2>&1)" || rc=$?
[ "$rc" -eq 0 ] || fail "a push filter after a pull_request block should be clean, got ${rc}: ${out}"
echo "ok: the block ends at the next key in the same file"

# --- 17. A trailing comment on the key does not hide the block -------
# The `pull_request:` anchor matches the key with anything after the
# colon, so a comment on the key does not make the block invisible to
# the scan.
mkdir -p "${work}/comment/.github/workflows"
cat > "${work}/comment/.github/workflows/commented.yaml" <<'YAML'
name: commented
on:
  pull_request:  # the only trigger
    branches: [main]
    paths:
      - 'apps/thing/**'
jobs:
  build:
    runs-on: boop-runner-set
    steps:
      - run: echo hello
YAML
rc=0
out="$(bash "$GUARD" "${work}/comment/.github/workflows" 2>&1)" || rc=$?
[ "$rc" -eq 1 ] || fail "a filter under a commented key should exit 1, got ${rc}: ${out}"
echo "ok: a trailing comment on the key does not hide the block"

# --- 18. The privileged AMD64 runner is exclusive to the trusted workflow ---
mkdir -p "${work}/bench-safe/.github/workflows"
cat > "${work}/bench-safe/.github/workflows/build-runner-bench.yaml" <<'YAML'
name: build-runner-bench
on:
  push:
    branches: [main]
  workflow_dispatch:
jobs:
  build:
    runs-on:
      group: boop-bench-amd64
      labels: boop-bench-amd64
    steps:
      - run: echo trusted
YAML
rc=0
out="$(bash "$GUARD" "${work}/bench-safe/.github/workflows" 2>&1)" || rc=$?
[ "$rc" -eq 0 ] || fail "the dedicated AMD64 workflow should pass, got ${rc}: ${out}"
echo "ok: the dedicated AMD64 workflow is allowed"

cat > "${work}/bench-safe/.github/workflows/rogue.yaml" <<'YAML'
name: rogue
on:
  push:
    branches: [main]
jobs:
  build:
    runs-on:
      group: boop-bench-amd64
      labels: boop-bench-amd64
    steps:
      - run: echo trusted
YAML
rc=0
out="$(bash "$GUARD" "${work}/bench-safe/.github/workflows" 2>&1)" || rc=$?
[ "$rc" -eq 1 ] || fail "another workflow must not use the privileged AMD64 runner, got ${rc}: ${out}"
echo "${out}" | grep -q "privileged AMD64 runner" || fail "the runner escape was not named: ${out}"
rm "${work}/bench-safe/.github/workflows/rogue.yaml"

sed -i.bak 's|^  workflow_dispatch:$|  pull_request:\n    paths: ["apps/runner/**"]\n  workflow_dispatch:|' \
  "${work}/bench-safe/.github/workflows/build-runner-bench.yaml"
rm -f "${work}/bench-safe/.github/workflows/build-runner-bench.yaml.bak"
rc=0
out="$(bash "$GUARD" "${work}/bench-safe/.github/workflows" 2>&1)" || rc=$?
[ "$rc" -eq 1 ] || fail "the privileged workflow must not run for PRs, got ${rc}: ${out}"
echo "${out}" | grep -q "privileged AMD64 runner" || fail "the PR trigger was not named: ${out}"
echo "ok: other workflows and PR triggers cannot use the privileged AMD64 runner"

echo "all ci-workflow-guard tests passed"

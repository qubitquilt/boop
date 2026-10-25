#!/usr/bin/env bash
# Contract test for ci-stranded-stack-guard.sh.
#
# The guard is the only thing standing between a merged PR and a branch
# that never reached main. Each fixture is a fake `gh` that returns a
# given `aheadBy` value for a given base branch, and each assertion is
# about the exit code and what the guard says.
set -euo pipefail
GUARD=".github/scripts/ci-stranded-stack-guard.sh"
OWNER_REPO="qubitquilt/boop"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "FAIL: $1"
  exit 1
}

# Build a fake `gh` that responds to the GraphQL query with a given
# aheadBy value. The query format is fixed, so a simple grep on the
# query string is enough to select the response.
make_fake_gh() {
  local dir="$1"
  local ahead_by="$2"
  mkdir -p "${dir}"
  cat > "${dir}/gh" <<"SCRIPT"
#!/usr/bin/env bash
# Fake `gh` for ci-stranded-stack-guard contract tests.
# The only query this guard issues is matched here.
case "$*" in
  *"ancestors"*)
    echo "${AHEAD_BY}"
    ;;
  *)
    echo "unrecognised gh call: $*" >&2
    exit 1
    ;;
esac
SCRIPT
  chmod +x "${dir}/gh"
}

# --- 1. base is main → pass ---------------------------------------------
make_fake_gh "${work}/gh-main" "0"
AHEAD_BY="0" PATH="${work}/gh-main:${PATH}" \
  bash "${GUARD}" "${OWNER_REPO}" 123 main 2>&1
rc=$?
[ "${rc}" -eq 0 ] || fail "base=main should pass, got ${rc}"
echo "ok: base is main → pass"

# --- 2. base is a branch on main (aheadBy == 0) → pass ------------------
make_fake_gh "${work}/gh-on-main" "0"
AHEAD_BY="0" PATH="${work}/gh-on-main:${PATH}" \
  bash "${GUARD}" "${OWNER_REPO}" 456 my-topic-branch 2>&1
rc=$?
[ "${rc}" -eq 0 ] || fail "base is on main should pass, got ${rc}"
echo "ok: base is a branch on main → pass"

# --- 3. base is a branch NOT on main (aheadBy > 0) → fail, naming branch ---
make_fake_gh "${work}/gh-off-main" "7"
out="$(AHEAD_BY="7" PATH="${work}/gh-off-main:${PATH}" \
  bash "${GUARD}" "${OWNER_REPO}" 789 wave-2/coalesce 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "base not on main should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "wave-2/coalesce" \
  || fail "the branch was not named in: ${out}"
echo "${out}" | grep -q "PR #789" \
  || fail "the PR number was not in: ${out}"
echo "${out}" | grep -q "::error::" \
  || fail "no GitHub annotation in: ${out}"
echo "ok: base is a branch not on main → fail with naming message"

# --- 4. GITHUB_OUTPUT is preferred over GITHUB_ENV ----------------------
# The guard prefers GITHUB_OUTPUT when it is set (Actions convention).
# Verify it writes there and exits 1.
make_fake_gh "${work}/gh-output" "3"
mkdir -p "${work}/output-dir"
set +e
AHEAD_BY="3" PATH="${work}/gh-output:${PATH}" \
  GITHUB_OUTPUT="${work}/output-dir/output" \
  bash "${GUARD}" "${OWNER_REPO}" 111 some-branch 2>&1
rc=$?
set -e
[ "${rc}" -eq 1 ] || fail "should exit 1 with GITHUB_OUTPUT set, got ${rc}"
[ "$(cat "${work}/output-dir/output")" ] \
  || fail "GITHUB_OUTPUT was not written"
echo "ok: GITHUB_OUTPUT is preferred"

# --- 5. Missing args exits 2 --------------------------------------------
make_fake_gh "${work}/gh-any" "0"
# Disable `set -e` for these assertions: the guard exits 2, which
# would terminate the harness before `rc=$?` is evaluated.
set +e
AHEAD_BY="0" PATH="${work}/gh-any:${PATH}" \
  bash "${GUARD}" 2>&1
rc=$?
set -e
[ "${rc}" -eq 2 ] || fail "no args should exit 2, got ${rc}"

set +e
AHEAD_BY="0" PATH="${work}/gh-any:${PATH}" \
  bash "${GUARD}" "${OWNER_REPO}" 123 2>&1
rc=$?
set -e
[ "${rc}" -eq 2 ] || fail "only two args should exit 2, got ${rc}"

set +e
AHEAD_BY="0" PATH="${work}/gh-any:${PATH}" \
  bash "${GUARD}" "${OWNER_REPO}" 2>&1
rc=$?
set -e
[ "${rc}" -eq 2 ] || fail "only one arg should exit 2, got ${rc}"
echo "ok: missing args exits 2"

# --- 6. A broken gh exits 2 --------------------------------------------
# Write the broken fake gh directly (the make_fake_gh helper writes a
# working one; we need one that exits non-zero for the ancestors query).
mkdir -p "${work}/gh-broken"
cat > "${work}/gh-broken/gh" <<'SCRIPT'
#!/usr/bin/env bash
case "$*" in
  *"ancestors"*)
    echo "broken" >&2
    exit 1
    ;;
  *)
    echo "unrecognised gh call: $*" >&2
    exit 1
    ;;
esac
SCRIPT
chmod +x "${work}/gh-broken/gh"
set +e
AHEAD_BY="0" PATH="${work}/gh-broken:${PATH}" \
  bash "${GUARD}" "${OWNER_REPO}" 999 some-branch 2>&1
rc=$?
set -e
[ "${rc}" -eq 2 ] || fail "broken gh should exit 2, got ${rc}"
echo "ok: a broken gh exits 2"

# --- 7. An empty ahead-by response is treated as 0 ----------------------
# If the branch has no commits or has landed, GitHub may return
# null/empty. The guard must treat that as "on main".
make_fake_gh "${work}/gh-empty" ""
AHEAD_BY="" PATH="${work}/gh-empty:${PATH}" \
  bash "${GUARD}" "${OWNER_REPO}" 321 empty-branch 2>&1
rc=$?
[ "${rc}" -eq 0 ] || fail "empty ahead-by should pass (treated as 0), got ${rc}"
echo "ok: an empty ahead-by response is treated as 0"

echo "all ci-stranded-stack-guard tests passed"

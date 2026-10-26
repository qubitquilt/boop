#!/usr/bin/env bash
# Contract test for ci-stranded-stack-guard.sh.
#
# The guard is the only thing standing between a merged PR and a branch
# that never reached main. Each fixture is a fake `gh` that serves a
# canned GraphQL response in GitHub's schema shape, validates that the
# guard asked the right question — the base branch compared to main,
# merged PRs from the base branch to main — and applies the guard's own
# --jq program to it. A query/extraction mismatch fails here instead of
# shipping green. Each assertion is about the exit code and what the
# guard says.
set -euo pipefail
GUARD=".github/scripts/ci-stranded-stack-guard.sh"
WORKFLOW=".github/workflows/stranded-stack-guard.yaml"
OWNER_REPO="qubitquilt/boop"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "FAIL: $1"
  exit 1
}

# Build a fake `gh`. The canned answer comes from the AHEAD_BY and
# MERGED_COUNT environment variables at call time; the branch the guard
# is expected to query comes from BASE_FIXTURE. The fixture refuses any
# GraphQL document that does not ask for both signals against those
# refs, because the guard's extraction is only meaningful against that
# shape.
make_fake_gh() {
  local dir="$1"
  mkdir -p "${dir}"
  cat > "${dir}/gh" <<"SCRIPT"
#!/usr/bin/env bash
# Fake `gh` for ci-stranded-stack-guard contract tests.
set -euo pipefail

jq_prog=""
query_doc=""
base_value=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --jq) jq_prog="$2"; shift 2 ;;
    query=*) query_doc="$1"; shift ;;
    base=*) base_value="${1#base=}"; shift ;;
    *) shift ;;
  esac
done

# Answer only the question this guard is supposed to ask. The field
# names alone are not enough: a comparison against a different ref or a
# dropped main/merged filter must fail here, or a wrong query ships
# green. Normalising whitespace keeps the check about content, not
# layout.
query_flat="$(printf '%s' "${query_doc}" | tr '\n' ' ' | tr -s ' ')"
for needle in \
  'repository(owner: $owner, name: $repo)' \
  'qualifiedName: "refs/heads/main"' \
  'compare(headRef: $base)' \
  'headRefName: $base' \
  'baseRefName: "main"' \
  'states: MERGED'; do
  case "${query_flat}" in
    *"${needle}"*) ;;
    *)
      echo "fake gh: query is missing ${needle}" >&2
      exit 1
      ;;
  esac
done

# And it must be bound to the branch this run was given. A run with no
# expected branch fails closed rather than comparing empty to empty.
: "${BASE_FIXTURE:?fake gh: BASE_FIXTURE is unset or empty}"
if [ "${base_value}" != "${BASE_FIXTURE}" ]; then
  echo "fake gh: base variable was '${base_value}', expected '${BASE_FIXTURE}'" >&2
  exit 1
fi

printf '{"data":{"repository":{"ref":{"compare":{"aheadBy":%s}},"pullRequests":{"totalCount":%s}}}}' \
  "${AHEAD_BY}" "${MERGED_COUNT}" \
  | jq -r "${jq_prog:?guard passed no --jq program}"
SCRIPT
  chmod +x "${dir}/gh"
}

# Run the guard against a fixture. The forwarded positionals are spelled
# out so the fixture's expected base is traceable to the case's own
# arguments; GITHUB_OUTPUT and GITHUB_ENV are blanked because Actions
# exports both for every step, and a case exercising one sets it
# explicitly.
run_guard() {
  local dir="$1"
  local ahead="$2"
  local merged="$3"
  local owner_repo="${4:-}"
  local pr_number="${5:-}"
  local base_branch="${6:-}"
  AHEAD_BY="${ahead}" MERGED_COUNT="${merged}" BASE_FIXTURE="${base_branch}" \
    GITHUB_OUTPUT='' GITHUB_ENV='' \
    PATH="${dir}:${PATH}" bash "${GUARD}" "${owner_repo}" "${pr_number}" "${base_branch}"
}

# --- 1. base is main → pass ---------------------------------------------
make_fake_gh "${work}/gh-main"
rc=0
out="$(run_guard "${work}/gh-main" 0 0 "${OWNER_REPO}" 123 main 2>&1)" || rc=$?
[ "${rc}" -eq 0 ] || fail "base=main should pass, got ${rc}: ${out}"
echo "ok: base is main → pass"

# --- 2. base is a branch on main by ancestry (aheadBy == 0, no PR) → pass
make_fake_gh "${work}/gh-on-main"
rc=0
out="$(run_guard "${work}/gh-on-main" 0 0 "${OWNER_REPO}" 456 my-topic-branch 2>&1)" || rc=$?
[ "${rc}" -eq 0 ] || fail "base is on main should pass, got ${rc}: ${out}"
echo "ok: base is a branch on main → pass"

# --- 3. base is a branch NOT on main (aheadBy > 0, no merged PR) → fail ---
make_fake_gh "${work}/gh-off-main"
rc=0
out="$(run_guard "${work}/gh-off-main" 7 0 "${OWNER_REPO}" 789 wave-2/coalesce 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "base not on main should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "wave-2/coalesce" \
  || fail "the branch was not named in: ${out}"
echo "${out}" | grep -q "PR #789" \
  || fail "the PR number was not in: ${out}"
echo "${out}" | grep -q "Open a PR from wave-2/coalesce to main" \
  || fail "no carry-forward instruction in: ${out}"
echo "${out}" | grep -q "::error::" \
  || fail "no GitHub annotation in: ${out}"
echo "ok: base is a branch not on main → fail with naming message"

# --- 4. base landed by squash merge (aheadBy > 0, merged PR) → pass -------
# The house squash-merges, so a landed branch keeps commits main never
# absorbed. The merged-PR signal is what makes this case pass.
make_fake_gh "${work}/gh-squashed"
rc=0
out="$(run_guard "${work}/gh-squashed" 6 1 "${OWNER_REPO}" 321 boop-394-default-branch 2>&1)" || rc=$?
[ "${rc}" -eq 0 ] || fail "squash-landed base should pass, got ${rc}: ${out}"
echo "ok: base landed by squash merge → pass"

# --- 5. base ref gone and no merged PR (aheadBy null) → fail closed ------
# A deleted branch with no PR to main is not provably on main; an empty
# result is never a pass.
make_fake_gh "${work}/gh-gone"
rc=0
out="$(run_guard "${work}/gh-gone" null 0 "${OWNER_REPO}" 654 deleted-branch 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "missing ref without merged PR should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "deleted-branch" \
  || fail "the branch was not named in: ${out}"
echo "ok: missing ref with no merged PR → fail closed"

# --- 6. base ref gone but merged PR exists (aheadBy null) → pass ---------
make_fake_gh "${work}/gh-gone-merged"
rc=0
out="$(run_guard "${work}/gh-gone-merged" null 1 "${OWNER_REPO}" 655 landed-deleted 2>&1)" || rc=$?
[ "${rc}" -eq 0 ] || fail "missing ref with merged PR should pass, got ${rc}: ${out}"
echo "ok: missing ref with merged PR → pass"

# --- 7. GITHUB_OUTPUT alone receives the exact structured lines ----------
make_fake_gh "${work}/gh-output"
mkdir -p "${work}/output-dir"
rc=0
AHEAD_BY=3 MERGED_COUNT=0 BASE_FIXTURE=some-branch \
  GITHUB_OUTPUT="${work}/output-dir/output" GITHUB_ENV='' \
  PATH="${work}/gh-output:${PATH}" \
  bash "${GUARD}" "${OWNER_REPO}" 111 some-branch >/dev/null 2>&1 || rc=$?
[ "${rc}" -eq 1 ] || fail "should exit 1 with GITHUB_OUTPUT set, got ${rc}"
grep -qx 'base_branch=some-branch' "${work}/output-dir/output" \
  || fail "base_branch line missing from GITHUB_OUTPUT"
grep -qx 'pr_number=111' "${work}/output-dir/output" \
  || fail "pr_number line missing from GITHUB_OUTPUT"
echo "ok: GITHUB_OUTPUT receives the exact keys"

# --- 8. GITHUB_ENV alone receives the same lines when OUTPUT is unset ----
make_fake_gh "${work}/gh-env"
rc=0
AHEAD_BY=3 MERGED_COUNT=0 BASE_FIXTURE=env-branch \
  GITHUB_OUTPUT='' GITHUB_ENV="${work}/env-file" \
  PATH="${work}/gh-env:${PATH}" \
  bash "${GUARD}" "${OWNER_REPO}" 222 env-branch >/dev/null 2>&1 || rc=$?
[ "${rc}" -eq 1 ] || fail "should exit 1 with GITHUB_ENV set, got ${rc}"
grep -qx 'base_branch=env-branch' "${work}/env-file" \
  || fail "base_branch line missing from GITHUB_ENV fallback"
grep -qx 'pr_number=222' "${work}/env-file" \
  || fail "pr_number line missing from GITHUB_ENV fallback"
echo "ok: GITHUB_ENV fallback receives the exact keys"

# --- 9. With both set, GITHUB_OUTPUT wins and GITHUB_ENV stays empty -----
make_fake_gh "${work}/gh-both"
rc=0
AHEAD_BY=3 MERGED_COUNT=0 BASE_FIXTURE=both-branch \
  GITHUB_OUTPUT="${work}/both-output" GITHUB_ENV="${work}/both-env" \
  PATH="${work}/gh-both:${PATH}" \
  bash "${GUARD}" "${OWNER_REPO}" 333 both-branch >/dev/null 2>&1 || rc=$?
[ "${rc}" -eq 1 ] || fail "should exit 1 with both set, got ${rc}"
grep -qx 'base_branch=both-branch' "${work}/both-output" \
  || fail "GITHUB_OUTPUT was not preferred"
[ ! -s "${work}/both-env" ] || fail "GITHUB_ENV was written despite GITHUB_OUTPUT"
echo "ok: GITHUB_OUTPUT is preferred over GITHUB_ENV"

# --- 10. Missing args exits 2 --------------------------------------------
make_fake_gh "${work}/gh-any"
# Disable `set -e` for these assertions: the guard exits 2, which
# would terminate the harness before `rc=$?` is evaluated.
set +e
run_guard "${work}/gh-any" 0 0 >/dev/null 2>&1
rc=$?
set -e
[ "${rc}" -eq 2 ] || fail "no args should exit 2, got ${rc}"

set +e
run_guard "${work}/gh-any" 0 0 "${OWNER_REPO}" 123 >/dev/null 2>&1
rc=$?
set -e
[ "${rc}" -eq 2 ] || fail "only two args should exit 2, got ${rc}"

set +e
run_guard "${work}/gh-any" 0 0 "${OWNER_REPO}" >/dev/null 2>&1
rc=$?
set -e
[ "${rc}" -eq 2 ] || fail "only one arg should exit 2, got ${rc}"
echo "ok: missing args exits 2"

# --- 11. A broken gh exits 2 --------------------------------------------
# Write the broken fake gh directly (the make_fake_gh helper writes a
# working one; we need one that fails the GraphQL call).
mkdir -p "${work}/gh-broken"
cat > "${work}/gh-broken/gh" <<'SCRIPT'
#!/usr/bin/env bash
echo "broken" >&2
exit 1
SCRIPT
chmod +x "${work}/gh-broken/gh"
set +e
AHEAD_BY="0" MERGED_COUNT="0" PATH="${work}/gh-broken:${PATH}" \
  bash "${GUARD}" "${OWNER_REPO}" 999 some-branch 2>&1
rc=$?
set -e
[ "${rc}" -eq 2 ] || fail "broken gh should exit 2, got ${rc}"
echo "ok: a broken gh exits 2"

# --- 12. Workflow wiring matches the script's contract -------------------
# Nothing else pins the hand-wired env block and positional order, so a
# rename or a reorder would pass script-check and query the wrong ref in
# production.
for key in GH_TOKEN GH_REPO GH_PR_NUMBER GH_BASE_BRANCH; do
  grep -q "^          ${key}:" "${WORKFLOW}" \
    || fail "workflow does not set ${key} for the guard step"
done
grep -q '^  pull-requests: read$' "${WORKFLOW}" \
  || fail "workflow does not grant pull-requests: read"
expected="bash .github/scripts/ci-stranded-stack-guard.sh"
for key in GH_REPO GH_PR_NUMBER GH_BASE_BRANCH; do
  expected="${expected} \"\${${key}}\""
done
grep -Fq "${expected}" "${WORKFLOW}" \
  || fail "workflow does not pass repo, PR, and base to the guard in order"
echo "ok: workflow wiring matches the script contract"

# --- 13. The fixture fails closed on its own contract -------------------
# Every case above satisfies the fixture, so its rejection paths need
# their own pin: a loosened needle or a dropped binding check would
# otherwise leave the suite green, which is how the old two-substring
# check survived.
make_fake_gh "${work}/gh-selftest"
read -r -d '' good_query <<'QUERY' || true
query { repository(owner: $owner, name: $repo) { ref(qualifiedName: "refs/heads/main") { compare(headRef: $base) { aheadBy } } pullRequests(headRefName: $base, baseRefName: "main", states: MERGED, first: 1) { totalCount } } }
QUERY
read -r -d '' wrong_repo_query <<'QUERY' || true
query { repository(owner: $owner, name: "other-repo") { ref(qualifiedName: "refs/heads/main") { compare(headRef: $base) { aheadBy } } pullRequests(headRefName: $base, baseRefName: "main", states: MERGED, first: 1) { totalCount } } }
QUERY

rc=0
err="$(AHEAD_BY=0 MERGED_COUNT=0 BASE_FIXTURE=main \
  "${work}/gh-selftest/gh" --jq '.data' \
  -f "query=${wrong_repo_query}" -f base=main 2>&1 >/dev/null)" || rc=$?
[ "${rc}" -eq 1 ] || fail "fixture accepted a query against another repository (exit ${rc})"
echo "${err}" | grep -q "repository(owner" \
  || fail "wrong-repository refusal did not name the fragment: ${err}"

rc=0
err="$(AHEAD_BY=0 MERGED_COUNT=0 BASE_FIXTURE=main \
  "${work}/gh-selftest/gh" --jq '.data' \
  -f "query=${good_query}" -f base=other-branch 2>&1 >/dev/null)" || rc=$?
[ "${rc}" -eq 1 ] || fail "fixture accepted a mismatched base binding (exit ${rc})"
echo "${err}" | grep -q "expected 'main'" \
  || fail "binding refusal did not name the expected branch: ${err}"

rc=0
err="$(env -u BASE_FIXTURE AHEAD_BY=0 MERGED_COUNT=0 \
  "${work}/gh-selftest/gh" --jq '.data' \
  -f "query=${good_query}" -f base=main 2>&1 >/dev/null)" || rc=$?
[ "${rc}" -eq 1 ] || fail "fixture accepted a run with no expected base (exit ${rc})"
echo "${err}" | grep -q "BASE_FIXTURE" \
  || fail "unset-base refusal was not named: ${err}"

# The empty-value case is the real pin for the :? guard: without it, an
# empty BASE_FIXTURE compares equal to an empty binding and the fixture
# answers vacuously. set -u cannot catch this shape; the guard must.
rc=0
err="$(AHEAD_BY=0 MERGED_COUNT=0 BASE_FIXTURE='' \
  "${work}/gh-selftest/gh" --jq '.data' \
  -f "query=${good_query}" -f base= 2>&1 >/dev/null)" || rc=$?
[ "${rc}" -eq 1 ] || fail "fixture accepted an empty expected base (exit ${rc})"
echo "${err}" | grep -q "BASE_FIXTURE" \
  || fail "empty-base refusal was not named: ${err}"
echo "ok: the fixture rejects another repository, a wrong base, and unset or empty expectations"

echo "all ci-stranded-stack-guard tests passed"

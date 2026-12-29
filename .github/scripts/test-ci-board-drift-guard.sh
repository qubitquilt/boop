#!/usr/bin/env bash
# Contract test for ci-board-drift-guard.sh (#876, repo half).
#
# The fake `gh` serves canned JSON in GitHub's REST shape for the four
# catalog endpoints the guard reads, and records every write. It refuses
# unknown endpoints so a new unpinneable API call fails the test instead
# of passing vacuously. Worktree checks run against real temporary git
# repositories, so porcelain parsing, dirty-file ageing and prunable
# detection are exercised through git itself.
set -euo pipefail
GUARD=".github/scripts/ci-board-drift-guard.sh"
WORKFLOW=".github/workflows/board-drift-guard.yaml"
SCRIPT_CHECK=".github/workflows/script-check.yaml"
TICKET_MAP="docs/agents/ticket-map.md"
OWNER_REPO="qubitquilt/boop"
SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
MUTATIONS_LOG="${work}/mutations.log"
CAPTURE_FILE="${work}/captured-body.md"

fail() {
  echo "FAIL: $1"
  exit 1
}

assert_file_contains() {
  grep -Fq -- "$2" "$1" || fail "$3 (missing: $2)"
}
assert_output_contains() {
  grep -Fq -- "$2" <<< "$1" || fail "$3 (missing: $2)"
}
assert_file_absent() {
  if grep -Fq -- "$2" "$1"; then fail "$3 (unexpected: $2)"; fi
}

# Build a strict fake `gh`. GETs answer from GH_FIXTURE_DIR; POST/PATCH
# append to MUTATIONS_LOG and copy the request body to CAPTURE_FILE.
make_fake_gh() {
  local dir="$1"
  mkdir -p "${dir}"
  cat > "${dir}/gh" <<'SCRIPT'
#!/usr/bin/env bash
set -euo pipefail
[ "${1:-}" = api ] || { echo "fake gh: expected 'api', got ${1:-}" >&2; exit 1; }
endpoint="${2:-}"
shift 2
method=GET
jq_prog=""
captured=""
labels=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -X|--method) method="$2"; shift 2 ;;
    --jq) jq_prog="$2"; shift 2 ;;
    -F)
      if [[ "$2" == body=@* ]]; then captured="${2#body=@}"; fi
      shift 2 ;;
    -f)
      if [[ "$2" == labels[]=* ]]; then labels="${2#labels[]=}"; fi
      shift 2 ;;
    --silent|--paginate) shift ;;
    *) echo "fake gh: unexpected flag '$1'" >&2; exit 1 ;;
  esac
done

case "${method} ${endpoint}" in
  "GET repos/qubitquilt/boop/issues?state=all&per_page=100")
    fixture="issues.json" ;;
  "GET repos/qubitquilt/boop/branches?per_page=100")
    fixture="branches.json" ;;
  "GET repos/qubitquilt/boop/pulls?state=closed&per_page=100")
    fixture="pulls.json" ;;
  "GET repos/qubitquilt/boop/issues?state=open&labels=kind/drift-report&per_page=100")
    fixture="drift-issues.json" ;;
  "POST repos/qubitquilt/boop/issues")
    [ "${labels}" = "kind/drift-report" ] || {
      echo "fake gh: POST must set labels[]=kind/drift-report, got '${labels}'" >&2; exit 1; }
    [ -n "${captured}" ] && [ -f "${captured}" ] || {
      echo "fake gh: POST missing body file" >&2; exit 1; }
    printf 'POST %s\n' "${endpoint}" >> "${MUTATIONS_LOG:?}"
    cp "${captured}" "${CAPTURE_FILE:?}"
    [ -n "${jq_prog}" ] && exit 1
    exit 0 ;;
  "PATCH repos/qubitquilt/boop/issues/"*)
    [ -n "${captured}" ] && [ -f "${captured}" ] || {
      echo "fake gh: PATCH missing body file" >&2; exit 1; }
    printf 'PATCH %s\n' "${endpoint}" >> "${MUTATIONS_LOG:?}"
    cp "${captured}" "${CAPTURE_FILE:?}"
    [ -n "${jq_prog}" ] && exit 1
    exit 0 ;;
  *)
    echo "fake gh: unsupported ${method} ${endpoint}" >&2
    exit 1 ;;
esac

[ -n "${GH_FIXTURE_DIR:?}" ] || { echo "fake gh: GH_FIXTURE_DIR unset" >&2; exit 1; }
[ -r "${GH_FIXTURE_DIR}/${fixture}" ] || {
  echo "fake gh: missing fixture ${fixture}" >&2; exit 1; }
[ -n "${jq_prog}" ] || { echo "fake gh: GET missing --jq" >&2; exit 1; }
jq -r "${jq_prog}" "${GH_FIXTURE_DIR}/${fixture}"
SCRIPT
  chmod +x "${dir}/gh"
}

make_fixture() {
  local dir="${work}/fixtures/$1"
  mkdir -p "${dir}"
  printf '[]\n' > "${dir}/issues.json"
  printf '[]\n' > "${dir}/branches.json"
  printf '[]\n' > "${dir}/pulls.json"
  printf '[]\n' > "${dir}/drift-issues.json"
}

run_guard() {
  local fixture="$1" repo_dir="$2"
  : > "${MUTATIONS_LOG}"
  rm -f "${CAPTURE_FILE}"
  GH_FIXTURE_DIR="${work}/fixtures/${fixture}" \
  MUTATIONS_LOG="${MUTATIONS_LOG}" CAPTURE_FILE="${CAPTURE_FILE}" \
  DRIFT_TICKET_MAP="${SCRIPT_ROOT}/${TICKET_MAP}" \
  PATH="${work}/fake-gh:${PATH}" \
  bash "${GUARD}" "${OWNER_REPO}" "${repo_dir}"
}

# Create a real git repo with one commit; worktrees are added to it.
make_repo() {
  REPO_DIR="${work}/repos/$1"
  mkdir -p "${REPO_DIR}"
  git -C "${REPO_DIR}" init -q -b main
  git -C "${REPO_DIR}" config user.email drift@example.test
  git -C "${REPO_DIR}" config user.name drift
  echo base > "${REPO_DIR}/a.txt"
  git -C "${REPO_DIR}" add a.txt
  git -C "${REPO_DIR}" commit -qm init
}

add_worktree() {
  local branch="$2" kind="${3:-clean}"
  local path="${REPO_DIR}/wt-${branch}"
  git -C "${REPO_DIR}" worktree add -q -b "${branch}" "${path}"
  case "${kind}" in
    dirty-old)
      echo dirty > "${path}/a.txt"
      touch -d '2 days ago' "${path}/a.txt" ;;
    dirty-recent)
      echo dirty > "${path}/a.txt"
      touch "${path}/a.txt" ;;
    prunable)
      rm -rf "${path}" ;;
    *) ;;
  esac
}

# --- 0. Contract pins for workflow wiring --------------------------------
grep -q "^    - cron: '17 6 \* \* 1'" "${WORKFLOW}" \
  || fail "workflow is not scheduled weekly"
for key in 'contents: read' 'issues: write' 'pull-requests: read'; do
  grep -q "^  ${key}$" "${WORKFLOW}" || fail "workflow lacks ${key}"
done
grep -q '^    runs-on: boop-runner-set$' "${WORKFLOW}" \
  || fail "workflow does not use boop-runner-set"
grep -q '^    timeout-minutes: ' "${WORKFLOW}" \
  || fail "workflow has no timeout-minutes"
grep -q 'uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1' "${WORKFLOW}" \
  || fail "workflow does not pin actions/checkout to the repo SHA"
! grep -q '^  pull_request:' "${WORKFLOW}" \
  || fail "workflow must not run untrusted PR code with issues: write"
grep -q "^          GH_TOKEN: \\\${{ secrets.GITHUB_TOKEN }}\$" "${WORKFLOW}" \
  || fail "workflow does not pass GH_TOKEN"
grep -q "^          GH_REPO: \\\${{ github.repository }}\$" "${WORKFLOW}" \
  || fail "workflow does not pass GH_REPO"
grep -Fq "bash .github/scripts/ci-board-drift-guard.sh \"\${GH_REPO}\"" "${WORKFLOW}" \
  || fail "workflow does not invoke the guard with GH_REPO"
grep -Fq 'bash .github/scripts/test-ci-board-drift-guard.sh' "${SCRIPT_CHECK}" \
  || fail "script-check does not run the contract test"
grep -Fq 'shellcheck .github/scripts/ci-board-drift-guard.sh .github/scripts/test-ci-board-drift-guard.sh' "${SCRIPT_CHECK}" \
  || fail "script-check does not shellcheck the new scripts"
[ "$(grep -cF '.github/workflows/board-drift-guard.yaml' "${SCRIPT_CHECK}")" -ge 2 ] \
  || fail "script-check does not watch the new workflow on both PR and push"
echo "ok: workflow and script-check wiring"

make_fake_gh "${work}/fake-gh"

# --- 1. Fake gh fails closed on an unknown endpoint ----------------------
make_fixture "selftest"
set +e
err="$(GH_FIXTURE_DIR="${work}/fixtures/selftest" MUTATIONS_LOG="${MUTATIONS_LOG}" \
  PATH="${work}/fake-gh:${PATH}" gh api repos/qubitquilt/boop/unknown 2>&1)"
rc=$?
set -e
[ "${rc}" -eq 1 ] || fail "fake gh accepted an unknown endpoint (exit ${rc})"
grep -Fq "unsupported GET" <<< "${err}" \
  || fail "unknown endpoint refusal was unnamed: ${err}"
echo "ok: fake gh fails closed on unknown endpoints"

# --- 2. Clean run is silent ----------------------------------------------
# BOOP-77 maps to open issue #1121; #846/#1173/#741/#625 are Done. The
# merged PR closes Done ticket #846, and the recent dirty worktree is
# under a day old.
make_fixture "clean"
cat > "${work}/fixtures/clean/issues.json" <<'JSON'
[
  {"number": 1121, "state": "open", "labels": [], "pull_request": null},
  {"number": 876, "state": "open", "labels": [], "pull_request": null},
  {"number": 846, "state": "closed", "labels": [], "pull_request": null},
  {"number": 1173, "state": "closed", "labels": [], "pull_request": null},
  {"number": 741, "state": "closed", "labels": [], "pull_request": null},
  {"number": 625, "state": "closed", "labels": [], "pull_request": null}
]
JSON
cat > "${work}/fixtures/clean/branches.json" <<'JSON'
[{"name": "main"}, {"name": "BOOP-77-sibling-tests"}]
JSON
cat > "${work}/fixtures/clean/pulls.json" <<'JSON'
[
  {"number": 899, "title": "fix(web-tenant): close BOOP-482 (#846)", "body": "Closes #846", "html_url": "https://github.com/qubitquilt/boop/pull/899", "merged_at": "2026-12-01T00:00:00Z"},
  {"number": 898, "title": "unmerged (#876)", "body": "", "html_url": "https://github.com/qubitquilt/boop/pull/898", "merged_at": null}
]
JSON
make_repo "clean"
add_worktree "${REPO_DIR}" "fresh" "dirty-recent"
out="$(run_guard "clean" "${REPO_DIR}")"
assert_output_contains "${out}" "no board/repo drift found" "clean run did not report clean"
[ ! -s "${MUTATIONS_LOG}" ] || fail "clean run wrote to GitHub: $(cat "${MUTATIONS_LOG}")"
echo "ok: clean run is silent"

# --- 3. Remote branches for Done tickets ---------------------------------
make_fixture "branches"
cp "${work}/fixtures/clean/issues.json" "${work}/fixtures/branches/issues.json"
cat > "${work}/fixtures/branches/branches.json" <<'JSON'
[
  {"name": "boop-482-prompt-agent"},
  {"name": "BOOP-210"},
  {"name": "boop-876-still-open"}
]
JSON
make_repo "branches"
run_guard "branches" "${REPO_DIR}"
assert_file_contains "${CAPTURE_FILE}" "## Remote branches for Done tickets" "branch section missing"
assert_file_contains "${CAPTURE_FILE}" "[\`boop-482-prompt-agent\`](https://github.com/qubitquilt/boop/tree/boop-482-prompt-agent)" "branch link missing"
assert_file_contains "${CAPTURE_FILE}" "[BOOP-482](https://github.com/qubitquilt/boop/issues/846)" "alias ticket link missing"
assert_file_contains "${CAPTURE_FILE}" "[BOOP-210](https://github.com/qubitquilt/boop/issues/1173)" "legacy BOOP branch link missing"
assert_file_contains "${CAPTURE_FILE}" "## Unmapped legacy ticket ids (not checked)" "unmapped section missing"
assert_file_contains "${CAPTURE_FILE}" "1 legacy reference(s)" "unmapped count missing"
assert_file_contains "${CAPTURE_FILE}" "- BOOP-876" "unmapped legacy id missing"
assert_file_absent "${CAPTURE_FILE}" "https://github.com/qubitquilt/boop/issues/876" "unmapped id was falsely linked to an issue"
[ "$(wc -l < "${MUTATIONS_LOG}")" -eq 1 ] || fail "expected one POST, got: $(cat "${MUTATIONS_LOG}")"
grep -qx 'POST repos/qubitquilt/boop/issues' "${MUTATIONS_LOG}" \
  || fail "findings did not create an issue: $(cat "${MUTATIONS_LOG}")"
echo "ok: branches for Done tickets detected with links; unmapped ids surfaced"

# --- 4. Worktrees with uncommitted changes older than a day ---------------
make_fixture "dirty"
make_repo "dirty"
add_worktree "${REPO_DIR}" "stale-dirty" "dirty-old"
add_worktree "${REPO_DIR}" "fresh-dirty" "dirty-recent"
run_guard "dirty" "${REPO_DIR}"
assert_file_contains "${CAPTURE_FILE}" "## Worktrees with uncommitted changes older than a day" "dirty section missing"
assert_file_contains "${CAPTURE_FILE}" "wt-stale-dirty" "old dirty worktree not named"
assert_file_contains "${CAPTURE_FILE}" "branch \`stale-dirty\`" "old dirty worktree branch not named"
assert_file_absent "${CAPTURE_FILE}" "fresh-dirty" "recent dirty worktree was reported"
echo "ok: day-old uncommitted worktree detected, recent one ignored"

# --- 5. Prunable worktrees -----------------------------------------------
make_fixture "prunable"
make_repo "prunable"
add_worktree "${REPO_DIR}" "gone-branch" "prunable"
run_guard "prunable" "${REPO_DIR}"
assert_file_contains "${CAPTURE_FILE}" "## Prunable worktrees" "prunable section missing"
assert_file_contains "${CAPTURE_FILE}" "wt-gone-branch" "prunable worktree not named"
assert_file_contains "${CAPTURE_FILE}" "branch \`gone-branch\`" "prunable branch not named"
assert_file_contains "${CAPTURE_FILE}" "git worktree prune" "no prune instruction"
echo "ok: prunable worktree detected"

# --- 6a. Merged PRs referencing tickets that are not Done -----------------
make_fixture "prs"
cat > "${work}/fixtures/prs/issues.json" <<'JSON'
[
  {"number": 876, "state": "open", "labels": [], "pull_request": null},
  {"number": 846, "state": "closed", "labels": [], "pull_request": null}
]
JSON
cat > "${work}/fixtures/prs/pulls.json" <<'JSON'
[
  {"number": 877, "title": "docs: slice", "body": "Closes #876. Runs alongside BOOP-482.", "html_url": "https://github.com/qubitquilt/boop/pull/877", "merged_at": "2026-12-20T00:00:00Z"}
]
JSON
make_repo "prs"
run_guard "prs" "${REPO_DIR}"
assert_file_contains "${CAPTURE_FILE}" "## Merged PRs referencing tickets that are not Done" "PR section missing"
assert_file_contains "${CAPTURE_FILE}" "[#877](https://github.com/qubitquilt/boop/pull/877)" "PR link missing"
assert_file_contains "${CAPTURE_FILE}" "[issue #876](https://github.com/qubitquilt/boop/issues/876)" "ticket link missing"
assert_file_absent "${CAPTURE_FILE}" "BOOP-482" "Done alias reference was reported as drift"
echo "ok: merged PR referencing a not-Done ticket detected"

# --- 6b. A `Part of #NNN` slice PR is not drift ---------------------------
make_fixture "part-of"
cp "${work}/fixtures/prs/issues.json" "${work}/fixtures/part-of/issues.json"
cat > "${work}/fixtures/part-of/pulls.json" <<'JSON'
[
  {"number": 880, "title": "docs: slice", "body": "Part of #876 (PART OF: #876).", "html_url": "https://github.com/qubitquilt/boop/pull/880", "merged_at": "2026-12-20T00:00:00Z"}
]
JSON
make_repo "part-of"
out="$(run_guard "part-of" "${REPO_DIR}")"
assert_output_contains "${out}" "no board/repo drift found" "Part of slice PR was reported as drift"
[ ! -s "${MUTATIONS_LOG}" ] || fail "Part of slice PR wrote to GitHub: $(cat "${MUTATIONS_LOG}")"
echo "ok: Part of #NNN slice PR excluded from drift"

# --- 7. Mixed findings produce one report with all links ------------------
make_fixture "mixed"
cat > "${work}/fixtures/mixed/issues.json" <<'JSON'
[
  {"number": 876, "state": "open", "labels": [], "pull_request": null},
  {"number": 846, "state": "closed", "labels": [], "pull_request": null}
]
JSON
cat > "${work}/fixtures/mixed/branches.json" <<'JSON'
[{"name": "boop-482-prompt-agent"}]
JSON
cat > "${work}/fixtures/mixed/pulls.json" <<'JSON'
[
  {"number": 877, "title": "docs: slice", "body": "Closes #876", "html_url": "https://github.com/qubitquilt/boop/pull/877", "merged_at": "2026-12-20T00:00:00Z"}
]
JSON
make_repo "mixed"
add_worktree "${REPO_DIR}" "mixed-old" "dirty-old"
add_worktree "${REPO_DIR}" "mixed-gone" "prunable"
run_guard "mixed" "${REPO_DIR}"
for header in \
  '## Remote branches for Done tickets' \
  '## Worktrees with uncommitted changes older than a day' \
  '## Prunable worktrees' \
  '## Merged PRs referencing tickets that are not Done'; do
  assert_file_contains "${CAPTURE_FILE}" "${header}" "mixed report missing ${header}"
done
assert_file_contains "${CAPTURE_FILE}" "https://github.com/qubitquilt/boop/tree/boop-482-prompt-agent" "branch link missing"
assert_file_contains "${CAPTURE_FILE}" "https://github.com/qubitquilt/boop/issues/846" "ticket link missing"
assert_file_contains "${CAPTURE_FILE}" "https://github.com/qubitquilt/boop/pull/877" "PR link missing"
assert_file_contains "${CAPTURE_FILE}" "https://github.com/qubitquilt/boop/issues/876" "open ticket link missing"
assert_file_contains "${CAPTURE_FILE}" "wt-mixed-old" "dirty worktree missing"
assert_file_contains "${CAPTURE_FILE}" "wt-mixed-gone" "prunable worktree missing"
assert_file_contains "${CAPTURE_FILE}" "Board-side checks" "board-half note missing"
[ "$(wc -l < "${MUTATIONS_LOG}")" -eq 1 ] || fail "mixed findings did not use one issue: $(cat "${MUTATIONS_LOG}")"
echo "ok: mixed findings in one report with links"

# --- 8. Issue update is idempotent (body replaced, no duplicates) ---------
make_fixture "update"
cp "${work}/fixtures/mixed/"*.json "${work}/fixtures/update/"
cat > "${work}/fixtures/update/drift-issues.json" <<'JSON'
[
  {"number": 778, "title": "unrelated issue", "labels": [{"name": "kind/drift-report"}]},
  {"number": 777, "title": "ci: board/repo drift report", "labels": [{"name": "kind/drift-report"}]}
]
JSON
make_repo "update"
add_worktree "${REPO_DIR}" "update-gone" "prunable"
run_guard "update" "${REPO_DIR}" >/dev/null
cp "${MUTATIONS_LOG}" "${work}/patch1.log"
cp "${CAPTURE_FILE}" "${work}/first-body.md"
run_guard "update" "${REPO_DIR}" >/dev/null
cp "${MUTATIONS_LOG}" "${work}/patch2.log"
cp "${CAPTURE_FILE}" "${work}/second-body.md"
# Ignore only the UTC date line stamped into the header.
diff -u <(sed '/^Weekly repository-side drift guard for /d' "${work}/first-body.md") \
        <(sed '/^Weekly repository-side drift guard for /d' "${work}/second-body.md") \
  || fail "repeated runs did not produce an identical report body"
for log in patch1 patch2; do
  [ "$(wc -l < "${work}/${log}.log")" -eq 1 ] \
    || fail "expected one write per run in ${log}: $(cat "${work}/${log}.log")"
  grep -qx 'PATCH repos/qubitquilt/boop/issues/777' "${work}/${log}.log" \
    || fail "PATCH did not target the existing drift issue: $(cat "${work}/${log}.log")"
  ! grep -q '^POST ' "${work}/${log}.log" || fail "update created a duplicate issue"
done
echo "ok: existing drift issue body replaced idempotently"

# --- 9. Fail closed when gh cannot serve a catalog ------------------------
make_fixture "broken"
rm -f "${work}/fixtures/broken/pulls.json"
make_repo "broken"
set +e
err="$(run_guard "broken" "${REPO_DIR}" 2>&1)"
rc=$?
set -e
[ "${rc}" -eq 2 ] || fail "broken gh should exit 2, got ${rc}: ${err}"
assert_output_contains "${err}" "gh api repos/qubitquilt/boop/pulls?state=closed&per_page=100 failed" "failure was unnamed"
assert_output_contains "${err}" "::error::" "fatal did not annotate the Actions log"
[ ! -s "${MUTATIONS_LOG}" ] || fail "a failed lookup still wrote an issue"
echo "ok: failed lookup exits 2, annotates, and writes nothing"

# --- 10a. Open issue with status:done label is Done -----------------------
make_fixture "status-done"
cat > "${work}/fixtures/status-done/issues.json" <<'JSON'
[
  {"number": 846, "state": "open", "labels": [{"name": "status:done"}], "pull_request": null}
]
JSON
cat > "${work}/fixtures/status-done/branches.json" <<'JSON'
[{"name": "boop-482-prompt-agent"}]
JSON
make_repo "status-done"
run_guard "status-done" "${REPO_DIR}"
assert_file_contains "${CAPTURE_FILE}" "## Remote branches for Done tickets" "status:done issue not treated as Done"
assert_file_contains "${CAPTURE_FILE}" "[BOOP-482](https://github.com/qubitquilt/boop/issues/846)" "status:done branch link missing"
echo "ok: status:done label on an open issue is treated as Done"

# --- 10b. Entries with pull_request set are excluded from the catalog -----
make_fixture "pr-entry"
cat > "${work}/fixtures/pr-entry/issues.json" <<'JSON'
[
  {"number": 876, "state": "closed", "labels": [], "pull_request": {"url": "https://api.github.com/repos/qubitquilt/boop/pulls/876"}}
]
JSON
cat > "${work}/fixtures/pr-entry/pulls.json" <<'JSON'
[
  {"number": 876, "title": "feature (#876)", "body": "Closes #876", "html_url": "https://github.com/qubitquilt/boop/pull/876", "merged_at": "2026-12-20T00:00:00Z"}
]
JSON
make_repo "pr-entry"
out="$(run_guard "pr-entry" "${REPO_DIR}")"
assert_output_contains "${out}" "no board/repo drift found" "pull_request entry leaked into the issue catalog"
[ ! -s "${MUTATIONS_LOG}" ] || fail "PR-shaped issue entry wrote to GitHub"
echo "ok: pull_request entries excluded from the issue catalog"

# --- 10c. Unmapped modern boop-<n> branch is reported, not linked ---------
make_fixture "unmapped-modern"
cat > "${work}/fixtures/unmapped-modern/issues.json" <<'JSON'
[
  {"number": 1600, "state": "closed", "labels": [], "pull_request": null}
]
JSON
cat > "${work}/fixtures/unmapped-modern/branches.json" <<'JSON'
[{"name": "boop-1600-modern"}]
JSON
make_repo "unmapped-modern"
run_guard "unmapped-modern" "${REPO_DIR}"
assert_file_contains "${CAPTURE_FILE}" "## Unmapped legacy ticket ids (not checked)" "unmapped section missing"
assert_file_contains "${CAPTURE_FILE}" "1 legacy reference(s)" "unmapped count missing"
assert_file_contains "${CAPTURE_FILE}" "- BOOP-1600" "unmapped id missing"
assert_file_absent "${CAPTURE_FILE}" "## Remote branches for Done tickets" "unmapped branch was reported as Done drift"
assert_file_absent "${CAPTURE_FILE}" "https://github.com/qubitquilt/boop/issues/1600" "unmapped id was falsely linked to issue #1600"
echo "ok: unmapped modern boop-<n> branch surfaced without a false link"

# --- 10d. A ref naming a non-existent issue is skipped --------------------
make_fixture "missing-issue"
cat > "${work}/fixtures/missing-issue/pulls.json" <<'JSON'
[
  {"number": 881, "title": "fix: unrelated", "body": "Closes #99999", "html_url": "https://github.com/qubitquilt/boop/pull/881", "merged_at": "2026-12-20T00:00:00Z"}
]
JSON
make_repo "missing-issue"
out="$(run_guard "missing-issue" "${REPO_DIR}")"
assert_output_contains "${out}" "no board/repo drift found" "non-existent issue ref was reported"
[ ! -s "${MUTATIONS_LOG}" ] || fail "non-existent issue ref wrote to GitHub"
echo "ok: ref to a non-existent issue skipped"

echo "all ci-board-drift-guard tests passed"

#!/usr/bin/env bash
# Contract test for digest-pin-review-gate.sh (#1618).
#
# Uses a fake `gh` on PATH to serve canned PR/reviews payloads and
# record auto-merge attempts, proving: no approval on the current
# head arms nothing (check and arm paths), an approval by anyone
# other than @qubit-quilt-agent or on another commit arms nothing, a
# qualifying approval arms auto-merge, an already-armed PR whose head
# moved is disarmed, and a failed arm/disarms fails loud.
set -euo pipefail

SCRIPT=".github/scripts/digest-pin-review-gate.sh"
REPO="qubitquilt/boop"
PR="1617"
HEAD_SHA="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
STALE_SHA="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

fakebin="${work}/bin"
mkdir -p "${fakebin}"
calls="${work}/calls"

cat > "${fakebin}/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${GH_CALLS}"
case "$*" in
  *"pulls/"*"/reviews"*)
    printf '%s\n' "${STUB_REVIEWS_JSON}"
    exit 0
    ;;
  "pr view "*)
    printf '%s\n' "${STUB_ARMED:-false}"
    exit 0
    ;;
  api\ repos/*"/pulls/"*)
    printf '{"head":{"sha":"%s","ref":"chore/sync-image-digests-1"},"state":"open"}\n' "${STUB_HEAD_SHA}"
    exit 0
    ;;
  "pr merge "*)
    exit "${STUB_MERGE_RC:-0}"
    ;;
  *)
    printf 'unexpected gh call: %s\n' "$*" >&2
    exit 98
    ;;
esac
EOF
chmod 0755 "${fakebin}/gh"

fail() {
  echo "FAIL: $1"
  exit 1
}

# run_gate <label> <want-rc> <want-text> <head-sha> <reviews-json> <merge-rc> <armed> <args...>
run_gate() {
  local label="$1" want_rc="$2" want_text="$3" head_sha="$4" reviews_json="$5" merge_rc="$6" armed="$7"
  shift 7
  : > "${calls}"
  local rc=0 out
  out="$(
    PATH="${fakebin}:${PATH}" GH_CALLS="${calls}" \
      STUB_HEAD_SHA="${head_sha}" STUB_REVIEWS_JSON="${reviews_json}" STUB_MERGE_RC="${merge_rc}" STUB_ARMED="${armed}" \
      bash "${SCRIPT}" "$@" 2>&1
  )" || rc=$?
  [ "${rc}" -eq "${want_rc}" ] || fail "${label}: expected exit ${want_rc}, got ${rc} (output: ${out})"
  [[ "${out}" == *"${want_text}"* ]] || fail "${label}: expected output containing '${want_text}', got: ${out}"
}

assert_merge_armed() {
  grep -q "pr merge ${PR} --auto --squash" "${calls}" || fail "$1: expected auto-merge to be armed (calls: $(cat "${calls}"))"
}

assert_merge_not_armed() {
  if grep -q "pr merge ${PR} --auto" "${calls}"; then
    fail "$1: auto-merge must not be armed (calls: $(cat "${calls}"))"
  fi
}

assert_disarmed() {
  grep -q "pr merge ${PR} --disable-auto" "${calls}" || fail "$1: expected auto-merge to be disarmed (calls: $(cat "${calls}"))"
}

reviews_none='[]'
reviews_other_user='[{"user":{"login":"someone-else"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"}]'
reviews_stale_commit='[{"user":{"login":"qubit-quilt-agent"},"state":"APPROVED","commit_id":"'${STALE_SHA}'"}]'
reviews_changes_requested='[{"user":{"login":"qubit-quilt-agent"},"state":"CHANGES_REQUESTED","commit_id":"'${HEAD_SHA}'"}]'
reviews_approved='[{"user":{"login":"qubit-quilt-agent"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"}]'

# 1. check, no reviews at all: waits, arms nothing (the PR #1617 shape).
run_gate "check pending" 0 "waiting for @qubit-quilt-agent CODEOWNERS approval" \
  "${HEAD_SHA}" "${reviews_none}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check pending"

# 2. check, approval by a non-code-owner: still waits.
run_gate "check other user" 0 "waiting for @qubit-quilt-agent CODEOWNERS approval" \
  "${HEAD_SHA}" "${reviews_other_user}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check other user"

# 3. check, code-owner approval on a stale commit: still waits.
run_gate "check stale commit" 0 "waiting for @qubit-quilt-agent CODEOWNERS approval" \
  "${HEAD_SHA}" "${reviews_stale_commit}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check stale commit"

# 4. check, code-owner changes-requested on the head: still waits.
run_gate "check changes requested" 0 "waiting for @qubit-quilt-agent CODEOWNERS approval" \
  "${HEAD_SHA}" "${reviews_changes_requested}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check changes requested"

# 5. check, qualifying approval on the head: arms auto-merge.
run_gate "check approved" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_approved}" 0 false check "${REPO}" "${PR}"
assert_merge_armed "check approved"

# 6. check, qualifying approval but the arm fails: loud failure.
run_gate "check arm fails" 1 "Auto-merge not enabled for PR #${PR}" \
  "${HEAD_SHA}" "${reviews_approved}" 22 false check "${REPO}" "${PR}"

# 7. arm with the head-matching approval: arms auto-merge.
run_gate "arm matching" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_none}" 0 false arm "${REPO}" "${PR}" "${HEAD_SHA}"
assert_merge_armed "arm matching"

# 8. arm with a stale approval (new push since review): arms nothing.
run_gate "arm stale" 0 "stale approval, auto-merge not armed" \
  "${HEAD_SHA}" "${reviews_none}" 0 false arm "${REPO}" "${PR}" "${STALE_SHA}"
assert_merge_not_armed "arm stale"

# 9. arm matching but the arm fails: loud failure.
run_gate "arm fails" 1 "Auto-merge not enabled for PR #${PR}" \
  "${HEAD_SHA}" "${reviews_none}" 22 false arm "${REPO}" "${PR}" "${HEAD_SHA}"

# 10. Unreadable head SHA fails closed and arms nothing.
run_gate "check bad head" 1 "not a commit SHA; auto-merge not armed" \
  "notasha" "${reviews_approved}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check bad head"

# 11. Pending head with auto-merge already armed by an earlier
# approval: disarms instead of leaving the new head to merge.
run_gate "check pending disarms" 0 "Auto-merge disarmed for PR #${PR}" \
  "${HEAD_SHA}" "${reviews_none}" 0 true check "${REPO}" "${PR}"
assert_disarmed "check pending disarms"
assert_merge_not_armed "check pending disarms"

# 12. Disarming failure is loud, never a quiet unapproved merge.
run_gate "check disarm fails" 1 "Could not disarm auto-merge for PR #${PR}" \
  "${HEAD_SHA}" "${reviews_none}" 22 true check "${REPO}" "${PR}"

# 13. Stale arm approval with auto-merge already armed: disarms.
run_gate "arm stale disarms" 0 "Auto-merge disarmed for PR #${PR}" \
  "${HEAD_SHA}" "${reviews_none}" 0 true arm "${REPO}" "${PR}" "${STALE_SHA}"
assert_disarmed "arm stale disarms"

# 14. Qualifying approval when auto-merge is already armed: no-op success.
run_gate "check already armed" 0 "Auto-merge already enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_approved}" 0 true check "${REPO}" "${PR}"
assert_merge_not_armed "check already armed"

# 15. Usage errors exit 2.
rc=0
bash "${SCRIPT}" check "${REPO}" > /dev/null 2>&1 || rc=$?
[ "${rc}" -eq 2 ] || fail "usage: expected exit 2, got ${rc}"
rc=0
bash "${SCRIPT}" bogus "${REPO}" "${PR}" > /dev/null 2>&1 || rc=$?
[ "${rc}" -eq 2 ] || fail "usage bogus mode: expected exit 2, got ${rc}"

echo "PASS: all digest-pin-review-gate.sh contract tests passed"

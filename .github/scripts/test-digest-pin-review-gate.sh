#!/usr/bin/env bash
# Contract test for digest-pin-review-gate.sh (#1618).
#
# Uses a fake `gh` on PATH to serve canned PR/reviews payloads and
# record auto-merge attempts, proving: no approval on the current
# head arms nothing (check and arm paths), an approval by anyone
# other than a qualifying approver (@qubit-quilt-agent or repository
# owner @michaelruelas) or on another commit arms nothing, a
# qualifying approval (either approver) arms auto-merge, an
# already-armed PR whose head moved is disarmed, a failed
# arm/disarm fails loud, and a failed read (PR, auto-merge state, or
# reviews) on an armed PR disarms
# before exiting non-zero instead of leaving the armed PR free to
# merge an unreviewed head, and an owner-lookup drift or failure
# warns loudly without dropping the maintainer from the approver
# set. The shim matches the exact argument
# shapes the gate script passes (flags included) and applies the
# script's own --jq program to its fixture, so dropping a flag or
# changing the jq program breaks a case here instead of passing
# against a payload real `gh` would never return.
set -euo pipefail

SCRIPT=".github/scripts/digest-pin-review-gate.sh"
REPO="qubitquilt/boop"
PR="1617"
HEAD_SHA="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
STALE_SHA="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
CODEOWNER="qubit-quilt-agent"
REPO_OWNER="michaelruelas"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

fakebin="${work}/bin"
mkdir -p "${fakebin}"
calls="${work}/calls"

cat > "${fakebin}/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${GH_CALLS}"
case "$*" in
  "api repos/qubitquilt/boop/pulls/1617/reviews --paginate")
    if [ "${STUB_REVIEWS_RC:-0}" -ne 0 ]; then
      exit "${STUB_REVIEWS_RC}"
    fi
    printf '%s\n' "${STUB_REVIEWS_JSON}"
    ;;
  "api repos/qubitquilt/boop/pulls/1617")
    if [ "${STUB_PR_RC:-0}" -ne 0 ]; then
      exit "${STUB_PR_RC}"
    fi
    printf '{"head":{"sha":"%s","ref":"chore/sync-image-digests-1"},"state":"open"}\n' "${STUB_HEAD_SHA}"
    ;;
  "pr view 1617 --repo qubitquilt/boop --json autoMergeRequest --jq "*)
    if [ "${STUB_ARMED_RC:-0}" -ne 0 ]; then
      exit "${STUB_ARMED_RC}"
    fi
    # Apply the gate script's own jq program to the fixture, the way
    # real `gh --jq` would; a missing or changed program shows here.
    all_args="$*"
    program="${all_args#*--jq }"
    if [ "${STUB_ARMED:-false}" = "true" ]; then
      fixture='{"autoMergeRequest":{"enabledBy":{"login":"github-actions[bot]"}}}'
    else
      fixture='{"autoMergeRequest":null}'
    fi
    printf '%s' "${fixture}" | jq -r "${program}"
    ;;
  "pr merge 1617 --auto --squash --repo qubitquilt/boop")
    exit "${STUB_MERGE_RC:-0}"
    ;;
  "pr merge 1617 --disable-auto --repo qubitquilt/boop")
    exit "${STUB_MERGE_RC:-0}"
    ;;
  "api repos/qubitquilt/boop --jq .owner.login // empty")
    if [ "${STUB_OWNER_RC:-0}" -ne 0 ]; then
      exit "${STUB_OWNER_RC}"
    fi
    fixture='{"owner":{"login":"'"${STUB_OWNER_LOGIN-michaelruelas}"'"}}'
    all_args="$*"
    program="${all_args#*--jq }"
    printf '%s' "${fixture}" | jq -r "${program}"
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
# Read-failure knobs ride in as call-prefix env (STUB_PR_RC,
# STUB_REVIEWS_RC, STUB_ARMED_RC, STUB_OWNER_RC, STUB_OWNER_LOGIN)
# and are consumed here so they cannot leak into the next case.
run_gate() {
  local label="$1" want_rc="$2" want_text="$3" head_sha="$4" reviews_json="$5" merge_rc="$6" armed="$7"
  local pr_rc="${STUB_PR_RC:-0}" reviews_rc="${STUB_REVIEWS_RC:-0}" armed_rc="${STUB_ARMED_RC:-0}"
  local owner_rc="${STUB_OWNER_RC:-0}" owner_login="${STUB_OWNER_LOGIN-michaelruelas}"
  unset STUB_PR_RC STUB_REVIEWS_RC STUB_ARMED_RC STUB_OWNER_RC STUB_OWNER_LOGIN
  shift 7
  : > "${calls}"
  local rc=0 out
  out="$(
    PATH="${fakebin}:${PATH}" GH_CALLS="${calls}" \
      STUB_HEAD_SHA="${head_sha}" STUB_REVIEWS_JSON="${reviews_json}" STUB_MERGE_RC="${merge_rc}" STUB_ARMED="${armed}" \
      STUB_PR_RC="${pr_rc}" STUB_REVIEWS_RC="${reviews_rc}" STUB_ARMED_RC="${armed_rc}" \
      STUB_OWNER_RC="${owner_rc}" STUB_OWNER_LOGIN="${owner_login}" \
      bash "${SCRIPT}" "$@" 2>&1
  )" || rc=$?
  printf '%s\n' "${out}" > "${work}/last_output"
  [ "${rc}" -eq "${want_rc}" ] || fail "${label}: expected exit ${want_rc}, got ${rc} (output: ${out})"
  [[ "${out}" == *"${want_text}"* ]] || fail "${label}: expected output containing '${want_text}', got: ${out}"
}

assert_no_warning() {
  if grep -qF '::warning::' "${work}/last_output"; then
    fail "$1: unexpected ::warning:: in output: $(cat "${work}/last_output")"
  fi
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
reviews_lookalike='[{"user":{"login":"michaelruelas-bot"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"}]'
reviews_stale_commit='[{"user":{"login":"qubit-quilt-agent"},"state":"APPROVED","commit_id":"'${STALE_SHA}'"}]'
reviews_changes_requested='[{"user":{"login":"qubit-quilt-agent"},"state":"CHANGES_REQUESTED","commit_id":"'${HEAD_SHA}'"}]'
reviews_approved='[{"user":{"login":"qubit-quilt-agent"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"}]'
reviews_approved_then_cr='[{"user":{"login":"qubit-quilt-agent"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"},{"user":{"login":"qubit-quilt-agent"},"state":"CHANGES_REQUESTED","commit_id":"'${HEAD_SHA}'"}]'
reviews_cr_then_approved='[{"user":{"login":"qubit-quilt-agent"},"state":"CHANGES_REQUESTED","commit_id":"'${HEAD_SHA}'"},{"user":{"login":"qubit-quilt-agent"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"}]'
reviews_owner_approved='[{"user":{"login":"michaelruelas"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"}]'
reviews_owner_stale_commit='[{"user":{"login":"michaelruelas"},"state":"APPROVED","commit_id":"'${STALE_SHA}'"}]'
reviews_owner_approved_then_cr='[{"user":{"login":"michaelruelas"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"},{"user":{"login":"michaelruelas"},"state":"CHANGES_REQUESTED","commit_id":"'${HEAD_SHA}'"}]'
reviews_owner_approved_mixed_case='[{"user":{"login":"MichaelRuelas"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"}]'
reviews_codeowner_approved_upper='[{"user":{"login":"QUBIT-QUILT-AGENT"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"}]'
reviews_owner_mixed_case_then_cr='[{"user":{"login":"MichaelRuelas"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"},{"user":{"login":"michaelruelas"},"state":"CHANGES_REQUESTED","commit_id":"'${HEAD_SHA}'"}]'

# E1a: Owner login is resolved at startup via the exact --jq program;
# when it matches the configured maintainer there is no drift warning
# and the maintainer's approval arms in check mode.
STUB_OWNER_LOGIN="michaelruelas" run_gate "check owner resolved matches constant" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_owner_approved}" 0 false check "${REPO}" "${PR}"
assert_no_warning "check owner resolved matches constant"
grep -qF "api repos/${REPO} --jq .owner.login // empty" "${calls}" \
  || fail "check owner resolved matches constant: missing exact owner --jq API call (calls: $(cat "${calls}"))"
assert_merge_armed "check owner resolved matches constant"

# E1b (B1): for qubitquilt/boop the API owner is the owning org, not
# the maintainer. The drift warning names both values, but the static
# approver set stays intact and @michaelruelas still arms in both
# check and arm mode (the #1629 regression the review flagged).
STUB_OWNER_LOGIN="qubitquilt" run_gate "check org owner drift keeps maintainer" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_owner_approved}" 0 false check "${REPO}" "${PR}"
grep -qF "::warning::Resolved repo owner '@qubitquilt' differs from configured maintainer '@michaelruelas'" "${work}/last_output" \
  || fail "check org owner drift keeps maintainer: missing drift warning: $(cat "${work}/last_output")"
assert_merge_armed "check org owner drift keeps maintainer"

STUB_OWNER_LOGIN="qubitquilt" run_gate "arm org owner drift keeps maintainer" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_none}" 0 false arm "${REPO}" "${PR}" "${HEAD_SHA}" "${REPO_OWNER}"
assert_merge_armed "arm org owner drift keeps maintainer"

# E1c: a failed owner lookup warns loudly instead of disappearing,
# while the configured maintainer remains a qualifying approver.
STUB_OWNER_RC=1 run_gate "check owner lookup fails warns" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_owner_approved}" 0 false check "${REPO}" "${PR}"
grep -qF "::warning::Could not read owner of '${REPO}'" "${work}/last_output" \
  || fail "check owner lookup fails warns: missing lookup warning: $(cat "${work}/last_output")"
assert_merge_armed "check owner lookup fails warns"

# E1d: an empty owner answer also warns loudly and keeps the pin.
STUB_OWNER_LOGIN="" run_gate "check owner lookup empty warns" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_owner_approved}" 0 false check "${REPO}" "${PR}"
grep -qF "::warning::Empty owner login from gh api repos/${REPO}" "${work}/last_output" \
  || fail "check owner lookup empty warns: missing empty-owner warning: $(cat "${work}/last_output")"
assert_merge_armed "check owner lookup empty warns"

# E3: Owner approval followed by COMMENTED: approval persists (not erased).
reviews_owner_approved_then_commented='[{"user":{"login":"michaelruelas"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"},{"user":{"login":"michaelruelas"},"state":"COMMENTED","commit_id":"'${HEAD_SHA}'"}]'
run_gate "check owner approved then commented persists" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_owner_approved_then_commented}" 0 false check "${REPO}" "${PR}"
assert_merge_armed "check owner approved then commented persists"

# E4: Owner approval followed by PENDING: approval persists (not erased).
reviews_owner_approved_then_pending='[{"user":{"login":"michaelruelas"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"},{"user":{"login":"michaelruelas"},"state":"PENDING","commit_id":"'${HEAD_SHA}'"}]'
run_gate "check owner approved then pending persists" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_owner_approved_then_pending}" 0 false check "${REPO}" "${PR}"
assert_merge_armed "check owner approved then pending persists"

# E5: CODEOWNER bot approval followed by COMMENTED: approval persists.
reviews_codeowner_approved_then_commented='[{"user":{"login":"qubit-quilt-agent"},"state":"APPROVED","commit_id":"'${HEAD_SHA}'"},{"user":{"login":"qubit-quilt-agent"},"state":"COMMENTED","commit_id":"'${HEAD_SHA}'"}]'
run_gate "check codeowner approved then commented persists" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_codeowner_approved_then_commented}" 0 false check "${REPO}" "${PR}"
assert_merge_armed "check codeowner approved then commented persists"

# 1. check, no reviews at all: waits, arms nothing (the PR #1617 shape).
run_gate "check pending" 0 "waiting for @qubit-quilt-agent or @michaelruelas approval" \
  "${HEAD_SHA}" "${reviews_none}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check pending"

# 2. check, approval by a non-code-owner: still waits.
run_gate "check other user" 0 "waiting for @qubit-quilt-agent or @michaelruelas approval" \
  "${HEAD_SHA}" "${reviews_other_user}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check other user"

# 3. check, code-owner approval on a stale commit: still waits.
run_gate "check stale commit" 0 "waiting for @qubit-quilt-agent or @michaelruelas approval" \
  "${HEAD_SHA}" "${reviews_stale_commit}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check stale commit"

# 4. check, code-owner changes-requested on the head: still waits.
run_gate "check changes requested" 0 "waiting for @qubit-quilt-agent or @michaelruelas approval" \
  "${HEAD_SHA}" "${reviews_changes_requested}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check changes requested"

# 5. check, qualifying approval on the head: arms auto-merge.
run_gate "check approved" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_approved}" 0 false check "${REPO}" "${PR}"
assert_merge_armed "check approved"

# 6. check, qualifying approval but the arm fails: loud failure.
run_gate "check arm fails" 1 "Auto-merge not enabled for PR #${PR}" \
  "${HEAD_SHA}" "${reviews_approved}" 22 false check "${REPO}" "${PR}"

# 7. arm with the head-matching code-owner approval: arms auto-merge.
run_gate "arm matching" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_none}" 0 false arm "${REPO}" "${PR}" "${HEAD_SHA}" "${CODEOWNER}"
assert_merge_armed "arm matching"

# 8. arm with a stale approval (new push since review): arms nothing.
run_gate "arm stale" 0 "stale approval, auto-merge not armed" \
  "${HEAD_SHA}" "${reviews_none}" 0 false arm "${REPO}" "${PR}" "${STALE_SHA}" "${CODEOWNER}"
assert_merge_not_armed "arm stale"

# 9. arm matching but the arm fails: loud failure.
run_gate "arm fails" 1 "Auto-merge not enabled for PR #${PR}" \
  "${HEAD_SHA}" "${reviews_none}" 22 false arm "${REPO}" "${PR}" "${HEAD_SHA}" "${CODEOWNER}"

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
  "${HEAD_SHA}" "${reviews_none}" 0 true arm "${REPO}" "${PR}" "${STALE_SHA}" "${CODEOWNER}"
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
# arm without the reviewer login is a usage error, not a stale approval.
rc=0
bash "${SCRIPT}" arm "${REPO}" "${PR}" "${HEAD_SHA}" > /dev/null 2>&1 || rc=$?
[ "${rc}" -eq 2 ] || fail "usage arm missing reviewer: expected exit 2, got ${rc}"
# arm with an empty or non-SHA approved commit is a usage error.
rc=0
bash "${SCRIPT}" arm "${REPO}" "${PR}" "" "${CODEOWNER}" > /dev/null 2>&1 || rc=$?
[ "${rc}" -eq 2 ] || fail "usage arm empty sha: expected exit 2, got ${rc}"
rc=0
bash "${SCRIPT}" arm "${REPO}" "${PR}" "notasha" "${CODEOWNER}" > /dev/null 2>&1 || rc=$?
[ "${rc}" -eq 2 ] || fail "usage arm non-sha: expected exit 2, got ${rc}"

# 16. B1: reviews lookup fails on an unarmed PR: loud failure, arms nothing.
STUB_REVIEWS_RC=1 run_gate "check reviews read fails" 1 "Could not read reviews for PR #${PR}" \
  "${HEAD_SHA}" "${reviews_approved}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check reviews read fails"

# 17. B1 core: reviews lookup fails on an armed PR (armed by an earlier
# approval, head since moved): disarm first, then fail loud. Exiting
# non-zero alone would leave the armed PR free to merge unreviewed.
STUB_REVIEWS_RC=1 run_gate "check reviews read fails disarms" 1 "Could not read reviews for PR #${PR}" \
  "${HEAD_SHA}" "${reviews_approved}" 0 true check "${REPO}" "${PR}"
assert_disarmed "check reviews read fails disarms"
assert_merge_not_armed "check reviews read fails disarms"

# 18. B1 same shape: unreadable head SHA on an armed PR disarms first.
run_gate "check bad head disarms" 1 "not a commit SHA; auto-merge not armed" \
  "notasha" "${reviews_approved}" 0 true check "${REPO}" "${PR}"
assert_disarmed "check bad head disarms"
assert_merge_not_armed "check bad head disarms"

# 19. Auto-merge state read fails: fail loud, arm nothing new.
STUB_ARMED_RC=1 run_gate "armed read fails" 1 "Could not read auto-merge state for PR #${PR}" \
  "${HEAD_SHA}" "${reviews_approved}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "armed read fails"

# 20. PR read fails on an armed PR: disarm first, then fail loud.
STUB_PR_RC=1 run_gate "check pr read fails disarms" 1 "Could not read PR #${PR}" \
  "${HEAD_SHA}" "${reviews_approved}" 0 true check "${REPO}" "${PR}"
assert_disarmed "check pr read fails disarms"

# 21. F2: code-owner approval followed by changes-requested on the same
# head: the latest review wins, so it waits and arms nothing.
run_gate "check approved then cr" 0 "waiting for @qubit-quilt-agent or @michaelruelas approval" \
  "${HEAD_SHA}" "${reviews_approved_then_cr}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check approved then cr"

# 22. F2 armed variant: approval-then-changes-requested with auto-merge
# already armed disarms instead of leaving it armed.
run_gate "check approved then cr disarms" 0 "Auto-merge disarmed for PR #${PR}" \
  "${HEAD_SHA}" "${reviews_approved_then_cr}" 0 true check "${REPO}" "${PR}"
assert_disarmed "check approved then cr disarms"

# 23. F2 reverse pairing: changes-requested followed by approval arms.
run_gate "check cr then approved" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_cr_then_approved}" 0 false check "${REPO}" "${PR}"
assert_merge_armed "check cr then approved"

# 24. F1: arm with a head-matching approval from a non-qualifying
# reviewer arms nothing; the script itself enforces the approver
# identity (qualifying approvers: @qubit-quilt-agent, @michaelruelas).
run_gate "arm wrong reviewer" 0 "is not from a qualifying approver (@qubit-quilt-agent or @michaelruelas); auto-merge not armed" \
  "${HEAD_SHA}" "${reviews_none}" 0 false arm "${REPO}" "${PR}" "${HEAD_SHA}" "someone-else"
assert_merge_not_armed "arm wrong reviewer"

# 25. F1 armed variant: wrong-reviewer arm approval disarms an
# auto-merge an earlier approval armed.
run_gate "arm wrong reviewer disarms" 0 "Auto-merge disarmed for PR #${PR}" \
  "${HEAD_SHA}" "${reviews_none}" 0 true arm "${REPO}" "${PR}" "${HEAD_SHA}" "someone-else"
assert_disarmed "arm wrong reviewer disarms"

# 26. Owner approval arms in check mode: repository owner
# @michaelruelas is a qualifying approver alongside the CODEOWNERS
# bot (the bot never reviews, proven live on pin PR #1629).
run_gate "check owner approved arms" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_owner_approved}" 0 false check "${REPO}" "${PR}"
assert_merge_armed "check owner approved arms"

# 27. Owner approval arms in arm mode with a head-matching SHA.
run_gate "arm owner matching arms" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_none}" 0 false arm "${REPO}" "${PR}" "${HEAD_SHA}" "${REPO_OWNER}"
assert_merge_armed "arm owner matching arms"

# 28. Owner approval on a stale commit does not arm in check mode:
# the approved-commit == current-head re-verification still applies
# to the owner.
run_gate "check owner stale commit" 0 "waiting for @qubit-quilt-agent or @michaelruelas approval" \
  "${HEAD_SHA}" "${reviews_owner_stale_commit}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check owner stale commit"

# 29. Owner approval on a stale commit does not arm in arm mode.
run_gate "arm owner stale" 0 "stale approval, auto-merge not armed" \
  "${HEAD_SHA}" "${reviews_none}" 0 false arm "${REPO}" "${PR}" "${STALE_SHA}" "${REPO_OWNER}"
assert_merge_not_armed "arm owner stale"

# 30. Owner approval followed by owner's own changes-requested on
# the same head: latest per user wins, so check mode waits.
run_gate "check owner approved then cr" 0 "waiting for @qubit-quilt-agent or @michaelruelas approval" \
  "${HEAD_SHA}" "${reviews_owner_approved_then_cr}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check owner approved then cr"

# 31. Owner arm approval that fails to arm fails loud, same as the
# CODEOWNERS bot path.
run_gate "arm owner fails" 1 "Auto-merge not enabled for PR #${PR}" \
  "${HEAD_SHA}" "${reviews_none}" 22 false arm "${REPO}" "${PR}" "${HEAD_SHA}" "${REPO_OWNER}"

# 32. O1: GitHub logins are case-insensitive, so a casing variant of a
# qualifying approver still arms in check mode (owner, mixed case).
run_gate "check owner mixed-case approved arms" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_owner_approved_mixed_case}" 0 false check "${REPO}" "${PR}"
assert_merge_armed "check owner mixed-case approved arms"

# 33. O1: arm mode compares lowercased logins, so a mixed-case owner
# approval arms instead of warning and exiting 0 unarmed.
run_gate "arm owner mixed-case arms" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_none}" 0 false arm "${REPO}" "${PR}" "${HEAD_SHA}" "MichaelRuelas"
assert_merge_armed "arm owner mixed-case arms"

# 34. O1: upper-case CODEOWNERS bot login arms in check mode.
run_gate "check codeowner upper approved arms" 0 "Auto-merge enabled for PR #${PR}." \
  "${HEAD_SHA}" "${reviews_codeowner_approved_upper}" 0 false check "${REPO}" "${PR}"
assert_merge_armed "check codeowner upper approved arms"

# 35. O1 latest-per-user keys are lowercased too: a mixed-case approval
# followed by the same user's changes-requested still waits.
run_gate "check owner mixed-case then cr" 0 "waiting for @qubit-quilt-agent or @michaelruelas approval" \
  "${HEAD_SHA}" "${reviews_owner_mixed_case_then_cr}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check owner mixed-case then cr"

# 36. A login that extends a qualifying approver (prefix match hazard)
# must not arm in check mode; the check is exact after lowercasing.
run_gate "check lookalike login waits" 0 "waiting for @qubit-quilt-agent or @michaelruelas approval" \
  "${HEAD_SHA}" "${reviews_lookalike}" 0 false check "${REPO}" "${PR}"
assert_merge_not_armed "check lookalike login waits"

# 37. Same lookalike login must not arm in arm mode.
run_gate "arm lookalike login waits" 0 "is not from a qualifying approver (@qubit-quilt-agent or @michaelruelas); auto-merge not armed" \
  "${HEAD_SHA}" "${reviews_none}" 0 false arm "${REPO}" "${PR}" "${HEAD_SHA}" "michaelruelas-bot"
assert_merge_not_armed "arm lookalike login waits"

echo "PASS: all digest-pin-review-gate.sh contract tests passed"

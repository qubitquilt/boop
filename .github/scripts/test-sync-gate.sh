#!/usr/bin/env bash
# Contract test for the release gate in sync-image-digests.yaml.
#
# The gate run-block is inline workflow YAML, so this test extracts
# it between the BEGIN/END sync-gate markers (failing loud if the
# markers vanish or duplicate), dedents by the BEGIN line's own
# indent, and runs the extracted block against the event shapes
# the gate decides on. The contract since unified releases: only
# an explicit workflow_dispatch carrying the single bare release
# version moves pins; an empty version fails closed (there is no
# :stable fallback and no per-surface subset), and every
# workflow_run completion is a no-op.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
YAML="${SCRIPT_DIR}/../workflows/sync-image-digests.yaml"
ARM_YAML="${SCRIPT_DIR}/../workflows/sync-pin-review-arm.yaml"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

fail() {
  echo "FAIL: $1"
  exit 1
}

[ -f "${YAML}" ] || fail "sync-image-digests.yaml not found at ${YAML}"

begin_count="$(grep -c 'BEGIN sync-gate contract' "${YAML}" || true)"
end_count="$(grep -c 'END sync-gate contract' "${YAML}" || true)"
[ "${begin_count}" = "1" ] || fail "expected exactly 1 BEGIN sync-gate marker in ${YAML}, got ${begin_count} (markers vanished or duplicated; update this test with the gate block)"
[ "${end_count}" = "1" ] || fail "expected exactly 1 END sync-gate marker in ${YAML}, got ${end_count} (markers vanished or duplicated; update this test with the gate block)"

gate_sh="${work}/gate.sh"
awk '
/BEGIN sync-gate contract/ {
  match($0, /^ */)
  prefix = substr($0, 1, RLENGTH)
  inside = 1
  next
}
/END sync-gate contract/ { inside = 0 }
inside { print substr($0, length(prefix) + 1) }
' "${YAML}" > "${gate_sh}"

[ -s "${gate_sh}" ] || fail "extracted gate block is empty (marker order wrong?)"
grep -qx 'emit_outputs() {' "${gate_sh}" || fail "extracted gate block lacks emit_outputs() { (gate block moved or dedent broke)"
grep -qx 'noop() {' "${gate_sh}" || fail "extracted gate block lacks noop() { (gate block moved or dedent broke)"
bash -n "${gate_sh}" || fail "extracted gate block does not parse: $(bash -n "${gate_sh}" 2>&1)"
# Retired per-surface interface regression guard over the WHOLE
# workflow (not just the extracted gate block): the old input
# names, gate outputs, and downstream REQ_* envs must not
# reappear anywhere, and the dispatch inputs must be exactly
# `version`.
retired='IN_RECEIVER|IN_RUNNER|IN_WEB_ADMIN|IN_WEB_TENANT|IN_WEB_SITE|REQ_RECEIVER|REQ_RUNNER|REQ_WEB_ADMIN|REQ_WEB_TENANT|REQ_WEB_SITE|requested_for|inputs\.receiver|inputs\.runner|inputs\.web_admin|inputs\.web_tenant|inputs\.web_site|outputs\.receiver|outputs\.runner|outputs\.web_admin|outputs\.web_tenant|outputs\.web_site'
if grep -qE "${retired}" "${YAML}"; then
  fail "sync-image-digests.yaml still references retired per-surface sync inputs: $(grep -oE "${retired}" "${YAML}" | sort -u | tr '\n' ' ')"
fi
input_keys="$(
  awk '/^  workflow_dispatch:/ { in_inputs = 1; next } /^permissions:/ { in_inputs = 0 } in_inputs && /^      [a-z_]+:$/ { gsub(/[: ]/, ""); print }' "${YAML}" | tr '\n' ' '
)"
[ "${input_keys}" = "version " ] \
  || fail "sync-image-digests workflow_dispatch inputs are '${input_keys}', expected exactly 'version ' (single-version contract changed; update this test)"

out_file="${work}/github_output"

# Run the extracted gate with every input defaulted empty plus the
# per-scenario overrides. GITHUB_OUTPUT is the file the gate writes.
run_gate() {
  local label="$1"
  shift
  local -a base=(
    EVENT_NAME= IN_VERSION=
  )
  : > "${out_file}"
  if ! env "${base[@]}" "$@" GITHUB_OUTPUT="${out_file}" \
      bash "${gate_sh}" > "${work}/gate.log" 2>&1; then
    fail "${label}: gate exited non-zero: $(cat "${work}/gate.log")"
  fi
}

# expect_gate_fail <label> <want-text> [env assignments...]
expect_gate_fail() {
  local label="$1" want_text="$2"
  shift 2
  local -a base=(
    EVENT_NAME= IN_VERSION=
  )
  : > "${out_file}"
  local rc=0
  env "${base[@]}" "$@" GITHUB_OUTPUT="${out_file}" \
      bash "${gate_sh}" > "${work}/gate.log" 2>&1 || rc=$?
  [ "${rc}" -ne 0 ] || fail "${label}: gate exited 0, expected fail-closed non-zero"
  grep -qF "${want_text}" "${work}/gate.log" \
    || fail "${label}: gate log lacks '${want_text}': $(cat "${work}/gate.log")"
  if grep -qx 'proceed=true' "${out_file}"; then
    fail "${label}: gate emitted proceed=true before failing closed"
  fi
}

assert_outputs() {
  local label="$1" want_proceed="$2" want_version="$3"
  grep -qx "proceed=${want_proceed}" "${out_file}" \
    || fail "${label}: expected 'proceed=${want_proceed}', got:
$(cat "${out_file}")"
  grep -qx "version=${want_version}" "${out_file}" \
    || fail "${label}: expected 'version=${want_version}', got:
$(cat "${out_file}")"
}

# 1. Manual dispatch with the bare release version: proceed, and
# the one version flows to every deployed surface downstream.
run_gate "dispatch version" \
  EVENT_NAME=workflow_dispatch IN_VERSION=1.2.3
assert_outputs "dispatch version" true 1.2.3

# 2. Manual dispatch with NO version: fail closed. There is no
# :stable rollback mode any more; rollback is dispatching the
# previous unified release version.
expect_gate_fail "dispatch empty version" "requires a bare release version" \
  EVENT_NAME=workflow_dispatch

# 2b. Non-semver versions fail closed too: `stable` must not pass
# (it would reopen the removed stable mode downstream), nor a
# v-prefixed or shortened version.
expect_gate_fail "dispatch stable" "not a bare" \
  EVENT_NAME=workflow_dispatch IN_VERSION=stable
expect_gate_fail "dispatch v-prefix" "not a bare" \
  EVENT_NAME=workflow_dispatch IN_VERSION=v0.2.0
expect_gate_fail "dispatch short version" "not a bare" \
  EVENT_NAME=workflow_dispatch IN_VERSION=0.2
run_gate "dispatch 0.2.0" \
  EVENT_NAME=workflow_dispatch IN_VERSION=0.2.0
assert_outputs "dispatch 0.2.0" true 0.2.0

# 3. workflow_run success on the unified release tag: no-op.
# Pins move only on the explicit dispatch, never per-build.
run_gate "workflow_run release tag" \
  EVENT_NAME=workflow_run
assert_outputs "workflow_run release tag" false ""

# 4. Unexpected event name: no-op.
run_gate "unexpected event" EVENT_NAME=push
assert_outputs "unexpected event" false ""

# 5. Code-owner gate (#1618): the workflow must arm auto-merge only
# through digest-pin-review-gate.sh, never unconditionally. The old
# direct arm merged PR #1617 six seconds after the @qubit-quilt-agent
# review was requested, with no review submitted. Only non-comment
# lines are matched, so documenting the old bypass in a comment does
# not trip the guard.
sync_noncomment="$(grep -vE '^[[:space:]]*#' "${YAML}")"
grep -qF 'digest-pin-review-gate.sh check' <<< "${sync_noncomment}" \
  || fail "sync-image-digests.yaml does not call digest-pin-review-gate.sh check (#1618 gate missing)"
if grep -qE 'gh pr merge [^#]*--auto' <<< "${sync_noncomment}"; then
  fail "sync-image-digests.yaml arms auto-merge directly, bypassing the #1618 code-owner gate"
fi

# 6. Review-arrival gate (#1618): sync-pin-review-arm.yaml must fire
# only on a qualifying-approver approval (@qubit-quilt-agent or
# repository owner @michaelruelas) of a same-repo pin PR, and must
# pass the reviewer login to the gate script (which re-verifies it).
# The gate script is the policy owner; this static pin keeps the
# workflow condition from being loosened silently.
[ -f "${ARM_YAML}" ] || fail "sync-pin-review-arm.yaml not found at ${ARM_YAML}"
arm_noncomment="$(grep -vE '^[[:space:]]*#' "${ARM_YAML}")"
for want in \
  "github.event.review.state == 'approved'" \
  "github.event.review.user.login == 'qubit-quilt-agent'" \
  "github.event.review.user.login == 'michaelruelas'" \
  "startsWith(github.event.pull_request.head.ref, 'chore/sync-image-digests-')" \
  "github.event.pull_request.head.repo.full_name == github.repository" \
  "digest-pin-review-gate.sh arm" \
  "REVIEWER_LOGIN:" \
  "github.event.review.user.login" \
  "\"\${REVIEWER_LOGIN}\""; do
  grep -qF "${want}" <<< "${arm_noncomment}" \
    || fail "sync-pin-review-arm.yaml no longer pins '${want}' (#1618 review-arrival gate loosened)"
done

# 6b. F2: the substring pins above cannot tell a disjunction from a
# conjunction (flipping || to && in the approver group leaves them
# green and strands every pin PR), and a login added to
# APPROVER_LOGINS in the script is invisible to the workflow. So
# also parse the arm condition and assert its exact structure:
#   review.state == 'approved' && (<login> || <login> ...)
# where the login set is exactly the script's APPROVER_LOGINS set.
# Whitespace is stripped before matching, so reformatting the
# condition does not trip this; changing an operator or the set does.
GATE_SCRIPT="${SCRIPT_DIR}/digest-pin-review-gate.sh"
[ -f "${GATE_SCRIPT}" ] || fail "digest-pin-review-gate.sh not found at ${GATE_SCRIPT}"

# Resolve APPROVER_LOGINS from the script: array entries are either
# literals or ${VAR} references to VAR="..." constants above it.
array_block="$(awk '/APPROVER_LOGINS=\(/ { in_arr = 1 } in_arr { print } in_arr && /\)/ { exit }' "${GATE_SCRIPT}")"
[ -n "${array_block}" ] || fail "could not extract APPROVER_LOGINS array from ${GATE_SCRIPT}"
array_tokens="$(printf '%s\n' "${array_block}" | sed 's/APPROVER_LOGINS=(//; s/#.*//' | tr '\n' ' ')"
array_tokens="${array_tokens//)/}"
script_logins=()
for token in ${array_tokens}; do
  token="${token#\"}"
  token="${token#\'}"
  token="${token%\"}"
  token="${token%\'}"
  if [[ "${token}" =~ ^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$ ]]; then
    var="${BASH_REMATCH[1]}"
    val="$(sed -n "s/^${var}=\"\([^\"]*\)\".*/\1/p" "${GATE_SCRIPT}" | head -n 1)"
    [ -n "${val}" ] || val="$(sed -n "s/^${var}='\([^']*\)'.*/\1/p" "${GATE_SCRIPT}" | head -n 1)"
    [ -n "${val}" ] || fail "could not resolve ${var} in APPROVER_LOGINS of ${GATE_SCRIPT}"
    script_logins+=("${val}")
  else
    [ -n "${token}" ] || continue
    script_logins+=("${token}")
  fi
done
[ "${#script_logins[@]}" -gt 0 ] || fail "APPROVER_LOGINS in ${GATE_SCRIPT} resolved to an empty set"
expected_logins_sorted="$(printf '%s\n' "${script_logins[@]}" | tr '[:upper:]' '[:lower:]' | sort -u)"
expected_login_count="${#script_logins[@]}"
[ "$(printf '%s\n' "${expected_logins_sorted}" | grep -c . || true)" = "${expected_login_count}" ] \
  || fail "APPROVER_LOGINS in ${GATE_SCRIPT} has duplicate entries: ${script_logins[*]}"

# Extract the arm job if: condition (block scalar or inline),
# joining continuation lines.
arm_condition="$(
  awk '
    /^[[:space:]]*if:[[:space:]]*/ {
      line = $0
      sub(/^[[:space:]]*if:[[:space:]]*/, "", line)
      if (line != "" && line != ">" && line != ">-" && line != "|" && line != "|-") { print line; exit }
      match($0, /^[[:space:]]*/)
      if_indent = RLENGTH
      in_if = 1
      next
    }
    in_if {
      if ($0 ~ /^[[:space:]]*$/) next
      if ($0 ~ /^[[:space:]]*#/) next
      match($0, /^[[:space:]]*/)
      if (RLENGTH <= if_indent) exit
      line = $0
      sub(/^[[:space:]]*/, "", line)
      print line
    }
  ' <<< "${arm_noncomment}" | tr '\n' ' '
)"
[ -n "${arm_condition}" ] || fail "could not extract arm job if: condition from ${ARM_YAML}"

# validate_arm_condition <condition>: succeeds only for the exact
# approved-state AND approver-disjunction shape over exactly the
# script APPROVER_LOGINS set. Returns non-zero (with a reason) else.
validate_arm_condition() {
  local condition="$1" compact group logins_sorted login_count remainder
  compact="$(printf '%s' "${condition}" | tr -d '[:space:]')"
  group="$(printf '%s' "${compact}" | sed -n "s/.*review\.state=='approved'&&(\([^)]*\))&&.*/\1/p")"
  if [ -z "${group}" ]; then
    echo "arm condition is not review.state=='approved' && (<approvers>) && ...: ${condition}"
    return 1
  fi
  # The parenthesized group may contain only login clauses joined
  # by ||; any && (or other residue) changes the operator structure.
  remainder="$(printf '%s' "${group}" | sed "s/github\.event\.review\.user\.login=='[^']*'//g; s/||//g")"
  if [ -n "${remainder}" ]; then
    echo "approver group is not a pure || disjunction (residue '${remainder}'): ${condition}"
    return 1
  fi
  logins_sorted="$(printf '%s' "${group}" | grep -oE "github\.event\.review\.user\.login=='[^']+'" | sed "s/.*=='//; s/'\$//" | tr '[:upper:]' '[:lower:]' | sort -u || true)"
  login_count="$(printf '%s' "${group}" | grep -oE "github\.event\.review\.user\.login=='[^']+'" | grep -c . || true)"
  if [ "${login_count}" != "${expected_login_count}" ]; then
    echo "approver group has ${login_count} login clause(s), expected ${expected_login_count}: ${condition}"
    return 1
  fi
  if [ "${logins_sorted}" != "${expected_logins_sorted}" ]; then
    echo "approver group logins [$(printf '%s' "${logins_sorted}" | tr '\n' ' ')] do not match script APPROVER_LOGINS [$(printf '%s' "${expected_logins_sorted}" | tr '\n' ' ')]: ${condition}"
    return 1
  fi
  return 0
}

validate_arm_condition "${arm_condition}" \
  || fail "sync-pin-review-arm.yaml arm condition does not match the approved-state AND approver-disjunction over exactly APPROVER_LOGINS (see above)"

# Mutation resistance: fixtures derived from the real condition by
# flipping an operator or swapping a login must be rejected. The
# pre-F2 substring pins accepted the first two; assert each fixture
# actually differs from the real condition so a no-op mutation
# cannot pass vacuously.
compact_real="$(printf '%s' "${arm_condition}" | tr -d '[:space:]')"
expect_arm_condition_rejected() {
  local label="$1" fixture="$2"
  [ "${fixture}" != "${compact_real}" ] \
    || fail "${label}: mutation fixture equals the real arm condition (mutation was a no-op)"
  if validate_arm_condition "${fixture}" > "${work}/fixture.log" 2>&1; then
    fail "${label}: mutated arm condition was accepted, expected rejection: ${fixture}"
  fi
}
# Bash 5.2's patsub_replacement expands an unescaped & in the
# replacement to the matched text, so && must be escaped here.
fixture_and="${compact_real//\|\|/\&\&}"
expect_arm_condition_rejected "F2 mutation ||-to-&& in approver group" "${fixture_and}"
fixture_outer="$(printf '%s' "${compact_real}" | sed "s/state=='approved'&&/state=='approved'||/")"
expect_arm_condition_rejected "F2 mutation outer &&-to-|| after approved state" "${fixture_outer}"
first_login="$(printf '%s' "${compact_real}" | grep -oE "github\.event\.review\.user\.login=='[^']+'" | head -n 1 | sed "s/.*=='//; s/'\$//" || true)"
[ -n "${first_login}" ] || fail "F2 mutation setup: could not extract a login from the real arm condition"
fixture_wrong_login="${compact_real/${first_login}/not-a-qualifying-approver}"
expect_arm_condition_rejected "F2 mutation login outside APPROVER_LOGINS" "${fixture_wrong_login}"

echo "PASS: sync gate contract tests passed"

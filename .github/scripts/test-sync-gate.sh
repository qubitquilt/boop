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

echo "PASS: sync gate contract tests passed"

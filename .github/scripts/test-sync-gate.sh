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
if grep -q 'IN_RECEIVER\|IN_WEB_ADMIN\|REQ_RECEIVER\|requested_for' "${gate_sh}"; then
  fail "extracted gate block still references the retired per-surface inputs (single-version contract changed; update this test)"
fi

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

# 3. workflow_run success on the unified release tag: no-op.
# Pins move only on the explicit dispatch, never per-build.
run_gate "workflow_run release tag" \
  EVENT_NAME=workflow_run
assert_outputs "workflow_run release tag" false ""

# 4. Unexpected event name: no-op.
run_gate "unexpected event" EVENT_NAME=push
assert_outputs "unexpected event" false ""

echo "PASS: sync gate contract tests passed"

#!/usr/bin/env bash
# Contract test for the release gate in sync-image-digests.yaml.
#
# The gate run-block is inline workflow YAML, so this test extracts
# it between the BEGIN/END sync-gate markers (failing loud if the
# markers vanish or duplicate), dedents by the BEGIN line's own
# indent, and runs the extracted block against the eight event
# shapes the gate decides on. It also drives emit_outputs directly
# with an unknown surface key, which must fail closed (rc 1).
#
# A revert to positional emit_outputs arguments, a dropped
# fail-closed branch, or a workflow_run path that moves pins
# fails here instead of silently pinning a half-released fleet.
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

out_file="${work}/github_output"

# Run the extracted gate with every input defaulted empty plus the
# per-scenario overrides. GITHUB_OUTPUT is the file the gate writes.
run_gate() {
local label="$1"
shift
local -a base=(
EVENT_NAME= UPSTREAM_NAME= UPSTREAM_CONCLUSION= UPSTREAM_EVENT=
HEAD_REF= HEAD_BRANCH=
IN_RECEIVER= IN_RUNNER= IN_WEB_ADMIN= IN_WEB_TENANT= IN_WEB_SITE=
)
: > "${out_file}"
if ! env "${base[@]}" "$@" GITHUB_OUTPUT="${out_file}" \
bash "${gate_sh}" > "${work}/gate.log" 2>&1; then
fail "${label}: gate exited non-zero: $(cat "${work}/gate.log")"
fi
}

# assert_outputs <label> <proceed> <mode> <receiver> <runner> <web_admin> <web_tenant> <web_site>
assert_outputs() {
local label="$1" proceed="$2" mode="$3" receiver="$4" runner="$5"
local web_admin="$6" web_tenant="$7" web_site="$8"
local key want
for pair in \
"proceed=${proceed}" "mode=${mode}" \
"receiver=${receiver}" "runner=${runner}" \
"web_admin=${web_admin}" "web_tenant=${web_tenant}" \
"web_site=${web_site}"; do
key="${pair%%=*}"
want="${pair#*=}"
grep -qx "${key}=${want}" "${out_file}" \
|| fail "${label}: expected '${key}=${want}', got:
$(cat "${out_file}")"
done
}

# 1. Manual dispatch with a subset of version inputs: only the named
# surfaces move, the rest emit empty (pins untouched downstream).
run_gate "dispatch subset" \
EVENT_NAME=workflow_dispatch IN_RECEIVER=1.2.3 IN_WEB_SITE=0.3.0
assert_outputs "dispatch subset" true release 1.2.3 "" "" "" 0.3.0

# 2. Manual dispatch with no inputs: rollback path, every surface stable.
run_gate "dispatch no inputs" EVENT_NAME=workflow_dispatch
assert_outputs "dispatch no inputs" true stable "" "" "" "" ""

# 3. Unexpected event name: no-op.
run_gate "unexpected event" EVENT_NAME=push
assert_outputs "unexpected event" false noop "" "" "" "" ""

# 4. workflow_run with a non-success upstream conclusion: no-op.
run_gate "upstream failed" \
EVENT_NAME=workflow_run UPSTREAM_NAME=build-receiver \
UPSTREAM_CONCLUSION=failure UPSTREAM_EVENT=push HEAD_REF=receiver-v1.2.3
assert_outputs "upstream failed" false noop "" "" "" "" ""

# 5. workflow_run from an unknown upstream workflow: no-op.
run_gate "unknown upstream" \
EVENT_NAME=workflow_run UPSTREAM_NAME=build-nope \
UPSTREAM_CONCLUSION=success UPSTREAM_EVENT=push HEAD_REF=receiver-v1.2.3
assert_outputs "unknown upstream" false noop "" "" "" "" ""

# 6. workflow_run success from a branch push (not a release tag): no-op.
run_gate "branch build" \
EVENT_NAME=workflow_run UPSTREAM_NAME=build-receiver \
UPSTREAM_CONCLUSION=success UPSTREAM_EVENT=push HEAD_REF=main HEAD_BRANCH=main
assert_outputs "branch build" false noop "" "" "" "" ""

# 7. workflow_run success on the unified release tag: no-op.
# Pins move only on the explicit dispatch release.yaml sends
# after the build wave, never per-build completion.
run_gate "unified release tag" \
EVENT_NAME=workflow_run UPSTREAM_NAME=build-receiver \
UPSTREAM_CONCLUSION=success UPSTREAM_EVENT=push HEAD_REF=v1.2.3
assert_outputs "unified release tag" false noop "" "" "" "" ""

# 8. Same shape carried by HEAD_BRANCH with HEAD_REF empty, from a
# web build: still no-op (no per-surface release path remains).
run_gate "unified release tag head_branch" \
EVENT_NAME=workflow_run UPSTREAM_NAME=build-web-admin \
UPSTREAM_CONCLUSION=success UPSTREAM_EVENT=push \
HEAD_REF= HEAD_BRANCH=v0.3.0
assert_outputs "unified release tag head_branch" false noop "" "" "" "" ""

# Unknown surface key fails closed: emit_outputs extracted alone must
# return 1 and name the bad key, never land it in a neighbor's slot.
driver="${work}/emit-driver.sh"
awk '/^emit_outputs\(\) \{/,/^\}$/' "${gate_sh}" > "${driver}"
grep -qx '}' "${driver}" || fail "emit_outputs extraction lacks its closing brace (function shape changed; update this test)"
printf '%s\n' 'emit_outputs true release "bogus=1.2.3"' >> "${driver}"
rc=0
env GITHUB_OUTPUT="${out_file}" bash "${driver}" > "${work}/emit.log" 2>&1 || rc=$?
[ "${rc}" -ne 0 ] || fail "emit_outputs with unknown key 'bogus' exited 0"
grep -q "unknown surface key 'bogus'" "${work}/emit.log" \
|| fail "emit_outputs unknown-key did not name the key: $(cat "${work}/emit.log")"

echo "PASS: sync-image-digests gate contract tests passed"

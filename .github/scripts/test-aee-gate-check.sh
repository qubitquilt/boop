#!/usr/bin/env bash
# Contract test for .github/scripts/aee-gate-check.sh.
#
# Uses a tiny fake AEE CLI script (executed by node) so every branch of
# the gate — pass, score drop, new blockers, CLI crash/empty output,
# schema mismatch, base-baseline tamper resistance, and tool-pin bump
# baseline refresh — is exercised without network or external build.
set -euo pipefail

SCRIPT=".github/scripts/aee-gate-check.sh"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

fake_cli="${work}/fake-aee.js"
cat > "${fake_cli}" <<'EOF'
const fs = require("node:fs");
const args = process.argv.slice(2);
const bIdx = args.indexOf("--baseline");
const baselinePath = bIdx >= 0 ? args[bIdx + 1] : "";
if (process.env.RECORD_BASELINE) {
  fs.writeFileSync(process.env.RECORD_BASELINE, baselinePath, "utf8");
}
if (process.env.FAKE_STDERR) {
  process.stderr.write(process.env.FAKE_STDERR + "\n");
}
if (process.env.FAKE_STDOUT !== undefined) {
  process.stdout.write(process.env.FAKE_STDOUT);
}
process.exit(Number(process.env.FAKE_EXIT || "0"));
EOF

mkdir -p "${work}/repo" "${work}/base" "${work}/head"
echo '{"score":87}' > "${work}/head/baseline.json"
echo '{"score":87}' > "${work}/base/baseline.json"

cat > "${work}/base/aee-gate.yaml" <<'EOF'
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          repository: qubitquilt/agent-effectiveness-evaluator
          ref: b8eddb7a6997bef98762ba7da3a01e2994060373c440924fe14b642810c7ace2
          path: aee
EOF
cp "${work}/base/aee-gate.yaml" "${work}/head/aee-gate.yaml"

cat > "${work}/head/aee-gate-bumped.yaml" <<'EOF'
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          repository: qubitquilt/agent-effectiveness-evaluator
          ref: 1111111111111111111111111111111111111111111111111111111111111111
          path: aee
EOF

# --- 1. Clean pass -------------------------------------------------------
rc=0
out="$(
  FAKE_STDOUT='{"repo":"boop","previousScore":87,"score":87,"delta":0,"level":{"previous":3,"current":3},"pillarDeltas":[],"newBlockers":[]}' \
  FAKE_EXIT=0 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --out "${work}/out1.json" 2>&1
)" || rc=$?
[ "${rc}" -eq 0 ] || fail "clean pass should exit 0, got ${rc}: ${out}"
echo "ok: clean pass"

# --- 2. Score drop fails with score-drop message -------------------------
rc=0
out="$(
  FAKE_STDOUT='{"repo":"boop","previousScore":87,"score":84,"delta":-3,"level":{"previous":3,"current":3},"pillarDeltas":[],"newBlockers":[]}' \
  FAKE_EXIT=1 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --out "${work}/out2.json" 2>&1
)" || rc=$?
[ "${rc}" -ne 0 ] || fail "score drop should fail"
case "${out}" in
  *"score dropped (87 -> 84, delta -3)"*) ;;
  *) fail "expected score drop message, got: ${out}" ;;
esac
echo "ok: score drop"

# --- 3. New blockers fails even when delta is 0 --------------------------
rc=0
out="$(
  FAKE_STDOUT='{"repo":"boop","previousScore":87,"score":87,"delta":0,"level":{"previous":3,"current":3},"pillarDeltas":[],"newBlockers":["env-required-documented"]}' \
  FAKE_EXIT=0 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --out "${work}/out3.json" 2>&1
)" || rc=$?
[ "${rc}" -ne 0 ] || fail "new blockers should fail"
case "${out}" in
  *"new blockers: env-required-documented"*) ;;
  *) fail "expected new blockers message, got: ${out}" ;;
esac
echo "ok: new blockers"

# --- 4. CLI crash / empty stdout is NOT reported as a score drop ---------
rc=0
out="$(
  FAKE_STDOUT="" \
  FAKE_STDERR="no baseline at /missing" \
  FAKE_EXIT=1 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --out "${work}/out4.json" 2>&1
)" || rc=$?
[ "${rc}" -ne 0 ] || fail "CLI crash should fail"
case "${out}" in
  *"failed to produce a diff report"*) ;;
  *) fail "expected measurement failure message, got: ${out}" ;;
esac
case "${out}" in
  *"score dropped"*) fail "CLI crash must not claim score dropped: ${out}" ;;
  *) ;;
esac
echo "ok: CLI crash distinct from score drop"

# --- 5. Schema mismatch fails cleanly instead of TypeError ---------------
rc=0
out="$(
  FAKE_STDOUT='{"repo":"boop","delta":0}' \
  FAKE_EXIT=0 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --out "${work}/out5.json" 2>&1
)" || rc=$?
[ "${rc}" -ne 0 ] || fail "schema mismatch should fail"
case "${out}" in
  *"did not match expected schema"*) ;;
  *) fail "expected schema error, got: ${out}" ;;
esac
echo "ok: schema validation"

# --- 6. Base baseline wins when tool pin is unchanged --------------------
rc=0
out="$(
  RECORD_BASELINE="${work}/used6.txt" \
  FAKE_STDOUT='{"repo":"boop","previousScore":87,"score":87,"delta":0,"newBlockers":[]}' \
  FAKE_EXIT=0 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --base-baseline "${work}/base/baseline.json" \
    --head-workflow "${work}/head/aee-gate.yaml" \
    --base-workflow "${work}/base/aee-gate.yaml" \
    --out "${work}/out6.json" 2>&1
)" || rc=$?
[ "${rc}" -eq 0 ] || fail "base-baseline pass should exit 0, got ${rc}: ${out}"
used6="$(cat "${work}/used6.txt")"
[ "${used6}" = "${work}/base/baseline.json" ] || fail "expected base baseline, got: ${used6}"
echo "ok: base baseline wins when tool pin unchanged"

# --- 7. Head baseline wins when tool pin changed -------------------------
rc=0
out="$(
  RECORD_BASELINE="${work}/used7.txt" \
  FAKE_STDOUT='{"repo":"boop","previousScore":87,"score":87,"delta":0,"newBlockers":[]}' \
  FAKE_EXIT=0 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --base-baseline "${work}/base/baseline.json" \
    --head-workflow "${work}/head/aee-gate-bumped.yaml" \
    --base-workflow "${work}/base/aee-gate.yaml" \
    --out "${work}/out7.json" 2>&1
)" || rc=$?
[ "${rc}" -eq 0 ] || fail "tool-pin-bump pass should exit 0, got ${rc}: ${out}"
used7="$(cat "${work}/used7.txt")"
[ "${used7}" = "${work}/head/baseline.json" ] || fail "expected head baseline on tool pin bump, got: ${used7}"
echo "ok: head baseline used when tool pin changed"

echo "PASS: all aee-gate-check contract tests passed"

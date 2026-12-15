#!/usr/bin/env bash
# Contract test for .github/scripts/aee-gate-check.sh.
#
# Uses a tiny fake AEE CLI bash script (with AEE_RUNNER=bash) so every branch
# of the gate — pass (0), score drop (1), new blockers (1), CLI crash/empty
# output (2), schema mismatch (2), missing required args (2), base-baseline
# tamper resistance, missing base baseline warning, unparseable workflow pin
# warning, and tool-pin bump baseline refresh — runs with only bash and jq.
set -euo pipefail

SCRIPT=".github/scripts/aee-gate-check.sh"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

fake_cli="${work}/fake-aee.sh"
cat > "${fake_cli}" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
baseline_path=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--baseline" ]; then
    baseline_path="$2"
    shift 2
  else
    shift
  fi
done
if [ -n "${RECORD_BASELINE:-}" ]; then
  printf '%s' "${baseline_path}" > "${RECORD_BASELINE}"
fi
if [ -n "${FAKE_STDERR:-}" ]; then
  printf '%s\n' "${FAKE_STDERR}" >&2
fi
if [ "${FAKE_STDOUT+x}" = "x" ]; then
  printf '%s' "${FAKE_STDOUT}"
fi
exit "${FAKE_EXIT:-0}"
EOF
chmod +x "${fake_cli}"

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

cat > "${work}/head/aee-gate-noref.yaml" <<'EOF'
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
EOF

# --- 1. Clean pass (exit 0) ----------------------------------------------
rc=0
out="$(
  AEE_RUNNER=bash \
  FAKE_STDOUT='{"repo":"boop","previousScore":87,"score":87,"delta":0,"level":{"previous":3,"current":3},"pillarDeltas":[],"newBlockers":[]}' \
  FAKE_EXIT=0 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --out "${work}/out1.json" 2>&1
)" || rc=$?
[ "${rc}" -eq 0 ] || fail "clean pass should exit 0, got ${rc}: ${out}"
echo "ok: clean pass (0)"

# --- 2. Score drop fails with exit 1 -------------------------------------
rc=0
out="$(
  AEE_RUNNER=bash \
  FAKE_STDOUT='{"repo":"boop","previousScore":87,"score":84,"delta":-3,"level":{"previous":3,"current":3},"pillarDeltas":[],"newBlockers":[]}' \
  FAKE_EXIT=1 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --out "${work}/out2.json" 2>&1
)" || rc=$?
[ "${rc}" -eq 1 ] || fail "score drop should exit 1, got ${rc}: ${out}"
case "${out}" in
  *"score dropped (87 -> 84, delta -3)"*) ;;
  *) fail "expected score drop message, got: ${out}" ;;
esac
echo "ok: score drop (1)"

# --- 3. New blockers fails with exit 1 even when delta is 0 --------------
rc=0
out="$(
  AEE_RUNNER=bash \
  FAKE_STDOUT='{"repo":"boop","previousScore":87,"score":87,"delta":0,"level":{"previous":3,"current":3},"pillarDeltas":[],"newBlockers":["env-required-documented"]}' \
  FAKE_EXIT=0 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --out "${work}/out3.json" 2>&1
)" || rc=$?
[ "${rc}" -eq 1 ] || fail "new blockers should exit 1, got ${rc}: ${out}"
case "${out}" in
  *"new blockers: env-required-documented"*) ;;
  *) fail "expected new blockers message, got: ${out}" ;;
esac
echo "ok: new blockers (1)"

# --- 4. CLI crash / empty stdout exits 2 (not a score drop) --------------
rc=0
out="$(
  AEE_RUNNER=bash \
  FAKE_STDOUT="" \
  FAKE_STDERR="no baseline at /missing" \
  FAKE_EXIT=1 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --out "${work}/out4.json" 2>&1
)" || rc=$?
[ "${rc}" -eq 2 ] || fail "CLI crash should exit 2, got ${rc}: ${out}"
case "${out}" in
  *"failed to produce a diff report"*) ;;
  *) fail "expected measurement failure message, got: ${out}" ;;
esac
case "${out}" in
  *"score dropped"*) fail "CLI crash must not claim score dropped: ${out}" ;;
  *) ;;
esac
echo "ok: CLI crash exits 2, distinct from score drop"

# --- 5. Schema mismatch exits 2 ------------------------------------------
rc=0
out="$(
  AEE_RUNNER=bash \
  FAKE_STDOUT='{"repo":"boop","delta":0}' \
  FAKE_EXIT=0 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --out "${work}/out5.json" 2>&1
)" || rc=$?
[ "${rc}" -eq 2 ] || fail "schema mismatch should exit 2, got ${rc}: ${out}"
case "${out}" in
  *"did not match expected schema"*) ;;
  *) fail "expected schema error, got: ${out}" ;;
esac
echo "ok: schema validation (2)"

# --- 6. Missing required argument exits 2 --------------------------------
rc=0
out="$(bash "${SCRIPT}" 2>&1)" || rc=$?
[ "${rc}" -eq 2 ] || fail "missing args should exit 2, got ${rc}: ${out}"
echo "ok: missing args (2)"

# --- 7. Base baseline wins when tool pin is unchanged --------------------
rc=0
out="$(
  AEE_RUNNER=bash \
  RECORD_BASELINE="${work}/used7.txt" \
  FAKE_STDOUT='{"repo":"boop","previousScore":87,"score":87,"delta":0,"newBlockers":[]}' \
  FAKE_EXIT=0 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --base-baseline "${work}/base/baseline.json" \
    --head-workflow "${work}/head/aee-gate.yaml" \
    --base-workflow "${work}/base/aee-gate.yaml" \
    --out "${work}/out7.json" 2>&1
)" || rc=$?
[ "${rc}" -eq 0 ] || fail "base-baseline pass should exit 0, got ${rc}: ${out}"
used7="$(cat "${work}/used7.txt")"
[ "${used7}" = "${work}/base/baseline.json" ] || fail "expected base baseline, got: ${used7}"
echo "ok: base baseline wins when tool pin unchanged"

# --- 8. Head baseline wins when tool pin changed -------------------------
rc=0
out="$(
  AEE_RUNNER=bash \
  RECORD_BASELINE="${work}/used8.txt" \
  FAKE_STDOUT='{"repo":"boop","previousScore":87,"score":87,"delta":0,"newBlockers":[]}' \
  FAKE_EXIT=0 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --base-baseline "${work}/base/baseline.json" \
    --head-workflow "${work}/head/aee-gate-bumped.yaml" \
    --base-workflow "${work}/base/aee-gate.yaml" \
    --out "${work}/out8.json" 2>&1
)" || rc=$?
[ "${rc}" -eq 0 ] || fail "tool-pin-bump pass should exit 0, got ${rc}: ${out}"
used8="$(cat "${work}/used8.txt")"
[ "${used8}" = "${work}/head/baseline.json" ] || fail "expected head baseline on tool pin bump, got: ${used8}"
echo "ok: head baseline used when tool pin changed"

# --- 9. Missing base baseline warns visibly and uses head baseline -------
rc=0
out="$(
  AEE_RUNNER=bash \
  RECORD_BASELINE="${work}/used9.txt" \
  FAKE_STDOUT='{"repo":"boop","previousScore":87,"score":87,"delta":0,"newBlockers":[]}' \
  FAKE_EXIT=0 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --base-baseline "${work}/base/does-not-exist.json" \
    --out "${work}/out9.json" 2>&1
)" || rc=$?
[ "${rc}" -eq 0 ] || fail "missing base baseline should still run, got ${rc}: ${out}"
case "${out}" in
  *"::warning::base baseline unavailable"*) ;;
  *) fail "expected warning when base baseline is absent, got: ${out}" ;;
esac
used9="$(cat "${work}/used9.txt")"
[ "${used9}" = "${work}/head/baseline.json" ] || fail "expected head baseline fallback, got: ${used9}"
echo "ok: missing base baseline emits warning"

# --- 10. Unextractable tool ref warns and keeps base baseline ------------
rc=0
out="$(
  AEE_RUNNER=bash \
  RECORD_BASELINE="${work}/used10.txt" \
  FAKE_STDOUT='{"repo":"boop","previousScore":87,"score":87,"delta":0,"newBlockers":[]}' \
  FAKE_EXIT=0 \
  bash "${SCRIPT}" \
    --aee-cli "${fake_cli}" \
    --repo "${work}/repo" \
    --head-baseline "${work}/head/baseline.json" \
    --base-baseline "${work}/base/baseline.json" \
    --head-workflow "${work}/head/aee-gate-noref.yaml" \
    --base-workflow "${work}/base/aee-gate.yaml" \
    --out "${work}/out10.json" 2>&1
)" || rc=$?
[ "${rc}" -eq 0 ] || fail "unextractable ref should exit 0, got ${rc}: ${out}"
case "${out}" in
  *"::warning::could not extract pinned AEE tool ref"*) ;;
  *) fail "expected warning for unextractable tool ref, got: ${out}" ;;
esac
used10="$(cat "${work}/used10.txt")"
[ "${used10}" = "${work}/base/baseline.json" ] || fail "expected base baseline fallback, got: ${used10}"
echo "ok: unextractable tool ref warns and keeps base baseline"

echo "PASS: all aee-gate-check contract tests passed"

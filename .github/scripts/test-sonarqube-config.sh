#!/usr/bin/env bash
# Contract test for sonarqube-config.sh.
#
# The guard is the only named pre-scan failure for a missing
# destination, so both outcomes need an assertion: a set URL passes and
# an empty or unset one fails with the actionable message.
set -euo pipefail
SCRIPT=".github/scripts/sonarqube-config.sh"

fail() {
  echo "FAIL: $1"
  exit 1
}

# --- 1. A configured destination passes -------------------------------
out="$(SONAR_HOST_URL=https://sonarcloud.io bash "$SCRIPT" 2>&1)" \
  || fail "a configured URL should pass: ${out}"
[ -z "${out}" ] || fail "the passing path should print nothing: ${out}"
echo "ok: a configured destination passes"

# --- 2. An empty destination fails with the named error ---------------
rc=0
out="$(SONAR_HOST_URL='' bash "$SCRIPT" 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "an empty URL should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "SONAR_HOST_URL is empty" \
  || fail "the empty case was not named: ${out}"
echo "ok: an empty destination fails with the named error"

# --- 3. An unset destination fails the same way -----------------------
rc=0
out="$(env -u SONAR_HOST_URL bash "$SCRIPT" 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "an unset URL should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "SONAR_HOST_URL is empty" \
  || fail "the unset case was not named: ${out}"
echo "ok: an unset destination fails with the named error"

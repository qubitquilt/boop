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

# --- 4. The report-path lists agree with the workflow ------------------
# sonar-project.properties imports a fixed list of coverage reports
# and the sonarqube workflow produces and normalizes them. The two
# lists are hand-maintained on both sides; a report that is produced
# but not imported — or imported but never produced — reads as 0%
# coverage for that surface with no error anywhere. Pin the join in
# both directions.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PROPS="${ROOT}/sonar-project.properties"
WORKFLOW="${ROOT}/.github/workflows/sonarqube.yaml"
[ -f "${PROPS}" ] || fail "sonar-project.properties not found at ${PROPS}"
[ -f "${WORKFLOW}" ] || fail "the sonarqube workflow not found at ${WORKFLOW}"

# properties → workflow: everything Sonar imports must be produced
# and normalized somewhere in the workflow.
for key in sonar.go.coverage.reportPaths sonar.javascript.lcov.reportPaths; do
  val="$(grep -E "^${key}=" "${PROPS}" | head -n1 | cut -d= -f2-)"
  [ -n "${val}" ] || fail "${key} missing from sonar-project.properties"
  oldIFS=${IFS}
  IFS=,
  for path in ${val}; do
    [ -n "${path}" ] || continue
    grep -qF -- "${path}" "${WORKFLOW}" \
      || fail "report path '${path}' (${key}) appears nowhere in the sonarqube workflow — it would import nothing and read 0%"
  done
  IFS=${oldIFS}
done
echo "ok: every imported report path is produced and normalized by the workflow"

# workflow → properties: every normalization call's report must be
# listed for import, or the report is generated and then ignored.
while IFS= read -r path; do
  [ -n "${path}" ] || continue
  grep -qF -- "${path}" "${PROPS}" \
    || fail "the workflow normalizes '${path}' but sonar-project.properties does not import it — the report would be generated and ignored"
done < <(grep -oE 'sonarqube-normalize-coverage\.sh (go-prefix|lcov-prefix) [^ ]+ [^ ]+' "${WORKFLOW}" | awk '{print $NF}')
echo "ok: every normalized report is imported"

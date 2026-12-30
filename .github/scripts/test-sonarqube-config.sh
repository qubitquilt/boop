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

# --- 4. The report-path join: properties ↔ normalize ↔ upload ----------
# sonar-project.properties imports a fixed list of coverage reports;
# the sonarqube workflow normalizes and uploads them. Three
# hand-maintained sets must agree, and matching a properties entry
# against the whole workflow file pins nothing: the lcov paths also
# appear in the upload-artifact block, so a deleted normalize call
# would stay green while Sonar reads 0% for that surface. Compare the
# sets against each other, not against the file:
#
#   properties entries        what Sonar imports
#   normalize file arguments  what the rewriter rewrites (dir + file)
#   upload paths              what reaches the scan job
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PROPS="${ROOT}/sonar-project.properties"
WORKFLOW="${ROOT}/.github/workflows/sonarqube.yaml"
[ -f "${PROPS}" ] || fail "sonar-project.properties not found at ${PROPS}"
[ -f "${WORKFLOW}" ] || fail "the sonarqube workflow not found at ${WORKFLOW}"

props_paths="$(for key in sonar.go.coverage.reportPaths sonar.javascript.lcov.reportPaths; do
  # `|| true` lets the assignment survive a missing key so the named
  # guard below is what reports it — a failing grep inside an
  # assignment kills the script under set -e before the guard runs.
  val="$(grep -E "^${key}=" "${PROPS}" | head -n1 | cut -d= -f2- || true)"
  [ -n "${val}" ] || fail "${key} missing from sonar-project.properties"
  printf '%s\n' "${val}" | tr ',' '\n'
done)"
[ -n "${props_paths}" ] || fail "no report paths listed in sonar-project.properties"

# The normalize calls, keeping each dir-prefix with its file argument.
norm_lines="$(grep -oE 'sonarqube-normalize-coverage\.sh (go-prefix|lcov-prefix) [^ ]+ [^ ]+' "${WORKFLOW}" || true)"
[ -n "${norm_lines}" ] \
  || fail "no sonarqube-normalize-coverage.sh calls found in the workflow — the report-path join has nothing to pin (vacuous)"
mapfile -t norm_dirs < <(printf '%s\n' "${norm_lines}" | awk '{print $3}')
mapfile -t norm_files < <(printf '%s\n' "${norm_lines}" | awk '{print $4}')

# The upload paths: single-line `path:` values and the items of a
# multi-line `path: |` block, only inside upload-artifact steps.
uploads="$(awk '
  /uses: actions\/upload-artifact/ { inup = 1; inlist = 0; next }
  inup && /^      - / { inup = 0 }
  inup && /path: \|/ { inlist = 1; next }
  inup && inlist && /^ {12}[^ ]/ { sub(/^ +/, ""); print; next }
  inup && inlist && /^ {10}[^ ]/ { inlist = 0 }
  inup && !inlist && /(^| )path: / { sub(/^.*path: */, ""); print }
' "${WORKFLOW}")"
[ -n "${uploads}" ] || fail "no upload-artifact paths found in the workflow — reports would be produced and then dropped"

# Scalar views of the sets for membership checks. `${arr}` on an
# array expands to element [0] only — the bug this section's first
# draft shipped — so every array is joined into a newline string
# explicitly and the helpers read lines from that.
norm_list="$(printf '%s\n' "${norm_files[@]}")"

in_set() {
  # in_set <needle> <haystack-lines>: exact match, or a directory
  # upload (trailing slash) covering the files under it. The trailing
  # slash is stripped first — appending /* to a slash-terminated path
  # would build a double-slash pattern that matches nothing.
  local needle="$1" hay="$2" p
  while IFS= read -r p; do
    [ -n "${p}" ] || continue
    p="${p%/}"
    case "${needle}" in
      "${p}") return 0 ;;
      "${p}"/*) return 0 ;;
    esac
  done <<< "${hay}"
  return 1
}

# properties ↔ normalize: exact membership in both directions.
while IFS= read -r path; do
  [ -n "${path}" ] || continue
  in_set "${path}" "${norm_list}" \
    || fail "report path '${path}' is imported by sonar-project.properties but no normalize call in the workflow rewrites it — it would import nothing and read 0%"
done <<< "${props_paths}"
while IFS= read -r path; do
  [ -n "${path}" ] || continue
  in_set "${path}" "${props_paths}" \
    || fail "the workflow normalizes '${path}' but sonar-project.properties does not import it — the report would be generated and ignored"
done <<< "${norm_list}"
echo "ok: the imported report paths and the normalize calls agree"

# normalize → upload: every rewritten report must reach the scan job.
while IFS= read -r path; do
  [ -n "${path}" ] || continue
  in_set "${path}" "${uploads}" \
    || fail "the workflow normalizes '${path}' but no upload-artifact path covers it — the report would never reach the scan"
done <<< "${norm_list}"
echo "ok: every normalized report reaches the scan job"

# The dir-prefix of each normalize call must be the report's own
# package directory — a mistyped prefix still rewrites, but onto a
# path that matches no analyzed file.
for i in "${!norm_files[@]}"; do
  case "${norm_files[$i]}" in
    "${norm_dirs[$i]}"/*) ;;
    *) fail "normalize call for '${norm_files[$i]}' carries dir-prefix '${norm_dirs[$i]}', which is not the report's package directory" ;;
  esac
done
echo "ok: every normalize call's dir-prefix is its report's package directory"

# --- 5. The runner's three copies of its test-file list agree ----------
# The runner's suite file list is hand-maintained in three places: the
# Makefile's test target, package.json's test script, and the
# test:coverage script the sonar coverage-ts job runs. Only a comment
# holds them together — a directory added to one copy alone would
# leave the coverage run silently narrower than the suite, and Sonar
# would read 0% for exactly the files the suite grew by. Compare the
# glob portions (everything after the last common flag).
RUNNER_DIR="${ROOT}/apps/runner"
make_list="$(awk '/^\tnode --test / { sub(/.*--no-warnings[ \t]+/, ""); sub(/[ \t]+$/, ""); print; exit }' "${RUNNER_DIR}/Makefile")"
test_line="$(grep -oE '"test": "[^"]*"' "${RUNNER_DIR}/package.json" | head -n1 | sed 's/^"test": "//; s/"$//')"
cov_line="$(grep -oE '"test:coverage": "[^"]*"' "${RUNNER_DIR}/package.json" | head -n1 | sed 's/^"test:coverage": "//; s/"$//')"
[ -n "${make_list}" ] || fail "could not read the runner Makefile's test target file list"
[ -n "${test_line}" ] || fail "could not read the runner package.json test script"
[ -n "${cov_line}" ] || fail "could not read the runner package.json test:coverage script"
test_list="${test_line#*--no-warnings }"
cov_list="${cov_line#*--test-reporter-destination=coverage/lcov.info }"
norm() { printf '%s' "$1" | tr -s ' \t' ' ' | sed 's/^ //; s/ $//'; }
[ "$(norm "${make_list}")" = "$(norm "${test_list}")" ] \
  || fail "the runner Makefile's test file list ('${make_list}') diverges from package.json's test script ('${test_list}')"
[ "$(norm "${make_list}")" = "$(norm "${cov_list}")" ] \
  || fail "the runner Makefile's test file list ('${make_list}') diverges from package.json's test:coverage script ('${cov_list}')"
echo "ok: the runner's three test-file list copies agree"

# --- 6. The gate report only fires on a fetched failed gate -----------
# The pinned v1.2.1 action sets quality-gate-status=FAILED only after a
# failed gate lookup; poll timeouts and API errors leave it empty. Pin
# the step id and both condition terms so the report cannot drift back
# to firing on an earlier analysis.
grep -qF 'id: quality-gate' "${WORKFLOW}" \
  || fail "the quality-gate step id is missing or not kebab-case"
grep -qF "steps.quality-gate.outcome == 'failure'" "${WORKFLOW}" \
  || fail "the gate report is not gated on the quality-gate step outcome"
grep -qF "steps.quality-gate.outputs.quality-gate-status == 'FAILED'" "${WORKFLOW}" \
  || fail "the gate report is not gated on a fetched FAILED quality-gate status"
grep -qF 'run: bash .github/scripts/sonarqube-gate-report.sh' "${WORKFLOW}" \
  || fail "the gate report step does not call sonarqube-gate-report.sh"
echo "ok: the gate report is wired to a fetched FAILED quality-gate status"

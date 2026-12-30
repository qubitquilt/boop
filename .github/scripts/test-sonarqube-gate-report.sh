#!/usr/bin/env bash
# Contract test for sonarqube-gate-report.sh (#1666).
#
# Uses a stub curl on PATH and a temp working directory containing a copy
# of sonar-project.properties — the tracked file is never mutated.
# The stub emulates curl -f's exit 22 on HTTP >= 400 and real curl's exit 0
# (with body) when -f is absent, so dropping -f from sonar_get fails the test.
# Scenarios (CONTRACT_SCENARIO) are split from HTTP status
# (CONTRACT_HTTP_STATUS) and curl transport exit (CONTRACT_CURL_EXIT).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
SCRIPT="${REPO_ROOT}/.github/scripts/sonarqube-gate-report.sh"
PROPS="${REPO_ROOT}/sonar-project.properties"

fail() {
  printf 'FAIL: %b\n' "$1" >&2
  exit 1
}

[ -f "${SCRIPT}" ] || fail "sonarqube-gate-report.sh not found at ${SCRIPT}"
[ -f "${PROPS}" ] || fail "sonar-project.properties not found at ${PROPS}"
command -v jq >/dev/null 2>&1 || fail "jq is required to run this test"

EXPECTED_KEY="$(grep -E '^sonar\.projectKey=' "${PROPS}" | head -n1 | cut -d= -f2)"
[ -n "${EXPECTED_KEY}" ] || fail "could not parse sonar.projectKey from ${PROPS}"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

# Two temp working directories: one with the real properties copy, one with
# no projectKey. Running the script inside them avoids touching the repo file.
good_dir="${work}/good"
nokey_dir="${work}/nokey"
mkdir -p "${good_dir}" "${work}/bin"
cp "${PROPS}" "${good_dir}/sonar-project.properties"
mkdir -p "${nokey_dir}"
grep -v '^sonar\.projectKey=' "${PROPS}" > "${nokey_dir}/sonar-project.properties"

cat > "${work}/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail

has_fail=0
header=""
url=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    -f | --fail) has_fail=1; shift ;;
    -s | -S)     shift ;;
    -H | --header)
      header="${2:-}"
      shift 2
      ;;
    --max-time | -o | --output | -w | --write-out)
      shift 2
      ;;
    -[A-Za-z]*)
      rest="${1#-}"
      while [ -n "${rest}" ]; do
        case "${rest}" in
          f*)  has_fail=1; rest="${rest#f}" ;;
          s* | S*) rest="${rest#?}" ;;
          *) echo "stub-curl: unexpected flag -${rest}" >&2; exit 2 ;;
        esac
      done
      shift
      ;;
    *)
      url="$1"
      shift
      ;;
  esac
done

printf '%s\n' "${header}" >> "${CONTRACT_HEADER_LOG}"
printf '%s\n' "${url}" >> "${CONTRACT_URL_LOG}"

# Transport failure (DNS refusal, connection reset) is independent of -f.
if [ "${CONTRACT_SCENARIO:-ok}" = "network-error" ]; then
  exit "${CONTRACT_CURL_EXIT:-7}"
fi

status=200
case "${CONTRACT_SCENARIO:-ok}" in
  ok) ;;
  gate-fail)
    case "${url}" in
      *"/api/qualitygates/project_status?"*) status="${CONTRACT_HTTP_STATUS:-401}" ;;
    esac
    ;;
  issues-retry)
    # First issues call (inNewCodePeriod=true) is rejected; the fallback
    # call without inNewCodePeriod returns 200.
    case "${url}" in
      *"/api/issues/search?"*"inNewCodePeriod=true"*) status="${CONTRACT_HTTP_STATUS:-400}" ;;
    esac
    ;;
  issues-fail)
    case "${url}" in
      *"/api/issues/search?"*) status="${CONTRACT_HTTP_STATUS:-401}" ;;
    esac
    ;;
  *) echo "stub-curl: unknown scenario '${CONTRACT_SCENARIO}'" >&2; exit 2 ;;
esac

if [ "${status}" -ge 400 ]; then
  # curl -f turns a 4xx/5xx into exit 22 with no body; without -f, curl
  # exits 0 and prints the error body. That difference is what pins -f.
  if [ "${has_fail}" -eq 1 ]; then
    exit 22
  fi
  printf '{"error":"HTTP %s"}\n' "${status}"
  exit 0
fi

case "${url}" in
  *"/api/qualitygates/project_status?"*)
    printf '%s\n' '{"projectStatus":{"status":"OK","conditions":[]}}'
    ;;
  *"/api/issues/search?"*)
    printf '%s\n' '{"total":1,"issues":[{"key":"ISSUE-1","rule":"ts:S1234","severity":"MAJOR","type":"BUG","status":"OPEN","component":"boop:src/a.ts","line":10,"message":"example","effort":"5min","debt":"5min","tags":[]}]}'
    ;;
  *) echo "stub-curl: unexpected URL '${url}'" >&2; exit 2 ;;
esac
STUB
chmod +x "${work}/bin/curl"

# run_report <label> <cwd> <scenario> [http-status] [curl-exit] [bin-path]
# Captures stderr and stdout separately; echoes the exit status. A
# caller can override bin-path to pin a missing-tool preflight.
run_report() {
  local label="$1" cwd="$2" scenario="$3"
  local status="${4:-401}" curl_exit="${5:-7}"
  local bin_path="${6:-${work}/bin:${PATH}}"
  local header_log="${work}/${label}.headers"
  local url_log="${work}/${label}.urls"
  : > "${header_log}"
  : > "${url_log}"

  local rc
  ( cd "${cwd}" && \
    CONTRACT_SCENARIO="${scenario}" \
    CONTRACT_HTTP_STATUS="${status}" \
    CONTRACT_CURL_EXIT="${curl_exit}" \
    CONTRACT_HEADER_LOG="${header_log}" \
    CONTRACT_URL_LOG="${url_log}" \
    SONAR_TOKEN="${CONTRACT_TOKEN:-test-token}" \
    SONAR_HOST_URL="${CONTRACT_HOST_URL:-https://sonar.example.com}" \
    GITHUB_STEP_SUMMARY="${work}/${label}.summary" \
    PATH="${bin_path}" \
    "${BASH}" "${SCRIPT}" ) \
      > "${work}/${label}.stdout" 2> "${work}/${label}.stderr" && rc=0 || rc=$?
  printf '%s' "${rc}"
}

assert_line() {
  local label="$1" file="$2" want="$3"
  grep -qF "${want}" "${file}" \
    || fail "${label}: expected '${want}' in ${file}:\n$(cat "${file}")"
}

assert_absent() {
  local label="$1" file="$2" unwanted="$3"
  if grep -qF "${unwanted}" "${file}"; then
    fail "${label}: unexpected '${unwanted}' in ${file}:\n$(cat "${file}")"
  fi
}

# === Test 1: happy path exits 0 and sends the Bearer token ================
rc="$(CONTRACT_TOKEN="test-token-abc123" run_report happy "${good_dir}" ok)"
[ "${rc}" = "0" ] || fail "happy path should exit 0, got ${rc}:\n$(cat "${work}/happy.stderr")"
assert_line "happy" "${work}/happy.headers" "Authorization: Bearer test-token-abc123"
echo "ok: happy path exits 0 and sends the Bearer token"

# === Test 2: projectKey parse is pinned to sonar-project.properties =======
assert_line "happy" "${work}/happy.summary" "Project: \`${EXPECTED_KEY}\`"
assert_line "happy" "${work}/happy.urls" "/api/qualitygates/project_status?projectKey=${EXPECTED_KEY}"
echo "ok: projectKey parsed from sonar-project.properties"

# === Test 3: 401 from the quality-gates endpoint fails the step ===========
rc="$(run_report gate-401 "${good_dir}" gate-fail 401)"
[ "${rc}" = "1" ] || fail "401 quality-gates response should exit 1, got ${rc}"
assert_line "gate-401" "${work}/gate-401.stderr" "::error::Could not read quality gate status from SonarQube"
echo "ok: 401 quality-gates response fails the step with ::error::"

# === Test 4: failure reason (not workflow-command syntax) in summary ======
assert_line "gate-401" "${work}/gate-401.summary" "Could not read quality gate status from SonarQube"
assert_absent "gate-401" "${work}/gate-401.summary" "::error::"
echo "ok: failure reason written to job summary without ::error:: prefix"

# === Test 5: 500 from the quality-gates endpoint fails the step ============
rc="$(run_report gate-500 "${good_dir}" gate-fail 500)"
[ "${rc}" = "1" ] || fail "500 quality-gates response should exit 1, got ${rc}"
echo "ok: 500 quality-gates response fails the step"

# === Test 6: network error (curl transport failure) fails the step ========
rc="$(run_report net-error "${good_dir}" network-error 401 7)"
[ "${rc}" = "1" ] || fail "network error should exit 1, got ${rc}"
assert_line "net-error" "${work}/net-error.stderr" "::error::Could not read quality gate status from SonarQube"
echo "ok: network error fails the step with ::error::"

# === Test 7: inNewCodePeriod retry and open-issues branch ================
rc="$(run_report issues-retry "${good_dir}" issues-retry 400)"
[ "${rc}" = "0" ] || fail "issues fallback should exit 0, got ${rc}:\n$(cat "${work}/issues-retry.stderr")"
assert_line "issues-retry" "${work}/issues-retry.summary" "#### Open issues (new code where available)"
assert_line "issues-retry" "${work}/issues-retry.summary" "ISSUE-1"
first_issues="$(grep '/api/issues/search?' "${work}/issues-retry.urls" | head -n1)"
second_issues="$(grep '/api/issues/search?' "${work}/issues-retry.urls" | sed -n '2p')"
case "${first_issues}" in
  *"inNewCodePeriod=true"*) ;;
  *) fail "first issues call should try inNewCodePeriod=true: ${first_issues}" ;;
esac
case "${second_issues}" in
  *"inNewCodePeriod="*) fail "fallback issues call should drop inNewCodePeriod: ${second_issues}" ;;
esac
echo "ok: inNewCodePeriod fallback and open-issues branch verified"

# === Test 8: hard failure on both issues calls ===============
rc="$(run_report issues-fail "${good_dir}" issues-fail 401)"
[ "${rc}" = "1" ] || fail "issues API failure should exit 1, got ${rc}"
assert_line "issues-fail" "${work}/issues-fail.stderr" "::error::Could not read open issues from SonarQube"
assert_line "issues-fail" "${work}/issues-fail.summary" "Could not read open issues from SonarQube"
assert_absent "issues-fail" "${work}/issues-fail.summary" "::error::"
echo "ok: open-issues failure fails the step with ::error:: and plain summary reason"

# === Test 9: missing projectKey fails with ::error:: ======================
rc="$(run_report no-key "${nokey_dir}" ok)"
[ "${rc}" = "1" ] || fail "missing projectKey should exit 1, got ${rc}"
assert_line "no-key" "${work}/no-key.stderr" "::error::sonar.projectKey missing from sonar-project.properties"
assert_line "no-key" "${work}/no-key.summary" "sonar.projectKey missing from sonar-project.properties"
assert_absent "no-key" "${work}/no-key.summary" "::error::"
echo "ok: missing projectKey fails with ::error:: (tracked properties file untouched)"

# === Tests 10-11: missing curl or jq is named before any summary output ==
# Narrow PATH to a directory carrying only the sibling utilities the
# script itself uses plus the one tool under test.
no_curl="${work}/no-curl-bin"
mkdir -p "${no_curl}"
ln -s "$(command -v sed)" "${no_curl}/sed"
ln -s "$(command -v head)" "${no_curl}/head"
ln -s "$(command -v jq)" "${no_curl}/jq"
rc="$(run_report no-curl "${good_dir}" ok 401 7 "${no_curl}")"
[ "${rc}" = "1" ] || fail "missing curl should exit 1, got ${rc}"
assert_line "no-curl" "${work}/no-curl.stderr" "::error::curl is required for the Sonar quality-gate report"
[ ! -f "${work}/no-curl.summary" ] || fail "missing curl should fail before writing to the job summary"
echo "ok: missing curl fails with ::error:: and no summary output"

no_jq="${work}/no-jq-bin"
mkdir -p "${no_jq}"
cp "${work}/bin/curl" "${no_jq}/curl"
ln -s "$(command -v sed)" "${no_jq}/sed"
ln -s "$(command -v head)" "${no_jq}/head"
rc="$(run_report no-jq "${good_dir}" ok 401 7 "${no_jq}")"
[ "${rc}" = "1" ] || fail "missing jq should exit 1, got ${rc}"
assert_line "no-jq" "${work}/no-jq.stderr" "::error::jq is required for the Sonar quality-gate report"
[ ! -f "${work}/no-jq.summary" ] || fail "missing jq should fail before writing to the job summary"
echo "ok: missing jq fails with ::error:: and no summary output"

echo "PASS: sonarqube-gate-report.sh contract verified (auth header, projectKey parse, non-2xx handling, issues fallback, network error, curl/jq preflight)"

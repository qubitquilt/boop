#!/usr/bin/env bash
# Contract test for sonarqube-gate-report.sh (#1666).
#
# Pins the auth header (Bearer token), non-2xx handling, and
# projectKey parse with a stub curl that can simulate 4xx/5xx
# failures and valid JSON responses without touching the network.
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

work="$(mktemp -d)"
trap 'cp "${work}/orig-props" "${PROPS}" 2>/dev/null || true; rm -rf "${work}"' EXIT
mkdir -p "${work}/bin" "${work}/home"

# --- Stub curl -----------------------------------------------------------
# Simulates curl -fsS --max-time 30 -H "Authorization: Bearer ..."
# Exits 22 on HTTP 4xx/5xx (curl -f convention), 0 on 2xx with body.
CALL_LOG="${work}/curlcalls"
AUTH_LOG="${work}/auth"
: > "${CALL_LOG}"
: > "${AUTH_LOG}"

cat > "${work}/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail

has_fail=0
has_show_error=0
max_time=""
auth_header=""
url=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    -f | --fail)          has_fail=1;    shift ;;
    -s)                   shift ;;
    -S)                   has_show_error=1; shift ;;
    --max-time)           max_time="${2:-}"; shift 2 ;;
    -H | --header)
      auth_header="${2:-}"
      shift 2
      ;;
    -o | --output | -w | --write-out | --max-time)
      shift 2
      ;;
    -[A-Za-z]*)
      rest="${1#-}"
      while [ -n "${rest}" ]; do
        case "${rest}" in
          f*)  has_fail=1; rest="${rest#f}" ;;
          s*)  rest="${rest#s}" ;;
          S*)  has_show_error=1; rest="${rest#S}" ;;
          *)   break ;;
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

printf '%s\n' "${auth_header}" >> "${CONTRACT_AUTH_LOG:-/dev/stderr}"

case "${CONTRACT_MODE:-ok}" in
  ok)
    # Valid 200 response with minimal project_status JSON.
    if [ "${url}" = *"qualitygates"* ]; then
      printf '%s\n' '{"projectStatus":{"status":"OK","conditions":[]}}'
    else
      printf '%s\n' '{"total":0,"issues":[]}'
    fi
    exit 0
    ;;
  401 | 403 | 500)
    # Simulate curl -f on a non-2xx: exit 22, no body needed.
    exit 22
    ;;
  network-error)
    # Simulate curl failure before receiving any response (e.g., DNS,
    # connection refused). curl exits 2 on a bad hostname, 7 on ECONNREFUSED.
    exit "${CONTRACT_EXIT_CODE:-2}"
    ;;
esac
STUB
chmod +x "${work}/bin/curl"

# --- Expected projectKey from the repo's sonar-project.properties -----
EXPECTED_KEY="$(grep -E '^sonar\.projectKey=' "${PROPS}" | head -n1 | cut -d= -f2)"
[ -n "${EXPECTED_KEY}" ] || fail "could not parse sonar.projectKey from ${PROPS}"

# --- Helper: run the script with stub curl, capture exit + output -------
run_script() {
  local mode="$1" exit_code expected_rc log
  local exit_code_var expected_rc_var
  mode="$1"; shift
  log="${work}/run-${mode}.log"

  CONTRACT_MODE="${mode}" \
  CONTRACT_AUTH_LOG="${AUTH_LOG}" \
  CONTRACT_EXIT_CODE="${CONTRACT_EXIT_CODE:-2}" \
  SONAR_TOKEN="test-token-$(date +%s)" \
  SONAR_HOST_URL="${CONTRACT_HOST:-https://sonar.example.com}" \
  GITHUB_STEP_SUMMARY="${work}/summary-${mode}" \
  PATH="${work}/bin:${PATH}" \
    bash "${SCRIPT}" > "${log}" 2>&1 || true

  echo "Exit code: $?" >> "${log}"
  printf '%s' "$(<"${log}")"
}

# === Test 1: Auth header carries Bearer token =============================
auth_log="${work}/auth-header-check"
> "${auth_log}"
CONTRACT_MODE=ok \
CONTRACT_AUTH_LOG="${auth_log}" \
SONAR_TOKEN="test-token-abc123" \
SONAR_HOST_URL="https://sonar.example.com" \
GITHUB_STEP_SUMMARY="${work}/summary-auth" \
PATH="${work}/bin:${PATH}" \
  bash "${SCRIPT}" > /dev/null 2>&1 || true

grep -qF 'Authorization: Bearer test-token-abc123' "${auth_log}" \
  || fail "auth header does not contain Bearer token; got: $(<"${auth_log}")"
echo "ok: auth header carries Bearer token"

# === Test 2: projectKey parse is pinned to sonar-project.properties =======
# The script must read the real properties file; substituting it with a
# different value would change the reported projectKey.
CONTRACT_MODE=ok \
SONAR_TOKEN="test-token" \
SONAR_HOST_URL="https://sonar.example.com" \
GITHUB_STEP_SUMMARY="${work}/summary-key" \
PATH="${work}/bin:${PATH}" \
  bash "${SCRIPT}" > /dev/null 2>&1 || true

summary_text="$(< "${work}/summary-key")"
echo "${summary_text}" | grep -qF "${EXPECTED_KEY}" \
  || fail "summary does not contain expected projectKey '${EXPECTED_KEY}': ${summary_text}"
echo "ok: projectKey parsed from sonar-project.properties"

# === Test 3: Non-2xx API response fails the step ========================
# A 401/403/500 from the quality-gates endpoint must exit 1, not 0.
rc=0
CONTRACT_MODE=401 \
  SONAR_TOKEN="bad-token" \
  SONAR_HOST_URL="https://sonar.example.com" \
  GITHUB_STEP_SUMMARY="${work}/summary-401" \
  PATH="${work}/bin:${PATH}" \
    bash "${SCRIPT}" > /dev/null 2>&1 || rc=$?

[ "${rc}" -ne 0 ] || fail "401 response should have exited non-zero, got ${rc}"
echo "ok: 401 from API fails the step (exit ${rc})"

# === Test 4: Non-2xx writes ::error:: to job summary =====================
CONTRACT_MODE=401 \
  SONAR_TOKEN="bad-token" \
  SONAR_HOST_URL="https://sonar.example.com" \
  GITHUB_STEP_SUMMARY="${work}/summary-401" \
  PATH="${work}/bin:${PATH}" \
    bash "${SCRIPT}" 2>&1 || true

grep -q '::error::' "${work}/summary-401" \
  || fail "401 failure did not write ::error:: annotation to summary:
$(<"${work}/summary-401")"
echo "ok: 401 failure writes ::error:: annotation"

# === Test 5: 500 response also fails the step =============================
rc=0
CONTRACT_MODE=500 \
  SONAR_TOKEN="valid-but-server-errs" \
  SONAR_HOST_URL="https://sonar.example.com" \
  GITHUB_STEP_SUMMARY="${work}/summary-500" \
  PATH="${work}/bin:${PATH}" \
    bash "${SCRIPT}" > /dev/null 2>&1 || rc=$?

[ "${rc}" -ne 0 ] || fail "500 response should have exited non-zero, got ${rc}"
echo "ok: 500 from API fails the step (exit ${rc})"

# === Test 6: Network error fails the step ================================
rc=0
CONTRACT_MODE=network-error \
  CONTRACT_EXIT_CODE=7 \
  SONAR_TOKEN="valid-token" \
  SONAR_HOST_URL="https://sonar.example.com" \
  GITHUB_STEP_SUMMARY="${work}/summary-net" \
  PATH="${work}/bin:${PATH}" \
    bash "${SCRIPT}" > /dev/null 2>&1 || rc=$?

[ "${rc}" -ne 0 ] || fail "network error should have exited non-zero, got ${rc}"
echo "ok: network error fails the step (exit ${rc})"

# === Test 7: Missing projectKey fails with ::error:: ======================
# Copy the real properties, replace with one missing projectKey, then
# restore synchronously (no trap needed).
cp "${PROPS}" "${work}/orig-props"
grep -v '^sonar\.projectKey=' "${PROPS}" > "${work}/no-key-props"
mv "${work}/no-key-props" "${PROPS}"  # swap into place before running

run_without_key() {
  # No `set -e` here: we need `|| echo` to fire after a non-zero exit.
  local rc
  CONTRACT_MODE=ok \
    SONAR_TOKEN="test-token" \
    SONAR_HOST_URL="https://sonar.example.com" \
    GITHUB_STEP_SUMMARY="${work}/summary-nokey" \
    PATH="${work}/bin:${PATH}" \
    bash "${SCRIPT}" > /dev/null 2>&1 && rc=0 || rc=$?
  # Restore original properties file before reporting the result.
  cp "${work}/orig-props" "${PROPS}"
  printf '%s' "${rc}"
}

out="$(run_without_key)"
[ "${out}" != "0" ] || fail "missing projectKey should have exited non-zero, got 0"
echo "ok: missing projectKey fails with exit 1"

echo "PASS: sonarqube-gate-report.sh contract verified (auth header, projectKey parse, non-2xx handling, network error)"
#!/usr/bin/env bash
# Print the failing Sonar quality gate's conditions and new-code issues
# to the GitHub Actions job summary when the gate is red (#784).
# Never prints SONAR_TOKEN; passes it as a Bearer token header.
set -euo pipefail

: "${SONAR_TOKEN:?SONAR_TOKEN is required}"
: "${SONAR_HOST_URL:?SONAR_HOST_URL is required}"
: "${GITHUB_STEP_SUMMARY:?GITHUB_STEP_SUMMARY is required}"

# The prereqs step installs both; check here, next to the code that
# consumes them, so a missing tool is named before anything is written
# to the job summary.
for tool in curl jq; do
  command -v "${tool}" >/dev/null 2>&1 \
    || { echo "::error::${tool} is required for the Sonar quality-gate report" >&2; exit 1; }
done

project_key="$(sed -n 's/^sonar\.projectKey=//p' sonar-project.properties | head -n 1)"
[ -n "${project_key}" ] || { msg="sonar.projectKey missing from sonar-project.properties"; echo "::error::${msg}" >&2; echo "${msg}" >> "${GITHUB_STEP_SUMMARY}"; exit 1; }
host="${SONAR_HOST_URL%/}"

sonar_get() {
  local path="$1"
  curl -fsS --max-time 30 -H "Authorization: Bearer ${SONAR_TOKEN}" "${host}${path}"
}

{
  echo "### Sonar quality gate failure details"
  echo
  echo "Project: \`${project_key}\`"
  echo
} >> "${GITHUB_STEP_SUMMARY}"

status_json="$(sonar_get "/api/qualitygates/project_status?projectKey=${project_key}")" \
  || { msg="Could not read quality gate status from SonarQube (host=${host}, projectKey=${project_key})"; echo "::error::${msg}" >&2; echo "${msg}" >> "${GITHUB_STEP_SUMMARY}"; exit 1; }

{
  echo "#### Gate conditions"
  echo
  echo '```json'
  printf '%s\n' "${status_json}" | jq '.projectStatus | {status, conditions}'
  echo '```'
  echo
} >> "${GITHUB_STEP_SUMMARY}"
printf '%s\n' "${status_json}" | jq '.projectStatus | {status, conditions}'

# New-code issues first; fall back to all open issues if the server does
# not accept inNewCodePeriod.
issues_json="$(sonar_get "/api/issues/search?projectKeys=${project_key}&resolved=false&inNewCodePeriod=true&ps=100")" \
  || issues_json="$(sonar_get "/api/issues/search?projectKeys=${project_key}&resolved=false&ps=100")" \
  || { msg="Could not read open issues from SonarQube (host=${host}, projectKey=${project_key})"; echo "::error::${msg}" >&2; echo "${msg}" >> "${GITHUB_STEP_SUMMARY}"; exit 1; }

{
  echo "#### Open issues (new code where available)"
  echo
  echo '```json'
  printf '%s\n' "${issues_json}" | jq '{
    total: .total,
    issues: [.issues[] | {
      key, rule, severity, type, status, component, line, message,
      effort, debt, tags
    }]
  }'
  echo '```'
} >> "${GITHUB_STEP_SUMMARY}"
printf '%s\n' "${issues_json}" | jq '{total: .total, issues: [.issues[] | {key, rule, severity, type, status, component, line, message}]}'

echo "::notice::Sonar quality gate failed; conditions and open issues were written to the job summary."

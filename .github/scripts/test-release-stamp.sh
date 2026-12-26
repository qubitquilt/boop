#!/usr/bin/env bash
# Contract test for the version-stamp step in the six build workflows.
#
# Each build-<surface>.yaml carries one "Compute version stamp and
# image tags" step, hand-copied identically: the copies decide
# VERSION, COMMIT, and the image tags (including :stable) for every
# release, and nothing else stops one copy drifting — a dropped
# :stable line, a renamed output — while the other five stay
# correct. So this test extracts the step from each workflow by
# step name and requires all six blocks to be identical, then runs
# the reference block against the ref shapes it decides on: the
# unified vX.Y.Z release tag stamps the bare version plus
# :vX.Y.Z/:stable, everything else stamps dev tags.
#
# The roster below is explicit on purpose: adding a seventh
# surface means adding its build workflow AND a line here, and the
# glob cross-check fails loud until both happen.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKFLOWS_DIR="${SCRIPT_DIR}/../workflows"
STEP_NAME="Compute version stamp and image tags"
SURFACES="receiver runner cli web-admin web-tenant web-site"

fail() {
  echo "FAIL: $1"
  exit 1
}

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

# The build-*.yaml glob (minus the bench workflow, which builds no
# release image) must name exactly the roster surfaces.
glob_surfaces="$(
  for f in "${WORKFLOWS_DIR}"/build-*.yaml; do
    base="$(basename "${f}" .yaml)"
    s="${base#build-}"
    [ "${s}" = "runner-bench" ] && continue
    printf '%s\n' "${s}"
  done | sort | tr '\n' ' '
)"
# shellcheck disable=SC2086 # SURFACES is a space-separated list by contract.
roster_sorted="$(printf '%s\n' ${SURFACES} | sort | tr '\n' ' ')"
[ "${glob_surfaces}" = "${roster_sorted}" ] \
  || fail "build workflow glob surfaces '${glob_surfaces}' do not match roster '${roster_sorted}' (roster and workflows drifted; update both together)"

# release.yaml dispatch-roster cross-check. The release workflow
# carries its own copy of the surface list (the dispatch loop) plus
# a human-readable copy in its plan summary. A surface added here
# (SURFACES + build workflow) but missing from either release.yaml
# copy would pass every other test while never being dispatched
# at the release tag — so both copies must name exactly SURFACES.
release_yaml="${WORKFLOWS_DIR}/release.yaml"
dispatch_roster="$(
  grep -o 'for surface in [^;]*; do' "${release_yaml}" | head -1 \
    | sed 's/^for surface in //; s/; do$//'
)"
[ -n "${dispatch_roster}" ] \
  || fail "release.yaml dispatch loop 'for surface in ...; do' not found (release dispatch shape changed; update this test)"
# shellcheck disable=SC2086 # space-separated list by contract
dispatch_sorted="$(printf '%s\n' ${dispatch_roster} | sort | tr '\n' ' ')"
[ "${dispatch_sorted}" = "${roster_sorted}" ] \
  || fail "release.yaml dispatch roster '${dispatch_sorted}' does not match roster '${roster_sorted}' (a surface would never be dispatched at the release tag)"
summary_roster="$(
  grep -o 'Surfaces: [^(]*' "${release_yaml}" | head -1 | sed 's/^Surfaces: //'
)"
[ -n "${summary_roster}" ] \
  || fail "release.yaml plan summary 'Surfaces: ...' line not found (summary shape changed; update this test)"
# shellcheck disable=SC2086 # space-separated list by contract
summary_sorted="$(printf '%s\n' ${summary_roster} | sort | tr '\n' ' ')"
[ "${summary_sorted}" = "${roster_sorted}" ] \
  || fail "release.yaml summary roster '${summary_sorted}' does not match roster '${roster_sorted}' (summary copy drifted from the dispatch roster)"

# extract_stamp <workflow-file> <out-file>
# Prints the stamp step block (from its "- name:" line up to, but not
# including, the next step) into <out-file>. Fails loud unless the
# step appears exactly once.
extract_stamp() {
  local file="$1" out="$2"
  local count
  count="$(grep -c -- "- name: ${STEP_NAME}\$" "${file}" || true)"
  [ "${count}" = "1" ] \
    || fail "${file}: expected exactly 1 '${STEP_NAME}' step, got ${count} (step renamed, duplicated, or removed; update this test with the block)"
  awk -v name="${STEP_NAME}" '
    $0 ~ "- name: " name "$" { inside = 1 }
    inside && $0 ~ /^[[:space:]]*- (name|uses):/ && $0 !~ "- name: " name "$" { inside = 0 }
    inside { print }
  ' "${file}" > "${out}"
  [ -s "${out}" ] || fail "${file}: extracted stamp step is empty (step shape changed; update this test)"
}

# normalize_stamp <in-file> <out-file>
# Strips trailing whitespace and trailing blank lines so blocks
# compare equal across surfaces. Fails loud on any PREFIX= line:
# the unified stamp has no surface-specific line, and a reappearing
# prefix means a copy is drifting back to per-surface stamps.
normalize_stamp() {
  local in="$1" out="$2"
  if grep -q '^[[:space:]]*PREFIX="' "${in}"; then
    fail "${in}: stamp step carries a PREFIX= line (unified releases stamp from the bare vX.Y.Z tag only; update every build workflow and this test together)"
  fi
  sed 's/[[:space:]]*$//' "${in}" \
    | awk 'NF { lines[NR] = $0; last = NR } END { for (i = 1; i <= last; i++) print lines[i] }' > "${out}"
}

reference=""
# shellcheck disable=SC2086 # SURFACES is a space-separated list by contract.
for surface in ${SURFACES}; do
  workflow="${WORKFLOWS_DIR}/build-${surface}.yaml"
  [ -f "${workflow}" ] \
    || fail "build workflow for surface '${surface}' not found at ${workflow} (roster outlived its workflow?)"
  raw="${work}/${surface}.raw"
  extract_stamp "${workflow}" "${raw}"
  normalized="${work}/${surface}.normalized"
  normalize_stamp "${raw}" "${normalized}"
  if [ -z "${reference}" ]; then
    reference="${normalized}"
    # The reference block must carry the outputs consumers read, and
    # its run content (indentation is harmless to bash) must parse.
    # Identity against this block is what pins the other five.
    grep -q '^        id: stamp$' "${reference}" \
      || fail "reference stamp step lacks 'id: stamp' (step shape changed; update this test)"
    grep -q 'echo "VERSION=' "${reference}" \
      || fail "reference stamp step never emits VERSION (contract changed; update this test)"
    grep -q 'echo "COMMIT=' "${reference}" \
      || fail "reference stamp step never emits COMMIT (contract changed; update this test)"
    # shellcheck disable=SC2016 # literal ${IMAGE} as written in the workflow
    grep -qF 'echo "${IMAGE}:stable"' "${reference}" \
      || fail "reference stamp step never emits the :stable tag (contract changed; update this test)"
    grep -qF '^v[0-9]+\.[0-9]+\.[0-9]+$' "${reference}" \
      || fail "reference stamp step does not match the bare vX.Y.Z release tag (unified scheme changed; update this test)"
    awk '/set -euo pipefail/ { inside = 1 } inside { print }' "${reference}" > "${work}/reference-run.sh"
    bash -n "${work}/reference-run.sh" \
      || fail "reference stamp run block does not parse: $(bash -n "${work}/reference-run.sh" 2>&1)"
  else
    if ! diff -u "${reference}" "${normalized}" > "${work}/${surface}.diff"; then
      fail "stamp step in ${workflow} differs from the reference copy. Update every build workflow together:
$(cat "${work}/${surface}.diff")"
    fi
  fi
done

# Behavioral cases against the reference run block. IMAGE and the
# GITHUB_* ref facts are the step's only inputs.
run_case() {
  local label="$1" ref_type="$2" ref_name="$3" out="$4"
  : > "${out}"
  IMAGE="ghcr.io/qubitquilt/boop-receiver" \
  GITHUB_REF_TYPE="${ref_type}" \
  GITHUB_REF_NAME="${ref_name}" \
  GITHUB_SHA="abcdef1234567890" \
  GITHUB_OUTPUT="${out}" \
    bash "${work}/reference-run.sh" > "${work}/${label}.log" 2>&1 \
    || fail "${label}: stamp run exited non-zero: $(cat "${work}/${label}.log")"
}

assert_line() {
  local label="$1" file="$2" want="$3"
  grep -qxF "${want}" "${file}" \
    || fail "${label}: expected line '${want}' in stamp output, got:
$(cat "${file}")"
}

assert_absent() {
  local label="$1" file="$2" unwanted="$3"
  if grep -qF "${unwanted}" "${file}"; then
    fail "${label}: stamp output must not contain '${unwanted}', got:
$(cat "${file}")"
  fi
}

img="ghcr.io/qubitquilt/boop-receiver"

# Unified release tag: bare version, v-prefixed tag, stable.
run_case "release-tag" tag v1.2.3 "${work}/release-tag.out"
assert_line "release-tag" "${work}/release-tag.out" "VERSION=1.2.3"
assert_line "release-tag" "${work}/release-tag.out" "${img}:1.2.3"
assert_line "release-tag" "${work}/release-tag.out" "${img}:v1.2.3"
assert_line "release-tag" "${work}/release-tag.out" "${img}:stable"

# Retired per-surface tag shape: dev stamp only, never stable.
run_case "surface-tag" tag receiver-v1.2.3 "${work}/surface-tag.out"
assert_line "surface-tag" "${work}/surface-tag.out" "VERSION=dev-abcdef1"
assert_absent "surface-tag" "${work}/surface-tag.out" ":stable"

# Non-semver v tag: dev stamp only.
run_case "short-tag" tag v1.2 "${work}/short-tag.out"
assert_line "short-tag" "${work}/short-tag.out" "VERSION=dev-abcdef1"
assert_absent "short-tag" "${work}/short-tag.out" ":stable"

# Main branch: main tags, dev version.
run_case "main-branch" branch main "${work}/main-branch.out"
assert_line "main-branch" "${work}/main-branch.out" "VERSION=dev-abcdef1"
assert_line "main-branch" "${work}/main-branch.out" "${img}:main"
assert_line "main-branch" "${work}/main-branch.out" "${img}:main-abcdef1"

# Topic branch: single dev tag.
run_case "topic-branch" branch feature/x "${work}/topic-branch.out"
assert_line "topic-branch" "${work}/topic-branch.out" "${img}:dev-abcdef1"
assert_absent "topic-branch" "${work}/topic-branch.out" "${img}:main"

echo "PASS: release stamp contract tests passed (surfaces: ${SURFACES})"

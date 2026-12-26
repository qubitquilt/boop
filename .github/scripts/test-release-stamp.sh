#!/usr/bin/env bash
# Contract test for the version-stamp step in the six build workflows.
#
# Each build-<surface>.yaml carries one "Compute version stamp and
# image tags" step, hand-copied with only the PREFIX="<surface>-v"
# line differing. The copies decide VERSION, COMMIT, and the image
# tags (including :stable) for every release, and nothing else stops
# one copy drifting — a dropped :stable line, a renamed output —
# while the other five stay correct. So this test extracts the step
# from each workflow by step name, normalizes the PREFIX line, and
# requires all six blocks to be identical. Extraction fails loud when
# the step name vanishes or duplicates, so a rename or restructure
# updates this test instead of silently unpinning the copies.
#
# The surface roster comes from release-surfaces.sh, the single
# source release-plan.sh also defaults to: adding a seventh surface
# there without the matching build workflow and stamp step fails
# here instead of shipping unpinned.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKFLOWS_DIR="${SCRIPT_DIR}/../workflows"
STEP_NAME="Compute version stamp and image tags"

fail() {
  echo "FAIL: $1"
  exit 1
}

# shellcheck disable=SC1091
source "${SCRIPT_DIR}/release-surfaces.sh"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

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
# Replaces the one surface-specific line (PREFIX="...") with a
# placeholder and strips trailing blank lines, so blocks compare
# equal across surfaces. Fails loud unless exactly one PREFIX line
# exists, so a second surface-specific line cannot hide unpinned.
normalize_stamp() {
  local in="$1" out="$2" count
  count="$(grep -c '^[[:space:]]*PREFIX="' "${in}" || true)"
  [ "${count}" = "1" ] \
    || fail "${in}: expected exactly 1 PREFIX= line in the stamp step, got ${count} (surface-specific lines beyond PREFIX must be normalized explicitly in this test)"
  sed 's/PREFIX="[^"]*"/PREFIX="@SURFACE@"/; s/[[:space:]]*$//' "${in}" \
    | awk 'NF { lines[NR] = $0; last = NR } END { for (i = 1; i <= last; i++) print lines[i] }' > "${out}"
}

reference=""
for surface in ${RELEASE_SURFACES}; do
  workflow="${WORKFLOWS_DIR}/build-${surface}.yaml"
  [ -f "${workflow}" ] \
    || fail "build workflow for surface '${surface}' not found at ${workflow} (roster in release-surfaces.sh outlived its workflow?)"
  raw="${work}/${surface}.raw"
  extract_stamp "${workflow}" "${raw}"
  grep -q "^[[:space:]]*PREFIX=\"${surface}-v\"\$" "${raw}" \
    || fail "${workflow}: stamp PREFIX is not \"${surface}-v\" (prefix does not match the surface roster)"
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
    awk '/set -euo pipefail/ { inside = 1 } inside { print }' "${reference}" > "${work}/reference-run.sh"
    bash -n "${work}/reference-run.sh" \
      || fail "reference stamp run block does not parse: $(bash -n "${work}/reference-run.sh" 2>&1)"
  else
    if ! diff -u "${reference}" "${normalized}" > "${work}/${surface}.diff"; then
      fail "stamp step in ${workflow} differs from the reference copy (PREFIX-normalized). Update every build workflow together, or normalize the new surface-specific line in this test:
$(cat "${work}/${surface}.diff")"
    fi
  fi
done

echo "PASS: release stamp contract tests passed (surfaces: ${RELEASE_SURFACES})"

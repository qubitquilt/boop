#!/usr/bin/env bash
# BOOP-500: verify the image pins committed on main against GHCR.
#
# Reads the pins from the two files that carry them:
#   - apps/k8s/base/config.yaml     JOB_IMAGE (runner)
#   - apps/k8s/overlays/pugquilt/kustomization.yaml  images: entries
#
# Then calls the existing verify-image-digest.sh for every pin. That script
# reads the registry index and, for an index, its linux/arm64 child, so one
# call proves both layers. A pin that is missing, malformed, or no longer
# served by GHCR fails the run and names the reference, digest, and file.
#
# Usage:
#   .github/scripts/check-image-pins.sh [repo-root]
#
# Exit codes:
#   0  every committed pin is served by GHCR
#   1  at least one pin is missing, malformed, or not served
#   2  the check could not run (unreadable input or extractor failure)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${1:-$(cd "${SCRIPT_DIR}/../.." && pwd)}"

CONFIG="${REPO_ROOT}/apps/k8s/base/config.yaml"
OVERLAY="${REPO_ROOT}/apps/k8s/overlays/pugquilt/kustomization.yaml"
VERIFY="${REPO_ROOT}/.github/scripts/verify-image-digest.sh"

if [ ! -r "${CONFIG}" ]; then
  echo "::error::check-image-pins: ${CONFIG} is not readable" >&2
  exit 2
fi
if [ ! -r "${OVERLAY}" ]; then
  echo "::error::check-image-pins: ${OVERLAY} is not readable" >&2
  exit 2
fi
if [ ! -r "${VERIFY}" ]; then
  echo "::error::check-image-pins: ${VERIFY} is not readable" >&2
  exit 2
fi

# Emit image<TAB>digest<TAB>file for every committed pin. A missing or
# malformed digest is emitted as the literal token MISSING so the caller can
# report it as a finding, not a skip.
extract_pins() {
  local line image digest

  # Runner pin lives in the ConfigMap value JOB_IMAGE.
  line="$(grep -E '^[[:space:]]*JOB_IMAGE:' "${CONFIG}" | head -n 1 || true)"
  if [ -z "${line}" ]; then
    printf 'ghcr.io/qubitquilt/boop-runner\tMISSING\t%s\n' "${CONFIG}"
  else
    image="$(printf '%s\n' "${line}" | sed -E 's/.*"(ghcr\.io\/[^"@]+).*/\1/')"
    digest="$(printf '%s\n' "${line}" | sed -nE 's/.*@([^"]+)".*/\1/p')"
    [ -n "${digest}" ] || digest=MISSING
    printf '%s\t%s\t%s\n' "${image:-ghcr.io/qubitquilt/boop-runner}" "${digest}" "${CONFIG}"
  fi

  # Overlay pins: one record per images: list item. Track name, newName and
  # digest independently so key order does not matter. The effective
  # repository is newName when present, matching what Kustomize deploys.
  awk -v file="${OVERLAY}" '
    function effective() {
      return newname != "" ? newname : name
    }
    function flush() {
      if (!open) return
      printf "%s\t%s\t%s\n", (effective() != "" ? effective() : "MISSING"), (digest != "" ? digest : "MISSING"), file
      open = 0; name = ""; newname = ""; digest = ""
    }
    /^images:/ { in_images = 1; next }
    in_images && /^[A-Za-z_][A-Za-z0-9_-]*:/ { flush(); in_images = 0; next }
    in_images {
      line = $0
      if (line ~ /^[[:space:]]*-[[:space:]]*/) {
        flush()
        open = 1
        sub(/^[[:space:]]*-[[:space:]]*/, "", line)
      }
      if (!open) next
      sub(/^[[:space:]]+/, "", line)
      if (line ~ /^name:/) {
        name = line; sub(/^name:[[:space:]]*/, "", name); gsub(/["'\'']/, "", name)
      } else if (line ~ /^newName:/) {
        newname = line; sub(/^newName:[[:space:]]*/, "", newname); gsub(/["'\'']/, "", newname)
      } else if (line ~ /^digest:/) {
        digest = line; sub(/^digest:[[:space:]]*/, "", digest); gsub(/["'\'' ]/, "", digest)
      }
    }
    END { flush() }
  ' "${OVERLAY}"
}

pins="$(extract_pins)" || {
  echo "::error::check-image-pins: the pin extractor failed" >&2
  exit 2
}

if [ -z "${pins}" ]; then
  echo "::error::check-image-pins: no image pins found in ${CONFIG} or ${OVERLAY}" >&2
  exit 1
fi

status=0
while IFS=$'\t' read -r image digest file; do
  [ -z "${image}" ] && continue

  if [ "${image}" = "MISSING" ]; then
    echo "::error file=${file}::missing image name for digest pin '${digest}'"
    status=1
    continue
  fi

  if [ "${digest}" = "MISSING" ] || [ -z "${digest}" ]; then
    echo "::error file=${file}::missing digest pin for ${image}"
    status=1
    continue
  fi

  if ! [[ "${digest}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    echo "::error file=${file}::malformed digest '${digest}' for ${image}"
    status=1
    continue
  fi

  # Capture the verifier's output so a clean run stays silent. On failure the
  # verifier's message is echoed inside the annotation, which names the ref,
  # digest and file in one line.
  output=""
  if ! output="$(bash "${VERIFY}" "${image}" "${digest}" 2>&1)"; then
    echo "::error file=${file}::GHCR no longer serves ${image}@${digest}: ${output}"
    status=1
  fi
done <<< "${pins}"

exit "${status}"

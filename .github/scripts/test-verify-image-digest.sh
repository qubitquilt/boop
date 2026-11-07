#!/usr/bin/env bash
# Contract test for verify-image-digest.sh.
#
# Each fixture is a fake `docker` on PATH. The assertions are about the
# exit code and the message, so a check that only verifies "the command
# ran" cannot pass while the guard has stopped catching a missing
# manifest.
set -euo pipefail

SCRIPT=".github/scripts/verify-image-digest.sh"
IMAGE="ghcr.io/qubitquilt/boop-runner"
DIGEST="sha256:$(printf 'a%.0s' {1..64})"
CHILD="sha256:$(printf 'b%.0s' {1..64})"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

fakebin="${work}/bin"
mkdir -p "${fakebin}"
calls="${work}/calls"

cat > "${fakebin}/docker" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${DOCKER_CALLS}"
case "${CASE}" in
  missing-root)
    printf 'manifest unknown\n' >&2
    exit 1
    ;;
  malformed)
    printf 'not json\n'
    exit 0
    ;;
  no-arm64)
    cat <<'JSON'
{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[{"digest":"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","platform":{"architecture":"amd64","os":"linux"}}]}
JSON
    exit 0
    ;;
  missing-child)
    case "$*" in
      *"${CHILD}"*)
        printf 'manifest unknown\n' >&2
        exit 1
        ;;
    esac
    printf '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[{"digest":"%s","platform":{"architecture":"arm64","os":"linux"}}]}\n' "${CHILD}"
    exit 0
    ;;
  unsupported)
    printf '{"schemaVersion":2,"mediaType":"text/plain"}\n'
    exit 0
    ;;
  single)
    printf '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json"}\n'
    exit 0
    ;;
  valid)
    printf '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[{"digest":"%s","platform":{"architecture":"arm64","os":"linux"}}]}\n' "${CHILD}"
    exit 0
    ;;
  *)
    printf 'unexpected fixture %s\n' "${CASE}" >&2
    exit 99
    ;;
esac
EOF
chmod 0755 "${fakebin}/docker"

fail() {
  echo "FAIL: $1"
  exit 1
}

run_case() {
  local case_name="$1" expected="$2" want="$3"
  : > "${calls}"
  local rc=0 out
  out="$(
    PATH="${fakebin}:${PATH}" CASE="${case_name}" DOCKER_CALLS="${calls}" CHILD="${CHILD}" \
      bash "${SCRIPT}" "${IMAGE}" "${DIGEST}" 2>&1
  )" || rc=$?
  [ "${rc}" -eq "${expected}" ] || fail "${case_name}: exit ${rc}, want ${expected}: ${out}"
  printf '%s\n' "${out}" | grep -qF "${want}" || fail "${case_name}: output does not name '${want}': ${out}"
}

run_case valid 0 "verified ${IMAGE}@${DIGEST} (linux/arm64 manifest ${CHILD})"
run_case single 0 "verified ${IMAGE}@${DIGEST} (single manifest)"
run_case missing-root 1 "GHCR does not serve ${IMAGE}@${DIGEST}"
run_case malformed 1 "non-JSON manifest"
run_case no-arm64 1 "has no linux/arm64 manifest"
run_case missing-child 1 "does not serve it"
run_case unsupported 1 "unsupported media type"

# A digest the fake never sees must not reach the registry at all:
# malformed input is rejected before any network call.
: > "${calls}"
rc=0
out="$(PATH="${fakebin}:${PATH}" CASE=valid DOCKER_CALLS="${calls}" bash "${SCRIPT}" "${IMAGE}" "sha256:short" 2>&1)" || rc=$?
[ "${rc}" -eq 2 ] || fail "malformed digest: exit ${rc}, want 2: ${out}"
printf '%s\n' "${out}" | grep -qF "malformed digest" || fail "malformed digest was not named: ${out}"
[ ! -s "${calls}" ] || fail "malformed digest reached the registry: $(cat "${calls}")"

# Missing arguments are a usage error, not a registry error.
rc=0
out="$(PATH="${fakebin}:${PATH}" CASE=valid DOCKER_CALLS="${calls}" bash "${SCRIPT}" 2>&1)" || rc=$?
[ "${rc}" -eq 2 ] || fail "missing arguments: exit ${rc}, want 2: ${out}"
printf '%s\n' "${out}" | grep -qF "usage:" || fail "missing arguments did not print usage: ${out}"

echo "all verify-image-digest tests passed"

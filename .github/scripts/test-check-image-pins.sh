#!/usr/bin/env bash
# Contract test for check-image-pins.sh (BOOP-500).
#
# The check reads committed pins from two YAML files and calls
# verify-image-digest.sh for each. These fixtures replace the pinned files and
# the verifier so the test proves the extraction and the failure messages, not
# only that the script runs.
set -euo pipefail

CHECK=".github/scripts/check-image-pins.sh"
DIGEST_A="sha256:$(printf 'a%.0s' {1..64})"
DIGEST_B="sha256:$(printf 'b%.0s' {1..64})"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

fail() {
  echo "FAIL: $1"
  exit 1
}

# Build a fixture repo root: config.yaml + overlay kustomization.yaml + a fake
# verifier. VERIFY_EXIT controls whether the fake verifier succeeds.
make_root() {
  local dir="$1" config_body="$2" overlay_body="$3" verify_exit="${4:-0}"
  mkdir -p "${dir}/apps/k8s/base" "${dir}/apps/k8s/overlays/pugquilt" "${dir}/.github/scripts"
  printf '%s\n' "${config_body}" > "${dir}/apps/k8s/base/config.yaml"
  printf '%s\n' "${overlay_body}" > "${dir}/apps/k8s/overlays/pugquilt/kustomization.yaml"
  cat > "${dir}/.github/scripts/verify-image-digest.sh" <<EOF
#!/usr/bin/env bash
exit ${verify_exit}
EOF
  chmod +x "${dir}/.github/scripts/verify-image-digest.sh"
}

config_with() {
  local digest="$1"
  printf 'apiVersion: v1\nkind: ConfigMap\ndata:\n  JOB_IMAGE: "ghcr.io/qubitquilt/boop-runner@%s"\n' "${digest}"
}

overlay_with() {
  local receiver_digest="$1" web_line="$2"
  printf 'images:\n  - name: ghcr.io/qubitquilt/boop-receiver\n    digest: %s\n%s\n' \
    "${receiver_digest}" "${web_line}"
}

run_check() {
  local dir="$1" rc=0 out
  out="$(bash "${CHECK}" "${dir}" 2>&1)" || rc=$?
  printf '%s\n' "${rc}"
  printf '%s\n' "${out}"
}

# --- 1. every pin is present, well formed, and served -> silent pass ------
make_root "${work}/ok" "$(config_with "${DIGEST_A}")" \
  "$(overlay_with "${DIGEST_B}" '  - name: ghcr.io/qubitquilt/boop-web-site
    digest: sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc')"
rc=0
out="$(bash "${CHECK}" "${work}/ok" 2>&1)" || rc=$?
[ "${rc}" -eq 0 ] || fail "clean pins should exit 0, got ${rc}: ${out}"
[ -z "${out}" ] || fail "clean pins should be silent, got: ${out}"
echo "ok: clean pins pass silently"

# --- 2. a tag-only overlay entry is a missing pin, not a skip -------------
make_root "${work}/missing" "$(config_with "${DIGEST_A}")" \
  "$(overlay_with "${DIGEST_B}" '  - name: ghcr.io/qubitquilt/boop-web-site
    newTag: latest')"
rc=0
out="$(bash "${CHECK}" "${work}/missing" 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "missing pin should exit 1, got ${rc}: ${out}"
printf '%s\n' "${out}" | grep -qF "missing digest pin for ghcr.io/qubitquilt/boop-web-site" \
  || fail "missing pin was not named: ${out}"
printf '%s\n' "${out}" | grep -qF "apps/k8s/overlays/pugquilt/kustomization.yaml" \
  || fail "missing pin did not name its file: ${out}"
echo "ok: a tag-only entry fails as a missing pin"

# --- 3. a malformed digest fails as a finding -----------------------------
make_root "${work}/malformed" "$(config_with 'sha256:short')" \
  "$(overlay_with "${DIGEST_B}" '  - name: ghcr.io/qubitquilt/boop-web-site
    digest: sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc')"
rc=0
out="$(bash "${CHECK}" "${work}/malformed" 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "malformed digest should exit 1, got ${rc}: ${out}"
printf '%s\n' "${out}" | grep -qF "malformed digest 'sha256:short'" \
  || fail "malformed digest was not named: ${out}"
printf '%s\n' "${out}" | grep -qF "apps/k8s/base/config.yaml" \
  || fail "malformed digest did not name its file: ${out}"
echo "ok: a malformed digest fails as a finding"

# --- 4. a digest the verifier rejects names ref, digest and file ----------
make_root "${work}/unserved" "$(config_with "${DIGEST_A}")" \
  "$(overlay_with "${DIGEST_B}" '  - name: ghcr.io/qubitquilt/boop-web-site
    digest: sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc')" 1
rc=0
out="$(bash "${CHECK}" "${work}/unserved" 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "unserved digest should exit 1, got ${rc}: ${out}"
printf '%s\n' "${out}" | grep -qF "ghcr.io/qubitquilt/boop-runner@${DIGEST_A}" \
  || fail "unserved pin did not name the reference and digest: ${out}"
printf '%s\n' "${out}" | grep -qF "apps/k8s/base/config.yaml" \
  || fail "unserved pin did not name its file: ${out}"
echo "ok: an unserved digest names reference, digest and file"

# --- 5. unreadable inputs are exit 2, not a pass -------------------------
rc=0
out="$(bash "${CHECK}" "${work}/does-not-exist" 2>&1)" || rc=$?
[ "${rc}" -eq 2 ] || fail "missing repo root should exit 2, got ${rc}: ${out}"
echo "ok: unreadable inputs fail closed"

echo "all check-image-pins tests passed"

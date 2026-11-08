#!/usr/bin/env bash
# Contract test for check-image-pins.sh (BOOP-500).
#
# The check reads committed pins from two YAML files and calls
# verify-image-digest.sh for each. These fixtures replace the pinned files and
# the verifier so the test proves the extraction, the exact image and digest
# handed to the verifier, and the failure messages.
#
# The verifier is stubbed by design so this suite does not touch GHCR. The real
# verify-image-digest.sh path is exercised only by the scheduled workflow.
set -euo pipefail

CHECK=".github/scripts/check-image-pins.sh"
DIGEST_A="sha256:$(printf 'a%.0s' {1..64})"
DIGEST_B="sha256:$(printf 'b%.0s' {1..64})"
DIGEST_C="sha256:$(printf 'c%.0s' {1..64})"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

fail() {
  echo "FAIL: $1"
  exit 1
}

# Build a fixture repo root: config.yaml + overlay kustomization.yaml + a fake
# verifier that logs the exact image and digest it receives. VERIFY_EXIT
# controls whether that verifier succeeds.
make_root() {
  local dir="$1" config_body="$2" overlay_body="$3"
  mkdir -p "${dir}/apps/k8s/base" "${dir}/apps/k8s/overlays/pugquilt" "${dir}/.github/scripts"
  printf '%s\n' "${config_body}" > "${dir}/apps/k8s/base/config.yaml"
  printf '%s\n' "${overlay_body}" > "${dir}/apps/k8s/overlays/pugquilt/kustomization.yaml"
  cat > "${dir}/.github/scripts/verify-image-digest.sh" <<'EOF'
#!/usr/bin/env bash
printf '%s %s\n' "$1" "$2" >> "${VERIFY_LOG:?VERIFY_LOG must be set}"
exit "${VERIFY_EXIT:-0}"
EOF
  chmod +x "${dir}/.github/scripts/verify-image-digest.sh"
}

config_with() {
  local digest="$1"
  printf 'apiVersion: v1\nkind: ConfigMap\ndata:\n  JOB_IMAGE: "ghcr.io/qubitquilt/boop-runner@%s"\n' "${digest}"
}

# --- 1. every pin is passed to the verifier, and a clean run is silent ----
root="${work}/ok"
make_root "${root}" "$(config_with "${DIGEST_A}")" \
  "images:
  - name: ghcr.io/qubitquilt/boop-receiver
    digest: ${DIGEST_B}
  - name: ghcr.io/qubitquilt/boop-web-site
    digest: ${DIGEST_C}"
log="${work}/ok.log"
rc=0
out="$(VERIFY_LOG="${log}" VERIFY_EXIT=0 bash "${CHECK}" "${root}" 2>&1)" || rc=$?
[ "${rc}" -eq 0 ] || fail "clean pins should exit 0, got ${rc}: ${out}"
[ -z "${out}" ] || fail "clean pins should be silent, got: ${out}"
grep -qxF "ghcr.io/qubitquilt/boop-runner ${DIGEST_A}" "${log}" \
  || fail "runner image and digest were not passed to the verifier: $(cat "${log}")"
grep -qxF "ghcr.io/qubitquilt/boop-receiver ${DIGEST_B}" "${log}" \
  || fail "receiver image and digest were not passed to the verifier: $(cat "${log}")"
grep -qxF "ghcr.io/qubitquilt/boop-web-site ${DIGEST_C}" "${log}" \
  || fail "web-site image and digest were not passed to the verifier: $(cat "${log}")"
echo "ok: clean pins pass silently and the exact pairs reach the verifier"

# --- 2. a tag-only overlay entry is a missing pin, not a skip -------------
root="${work}/missing"
make_root "${root}" "$(config_with "${DIGEST_A}")" \
  "images:
  - name: ghcr.io/qubitquilt/boop-web-site
    newTag: latest"
log="${work}/missing.log"
rc=0
out="$(VERIFY_LOG="${log}" VERIFY_EXIT=0 bash "${CHECK}" "${root}" 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "missing pin should exit 1, got ${rc}: ${out}"
printf '%s\n' "${out}" | grep -qF "missing digest pin for ghcr.io/qubitquilt/boop-web-site" \
  || fail "missing pin was not named: ${out}"
printf '%s\n' "${out}" | grep -qF "apps/k8s/overlays/pugquilt/kustomization.yaml" \
  || fail "missing pin did not name its file: ${out}"
grep -qxF "ghcr.io/qubitquilt/boop-runner ${DIGEST_A}" "${log}" \
  || fail "valid runner pin was not verified: $(cat "${log}")"
[ "$(wc -l < "${log}" | tr -d ' ')" -eq 1 ] \
  || fail "tag-only web pin reached the verifier: $(cat "${log}")"
echo "ok: a tag-only entry fails as a missing pin without reaching the verifier"

# --- 3. a malformed digest fails as a finding -----------------------------
root="${work}/malformed"
make_root "${root}" "$(config_with 'sha256:short')" "images:"
log="${work}/malformed.log"
rc=0
out="$(VERIFY_LOG="${log}" VERIFY_EXIT=0 bash "${CHECK}" "${root}" 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "malformed digest should exit 1, got ${rc}: ${out}"
printf '%s\n' "${out}" | grep -qF "malformed digest 'sha256:short'" \
  || fail "malformed digest was not named: ${out}"
printf '%s\n' "${out}" | grep -qF "apps/k8s/base/config.yaml" \
  || fail "malformed digest did not name its file: ${out}"
[ ! -s "${log}" ] || fail "malformed digest reached the verifier: $(cat "${log}")"
echo "ok: a malformed digest fails without reaching the verifier"

# --- 4. a digest the verifier rejects names ref, digest and file ----------
root="${work}/unserved"
make_root "${root}" "$(config_with "${DIGEST_A}")" \
  "images:
  - name: ghcr.io/qubitquilt/boop-receiver
    digest: ${DIGEST_B}"
log="${work}/unserved.log"
rc=0
out="$(VERIFY_LOG="${log}" VERIFY_EXIT=1 bash "${CHECK}" "${root}" 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "unserved digest should exit 1, got ${rc}: ${out}"
printf '%s\n' "${out}" | grep -qF "ghcr.io/qubitquilt/boop-runner@${DIGEST_A}" \
  || fail "unserved pin did not name the reference and digest: ${out}"
printf '%s\n' "${out}" | grep -qF "apps/k8s/base/config.yaml" \
  || fail "unserved pin did not name its file: ${out}"
grep -qxF "ghcr.io/qubitquilt/boop-runner ${DIGEST_A}" "${log}" \
  || fail "unserved run did not pass the runner pair to the verifier: $(cat "${log}")"
echo "ok: an unserved digest names reference, digest and file"

# --- 5. digest-first overlay entries are extracted, not dropped -----------
root="${work}/digest-first"
make_root "${root}" "$(config_with "${DIGEST_A}")" \
  "images:
  - digest: ${DIGEST_B}
    name: ghcr.io/qubitquilt/boop-receiver"
log="${work}/digest-first.log"
rc=0
out="$(VERIFY_LOG="${log}" VERIFY_EXIT=0 bash "${CHECK}" "${root}" 2>&1)" || rc=$?
[ "${rc}" -eq 0 ] || fail "digest-first entry should be checked, got ${rc}: ${out}"
grep -qxF "ghcr.io/qubitquilt/boop-receiver ${DIGEST_B}" "${log}" \
  || fail "digest-first entry was not checked: $(cat "${log}")"
echo "ok: a digest-first overlay entry is extracted and checked"

# --- 6. newName is the effective repository ------------------------------
root="${work}/newname"
make_root "${root}" "$(config_with "${DIGEST_A}")" \
  "images:
  - name: ghcr.io/qubitquilt/boop-receiver
    newName: ghcr.io/another-owner/boop-receiver
    digest: ${DIGEST_B}"
log="${work}/newname.log"
rc=0
out="$(VERIFY_LOG="${log}" VERIFY_EXIT=0 bash "${CHECK}" "${root}" 2>&1)" || rc=$?
[ "${rc}" -eq 0 ] || fail "newName entry should be checked, got ${rc}: ${out}"
grep -qxF "ghcr.io/another-owner/boop-receiver ${DIGEST_B}" "${log}" \
  || fail "newName was not used as the effective repository: $(cat "${log}")"
if grep -qxF "ghcr.io/qubitquilt/boop-receiver ${DIGEST_B}" "${log}"; then
  fail "the original name was verified even though newName is set"
fi
echo "ok: newName is used as the effective repository"

# --- 7. column-zero image list items stay inside the images block ---------
root="${work}/column-zero"
make_root "${root}" "$(config_with "${DIGEST_A}")" \
  "images:
- name: ghcr.io/qubitquilt/boop-receiver
  digest: ${DIGEST_B}
- name: ghcr.io/qubitquilt/boop-web-site
  newTag: latest
labels:
  cluster: fixture"
log="${work}/column-zero.log"
rc=0
out="$(VERIFY_LOG="${log}" VERIFY_EXIT=0 bash "${CHECK}" "${root}" 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "column-zero tag-only entry should exit 1, got ${rc}: ${out}"
printf '%s\n' "${out}" | grep -qF "missing digest pin for ghcr.io/qubitquilt/boop-web-site" \
  || fail "column-zero tag-only item was dropped: ${out}"
grep -qxF "ghcr.io/qubitquilt/boop-receiver ${DIGEST_B}" "${log}" \
  || fail "column-zero receiver pin was not verified: $(cat "${log}")"
[ "$(wc -l < "${log}" | tr -d ' ')" -eq 2 ] \
  || fail "column-zero tag-only web pin reached the verifier: $(cat "${log}")"
echo "ok: column-zero list items are extracted and later missing pins fail"

# --- 8. an overlay digest without any image name is a finding -------------
root="${work}/nameless"
make_root "${root}" "$(config_with "${DIGEST_A}")" \
  "images:
  - digest: ${DIGEST_B}"
log="${work}/nameless.log"
rc=0
out="$(VERIFY_LOG="${log}" VERIFY_EXIT=0 bash "${CHECK}" "${root}" 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "nameless pin should exit 1, got ${rc}: ${out}"
printf '%s\n' "${out}" | grep -qF "missing image name for digest pin '${DIGEST_B}'" \
  || fail "nameless pin finding did not name its digest: ${out}"
if printf '%s\n' "${out}" | grep -qF "<unknown>"; then
  fail "nameless pin reported a fake repository: ${out}"
fi
[ "$(wc -l < "${log}" | tr -d ' ')" -eq 1 ] \
  || fail "nameless pin reached the verifier: $(cat "${log}")"
echo "ok: a nameless digest fails with a specific finding and is not verified"

# --- 9. missing JOB_IMAGE -> exit 1, not a skip --------------------------
root="${work}/no-job-image"
make_root "${root}" "apiVersion: v1
kind: ConfigMap
data:
  LOG_LEVEL: info" \
  "images:
  - name: ghcr.io/qubitquilt/boop-receiver
    digest: ${DIGEST_B}"
rc=0
out="$(VERIFY_LOG="${work}/no-job-image.log" VERIFY_EXIT=0 bash "${CHECK}" "${root}" 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "missing JOB_IMAGE should exit 1, got ${rc}: ${out}"
printf '%s\n' "${out}" | grep -qF "missing digest pin for ghcr.io/qubitquilt/boop-runner" \
  || fail "missing JOB_IMAGE was not named: ${out}"
echo "ok: missing JOB_IMAGE -> exit 1, not a skip"

# --- 8. unreadable inputs are exit 2, not a pass -------------------------
rc=0
out="$(VERIFY_LOG="${work}/missing-root.log" VERIFY_EXIT=0 bash "${CHECK}" "${work}/does-not-exist" 2>&1)" || rc=$?
[ "${rc}" -eq 2 ] || fail "missing repo root should exit 2, got ${rc}: ${out}"
echo "ok: unreadable inputs fail closed"

echo "all check-image-pins tests passed"

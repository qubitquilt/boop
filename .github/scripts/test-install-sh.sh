#!/usr/bin/env bash
# Offline contract test for apps/web-site/public/install.sh (#1607).
#
# GitHub serves release assets through a 302 to signed blob storage, so
# the asset download must pass -L (curl -fsSL) and the checksums fetch
# must pass -L for %{http_code} to see the final 200/404. Neither fetch
# may drop -L; the checksums fetch must NOT pass -f so a 404 from an old
# release takes the warn-and-continue branch instead of aborting. The
# stub curl below emulates both response shapes and both flags so a
# dropped -L or an added/removed -f fails this test.
#
# Cases (all with an explicit version so no network is ever needed):
#   1. 302 -> 200 checksums: -L required on asset and sums, checksum verified.
#   2. 302 -> 404 checksums: -L required, -f forbidden on sums (warn and install).
#   3. old release (404 preferred asset, 404 checksums): -f required on
#      asset download so the legacy asset fallback fires, and -f forbidden
#      on sums so warn-and-continue still works.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
INSTALL_SH="${REPO_ROOT}/apps/web-site/public/install.sh"
VERSION="0.2.1"
TAG="v${VERSION}"

fail() {
  printf 'FAIL: %b\n' "$1" >&2
  exit 1
}

[ -f "${INSTALL_SH}" ] || fail "install.sh not found at ${INSTALL_SH}"
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required to run this test"

os_raw="$(uname -s)"
case "${os_raw}" in
  Linux) OS="linux" ;;
  Darwin) OS="darwin" ;;
  *) fail "unsupported OS '${os_raw}' for this test" ;;
esac
arch_raw="$(uname -m)"
case "${arch_raw}" in
  x86_64 | amd64) ARCH="amd64" ;;
  arm64 | aarch64) ARCH="arm64" ;;
  *) fail "unsupported architecture '${arch_raw}' for this test" ;;
esac
preferred_asset="boop-${VERSION}-${OS}-${ARCH}"
legacy_asset="boop-${OS}-${ARCH}"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
mkdir -p "${work}/bin" "${work}/home" "${work}/tmp"
export HOME="${work}/home"
export TMPDIR="${work}/tmp"
CALL_LOG="${work}/curl-calls.log"
: > "${CALL_LOG}"

INSTALL_VERSION="${VERSION}"
cat > "${work}/fake-boop" <<FAKE
#!/bin/sh
if [ "\${1:-}" = "--version" ]; then
  printf 'boop %s\\n' "${INSTALL_VERSION}"
fi
FAKE
chmod +x "${work}/fake-boop"
fake_sha="$(sha256sum "${work}/fake-boop" | awk '{print $1}')"

# Stub curl: reads its responses entirely from CONTRACT_* env vars and
# never bypasses PATH to hit the network. It expands bundled short flags
# just like curl does, so -fsSL / -sSL report has_fail_flag and
# follows_redirects faithfully.
cat > "${work}/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail

out=""
fmt=""
url=""
follows_redirects=0
has_fail_flag=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o | --output)
      out="${2:-}"
      shift 2
      ;;
    -w | --write-out)
      fmt="${2:-}"
      shift 2
      ;;
    --location)
      follows_redirects=1
      shift
      ;;
    --fail)
      has_fail_flag=1
      shift
      ;;
    -?*)
      short="${1#-}"
      i=0
      while [ "${i}" -lt "${#short}" ]; do
        ch="${short:i:1}"
        case "${ch}" in
          f) has_fail_flag=1 ;;
          L) follows_redirects=1 ;;
          o | w) echo "stub-curl: ${ch} requires a separate argument" >&2; exit 2 ;;
        esac
        i=$((i + 1))
      done
      shift
      ;;
    *)
      url="${1}"
      shift
      ;;
  esac
done

emit() {
  local code="$1"
  [ -n "${fmt}" ] || return 0
  if [ "${fmt}" = '%{http_code}' ]; then
    printf '%s' "${code}"
  else
    echo "stub-curl: unexpected -w format '${fmt}'" >&2
    exit 2
  fi
}

base="${url##*/}"
if [ "${base}" = "boop_sha256sums.txt" ]; then
  printf 'sums follows_redirects=%s has_fail_flag=%s\n' "${follows_redirects}" "${has_fail_flag}" >> "${CONTRACT_CALL_LOG}"
  # Without -L, curl stops at the 302 and reports 302 (install.sh aborts).
  if [ "${follows_redirects}" -eq 0 ]; then
    emit 302
    exit 0
  fi
  # With -L, %{http_code} is the final status; -f turns a 404 into exit 22.
  if [ "${CONTRACT_SUMS_FINAL}" = "404" ] && [ "${has_fail_flag}" -eq 1 ]; then
    exit 22
  fi
  if [ "${CONTRACT_SUMS_FINAL}" = "200" ]; then
    printf '%s  %s\n' "${CONTRACT_SHA256}" "${CONTRACT_SUMS_ASSET}" > "${out}"
  elif [ -n "${out}" ]; then
    : > "${out}"
  fi
  emit "${CONTRACT_SUMS_FINAL}"
elif [ "${base}" = "${CONTRACT_PREFERRED_ASSET}" ] || [ "${base}" = "${CONTRACT_LEGACY_ASSET}" ]; then
  # Asset download uses `curl -fsSL`: -L follows GitHub's 302 to signed
  # blob storage, and -f turns a 404 into exit 22 so install.sh falls
  # back to the legacy asset name. Real curl without either flag writes
  # the redirect/404 body and exits 0 — emulate that so dropping -L or -f
  # fails the contract test instead of passing vacuously.
  printf 'asset follows_redirects=%s has_fail_flag=%s\n' "${follows_redirects}" "${has_fail_flag}" >> "${CONTRACT_CALL_LOG}"
  if [ "${follows_redirects}" -eq 0 ]; then
    [ -z "${out}" ] || printf '302: Found\n' > "${out}"
    emit 302
    exit 0
  fi
  if [ "${base}" = "${CONTRACT_PREFERRED_ASSET}" ] && [ "${CONTRACT_LEGACY_ONLY_MODE}" = "1" ]; then
    if [ "${has_fail_flag}" -eq 1 ]; then
      emit 404
      exit 22
    fi
    [ -z "${out}" ] || printf '404: Not Found\n' > "${out}"
    emit 404
    exit 0
  fi
  cp "${CONTRACT_FAKE_BIN}" "${out}"
  emit 200
else
  echo "stub-curl: unexpected URL '${url}' (offline contract test; no network allowed)" >&2
  exit 2
fi
STUB
chmod +x "${work}/bin/curl"

# run_case <label> <sums-final-code> <legacy-only-mode> <sums-asset>
run_case() {
  local label="$1" sums_final="$2" legacy_only_mode="$3" sums_asset="$4"
  local log="${work}/${label}.log"
  rm -f "${HOME}/.local/bin/boop"
  if ! \
  CONTRACT_SUMS_FINAL="${sums_final}" \
  CONTRACT_LEGACY_ONLY_MODE="${legacy_only_mode}" \
  CONTRACT_SUMS_ASSET="${sums_asset}" \
  CONTRACT_SHA256="${fake_sha}" \
  CONTRACT_FAKE_BIN="${work}/fake-boop" \
  INSTALL_VERSION="${VERSION}" \
  CONTRACT_PREFERRED_ASSET="${preferred_asset}" \
  CONTRACT_LEGACY_ASSET="${legacy_asset}" \
  CONTRACT_CALL_LOG="${CALL_LOG}" \
  PATH="${work}/bin:${PATH}" \
    bash "${INSTALL_SH}" "${VERSION}" > "${log}" 2>&1; then
    fail "${label}: install.sh exited non-zero:\n$(cat "${log}")"
  fi
  printf '%s\n' "${log}"
}

assert_line() {
  local label="$1" log="$2" want="$3"
  grep -qF "${want}" "${log}" \
    || fail "${label}: expected '${want}' in output:\n$(cat "${log}")"
}

assert_absent() {
  local label="$1" log="$2" unwanted="$3"
  if grep -qF "${unwanted}" "${log}"; then
    fail "${label}: unexpected '${unwanted}' in output:\n$(cat "${log}")"
  fi
}

assert_installed() {
  local label="$1"
  [ -x "${HOME}/.local/bin/boop" ] \
    || fail "${label}: ${HOME}/.local/bin/boop was not installed"
  [ "$("${HOME}/.local/bin/boop" --version)" = "boop ${VERSION}" ] \
    || fail "${label}: installed binary did not report its version"
}

# Case 1: 302 -> 200 checksums. Requires -L on the asset and sums calls;
# verifies the SHA-256 of the downloaded asset.
log="$(run_case redirect-200 200 0 "${preferred_asset}")"
assert_line "redirect-200" "${log}" "checksum verified for ${preferred_asset}"
assert_line "redirect-200" "${log}" "installed boop boop ${VERSION}"
assert_absent "redirect-200" "${log}" "warning: no boop_sha256sums.txt"
assert_installed "redirect-200"

# Case 2: 302 -> 404 checksums (old release with no sums file).
# Requires -L to see 404, and forbids -f (which would abort with exit 22).
log="$(run_case redirect-404 404 0 "${preferred_asset}")"
assert_line "redirect-404" "${log}" "warning: no boop_sha256sums.txt on release ${TAG}; installing without checksum verification (older release)"
assert_line "redirect-404" "${log}" "installed boop boop ${VERSION}"
assert_absent "redirect-404" "${log}" "checksum verified"
assert_installed "redirect-404"

# Case 3: genuinely old release — no versioned asset and no sums file.
# Requires -f on the asset download (to fall back to the legacy name).
log="$(run_case legacy-404 404 1 "${legacy_asset}")"
assert_line "legacy-404" "${log}" "${preferred_asset} not found; using legacy asset name ${legacy_asset}"
assert_line "legacy-404" "${log}" "warning: no boop_sha256sums.txt on release ${TAG}"
assert_line "legacy-404" "${log}" "installed boop boop ${VERSION}"
assert_installed "legacy-404"

# Every successful case must have made the asset and checksum calls with
# -L, without -f on sums, and with -f on the asset download.
asset_calls="$(grep -c '^asset follows_redirects=1 has_fail_flag=1$' "${CALL_LOG}" || true)"
[ "${asset_calls}" = "4" ] \
  || fail "expected 4 asset calls with -L and -f, got ${asset_calls}:
$(cat "${CALL_LOG}")"
sums_calls="$(grep -c '^sums follows_redirects=1 has_fail_flag=0$' "${CALL_LOG}" || true)"
[ "${sums_calls}" = "3" ] \
  || fail "expected 3 checksum calls with -L and without -f, got ${sums_calls}:
$(cat "${CALL_LOG}")"

echo "PASS: install.sh 302 redirect and 404 fallback contracts verified (redirect/200, redirect/404, legacy/404)"

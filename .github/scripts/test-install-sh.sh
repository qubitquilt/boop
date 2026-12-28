#!/usr/bin/env bash
# Offline contract test for apps/web-site/public/install.sh (#1607).
#
# GitHub serves release assets through a 302 to signed blob storage, so
# the checksums fetch must pass -L for %{http_code} to see the final
# 200/404, and must NOT pass -f so a 404 from an old release takes the
# warn-and-continue branch instead of aborting the install. Neither
# contract had checked-in coverage; the stub curl below emulates both
# responses so a dropped -L or an added -f fails this test.
#
# Cases (all with an explicit version so no network is ever needed):
#   1. 302 -> 200 checksums: -L required, checksum verified.
#   2. 302 -> 404 checksums: -L required, -f forbidden (warn and install).
#   3. old release (404 preferred asset, 404 checksums): legacy asset
#      fallback and warn-and-continue both still work.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
INSTALL_SH="${REPO_ROOT}/apps/web-site/public/install.sh"
VERSION="0.2.1"
TAG="v${VERSION}"

fail() {
  echo "FAIL: $1"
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
preferred="boop-${VERSION}-${OS}-${ARCH}"
legacy="boop-${OS}-${ARCH}"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
mkdir -p "${work}/bin" "${work}/home" "${work}/tmp"
export HOME="${work}/home"
export TMPDIR="${work}/tmp"
CALL_LOG="${work}/curl-calls.log"
: > "${CALL_LOG}"

cat > "${work}/fake-boop" <<'FAKE'
#!/bin/sh
if [ "${1:-}" = "--version" ]; then
  printf 'boop 0.2.1\n'
fi
FAKE
fake_sha="$(sha256sum "${work}/fake-boop" | awk '{print $1}')"

# Stub curl: reads its responses entirely from CONTRACT_* env vars and
# never bypasses PATH to hit the network. It expands bundled short flags
# just like curl does, so -fsSL / -sSL report f and L faithfully.
cat > "${work}/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail

out=""
fmt=""
url=""
follows=0
fails=0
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
      follows=1
      shift
      ;;
    --fail)
      fails=1
      shift
      ;;
    -?*)
      short="${1#-}"
      i=0
      while [ "${i}" -lt "${#short}" ]; do
        ch="${short:i:1}"
        case "${ch}" in
          f) fails=1 ;;
          L) follows=1 ;;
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
  printf 'sums follows=%s fail=%s\n' "${follows}" "${fails}" >> "${CONTRACT_CALL_LOG}"
  # Without -L, curl stops at the 302 and reports 302 (install.sh aborts).
  if [ "${follows}" -eq 0 ]; then
    emit 302
    exit 0
  fi
  # With -L, %{http_code} is the final status; -f turns a 404 into exit 22.
  if [ "${CONTRACT_SUMS_FINAL}" = "404" ] && [ "${fails}" -eq 1 ]; then
    exit 22
  fi
  if [ "${CONTRACT_SUMS_FINAL}" = "200" ]; then
    printf '%s  %s\n' "${CONTRACT_SHA256}" "${CONTRACT_ASSET}" > "${out}"
  elif [ -n "${out}" ]; then
    : > "${out}"
  fi
  emit "${CONTRACT_SUMS_FINAL}"
elif [ "${base}" = "${CONTRACT_PREFERRED}" ]; then
  if [ "${CONTRACT_LEGACY_ONLY}" = "1" ]; then
    exit 22
  fi
  cp "${CONTRACT_FAKE_BIN}" "${out}"
  emit 200
elif [ "${base}" = "${CONTRACT_LEGACY}" ]; then
  cp "${CONTRACT_FAKE_BIN}" "${out}"
  emit 200
else
  echo "stub-curl: unexpected URL '${url}' (offline contract test; no network allowed)" >&2
  exit 2
fi
STUB
chmod +x "${work}/bin/curl"

# run_case <label> <sums-final-code> <legacy-only> <sums-asset>
run_case() {
  local label="$1" sums_final="$2" legacy_only="$3" sums_asset="$4"
  local log="${work}/${label}.log"
  rm -f "${HOME}/.local/bin/boop"
  CONTRACT_SUMS_FINAL="${sums_final}" \
  CONTRACT_LEGACY_ONLY="${legacy_only}" \
  CONTRACT_ASSET="${sums_asset}" \
  CONTRACT_SHA256="${fake_sha}" \
  CONTRACT_FAKE_BIN="${work}/fake-boop" \
  CONTRACT_PREFERRED="${preferred}" \
  CONTRACT_LEGACY="${legacy}" \
  CONTRACT_CALL_LOG="${CALL_LOG}" \
  PATH="${work}/bin:${PATH}" \
    bash "${INSTALL_SH}" "${VERSION}" > "${log}" 2>&1 \
    || fail "${label}: install.sh exited non-zero:
$(cat "${log}")"
  printf '%s\n' "${log}"
}

assert_line() {
  local label="$1" log="$2" want="$3"
  grep -qF "${want}" "${log}" \
    || fail "${label}: expected '${want}' in output:
$(cat "${log}")"
}

assert_absent() {
  local label="$1" log="$2" unwanted="$3"
  if grep -qF "${unwanted}" "${log}"; then
    fail "${label}: unexpected '${unwanted}' in output:
$(cat "${log}")"
  fi
}

assert_installed() {
  local label="$1"
  [ -x "${HOME}/.local/bin/boop" ] \
    || fail "${label}: ${HOME}/.local/bin/boop was not installed"
  [ "$("${HOME}/.local/bin/boop" --version)" = "boop ${VERSION}" ] \
    || fail "${label}: installed binary did not report its version"
}

# Case 1: 302 -> 200 checksums. Requires -L to follow the redirect and
# see 200; verifies the SHA-256 of the downloaded asset.
log="$(run_case redirect-200 200 0 "${preferred}")"
assert_line "redirect-200" "${log}" "checksum verified for ${preferred}"
assert_line "redirect-200" "${log}" "installed boop boop ${VERSION}"
assert_absent "redirect-200" "${log}" "warning: no boop_sha256sums.txt"
assert_installed "redirect-200"

# Case 2: 302 -> 404 checksums (old release with no sums file).
# Requires -L to see 404, and forbids -f (which would abort with exit 22).
log="$(run_case redirect-404 404 0 "${preferred}")"
assert_line "redirect-404" "${log}" "warning: no boop_sha256sums.txt on release ${TAG}; installing without checksum verification (older release)"
assert_line "redirect-404" "${log}" "installed boop boop ${VERSION}"
assert_absent "redirect-404" "${log}" "checksum verified"
assert_installed "redirect-404"

# Case 3: genuinely old release — no versioned asset and no sums file.
log="$(run_case legacy-404 404 1 "${legacy}")"
assert_line "legacy-404" "${log}" "${preferred} not found; using legacy asset name ${legacy}"
assert_line "legacy-404" "${log}" "warning: no boop_sha256sums.txt on release ${TAG}"
assert_line "legacy-404" "${log}" "installed boop boop ${VERSION}"
assert_installed "legacy-404"

# Every successful case must have made the checksum call with -L and
# without -f, even if a future stub change made the HTTP codes lenient.
sums_calls="$(grep -c '^sums follows=1 fail=0$' "${CALL_LOG}" || true)"
[ "${sums_calls}" = "3" ] \
  || fail "expected 3 checksum calls with -L and without -f, got ${sums_calls}:
$(cat "${CALL_LOG}")"

echo "PASS: install.sh 302 redirect and 404 fallback contracts verified (redirect/200, redirect/404, legacy/404)"

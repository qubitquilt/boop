#!/usr/bin/env bash
# boop CLI installer — https://booppr.com/install.sh
#
# Usage: install.sh [version]
#   install.sh          install the latest release
#   install.sh 0.2.0    install a specific version (v0.2.0 also accepted)
#
# Downloads the boop binary from the GitHub release, verifies its
# SHA-256 against the release checksums file when one exists, and
# installs it to ~/.local/bin/boop. No sudo.
set -euo pipefail

REPO="qubitquilt/boop"
BASE="https://github.com/${REPO}/releases"

die() {
  echo "install.sh: error: $*" >&2
  exit 1
}

command -v curl >/dev/null 2>&1 || die "curl is required but not found; install curl and re-run"

# --- detect os / arch -------------------------------------------------------
os_raw="$(uname -s)"
case "${os_raw}" in
  Linux) OS="linux" ;;
  Darwin) OS="darwin" ;;
  *) die "unsupported OS '${os_raw}'; supported: Linux, Darwin" ;;
esac

arch_raw="$(uname -m)"
case "${arch_raw}" in
  x86_64 | amd64) ARCH="amd64" ;;
  arm64 | aarch64) ARCH="arm64" ;;
  *) die "unsupported architecture '${arch_raw}'; supported: x86_64/amd64, arm64/aarch64" ;;
esac

# --- resolve version --------------------------------------------------------
if [ "$#" -gt 0 ] && [ -n "${1:-}" ]; then
  VERSION="${1#v}"
else
  location="$(curl -fsSI "${BASE}/latest" 2>/dev/null | tr -d '\r' | grep -i '^location:' | head -n 1 || true)"
  [ -n "${location}" ] || die "could not resolve the latest release from ${BASE}/latest (network failure?)"
  tag="${location##*/tag/}"
  VERSION="${tag#v}"
fi
[ -n "${VERSION}" ] || die "empty version resolved; pass a version explicitly, e.g. install.sh 0.2.0"

preferred_asset="boop-${VERSION}-${OS}-${ARCH}"
legacy_asset="boop-${OS}-${ARCH}"
TAG="v${VERSION}"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "${tmp_dir}"' EXIT

download() {
  # download <url> <dest>; returns non-zero on any failure (incl. HTTP 404)
  curl -fsSL "$1" -o "$2"
}

# --- download binary (versioned name, legacy fallback) ----------------------
resolved_asset=""
if download "${BASE}/download/${TAG}/${preferred_asset}" "${tmp_dir}/${preferred_asset}"; then
  resolved_asset="${preferred_asset}"
elif download "${BASE}/download/${TAG}/${legacy_asset}" "${tmp_dir}/${legacy_asset}"; then
  # Pre-versioned-naming releases (e.g. v0.2.0) used bare names.
  resolved_asset="${legacy_asset}"
  echo "install.sh: ${preferred_asset} not found; using legacy asset name ${legacy_asset}"
else
  die "download failed for both ${preferred_asset} and ${legacy_asset} from release ${TAG} (network failure, or no ${OS}-${ARCH} build for v${VERSION})"
fi

# --- verify checksum when a sums file exists --------------------------------
# A 404 means a genuinely old release with no sums file (warn and
# continue). Any other failure — network error, 5xx, redirect loop —
# aborts: never degrade to an unverified install on a transient error.
# -L is load-bearing: GitHub serves release assets via a 302 to
# signed blob storage, so without it %{http_code} reads the
# redirect (302), not the final 200/404 this switch expects.
sums_http_code="$(curl -sSL -o "${tmp_dir}/boop_sha256sums.txt" -w '%{http_code}' "${BASE}/download/${TAG}/boop_sha256sums.txt")" \
  || die "failed to fetch boop_sha256sums.txt from release ${TAG} (network failure); refusing to install"
case "${sums_http_code}" in
  200)
    grep " ${resolved_asset}$" "${tmp_dir}/boop_sha256sums.txt" > "${tmp_dir}/expected.txt" || die "boop_sha256sums.txt has no entry for ${resolved_asset}; refusing to install"
    if command -v sha256sum >/dev/null 2>&1; then
      sum_cmd="sha256sum"
    elif command -v shasum >/dev/null 2>&1; then
      sum_cmd="shasum -a 256"
    else
      die "found boop_sha256sums.txt but neither sha256sum nor shasum is available to verify it; refusing to install"
    fi
    # shellcheck disable=SC2086 # sum_cmd is intentionally word-split ("sha256sum" or "shasum -a 256").
    (cd "${tmp_dir}" && ${sum_cmd} -c "${tmp_dir}/expected.txt" >/dev/null) || die "SHA-256 mismatch for ${resolved_asset}; refusing to install"
    echo "install.sh: checksum verified for ${resolved_asset}"
    ;;
  404)
    echo "install.sh: warning: no boop_sha256sums.txt on release ${TAG}; installing without checksum verification (older release)" >&2
    ;;
  *)
    die "unexpected HTTP ${sums_http_code} fetching boop_sha256sums.txt from release ${TAG}; refusing to install"
    ;;
esac

# --- install -----------------------------------------------------------------
install_dir="${HOME}/.local/bin"
mkdir -p "${install_dir}"
install -m 0755 "${tmp_dir}/${resolved_asset}" "${install_dir}/boop"
chmod +x "${install_dir}/boop"

echo "install.sh: installed boop $("${install_dir}/boop" --version) to ${install_dir}/boop"
case ":${PATH}:" in
  *":${install_dir}:"*) ;;
  *) echo "install.sh: note: ${install_dir} is not on your PATH; add it, e.g. export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
esac

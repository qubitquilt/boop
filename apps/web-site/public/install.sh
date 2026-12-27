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

ASSET="boop-${VERSION}-${OS}-${ARCH}"
LEGACY_ASSET="boop-${OS}-${ARCH}"
TAG="v${VERSION}"

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

download() {
  # download <url> <dest>; returns non-zero on any failure (incl. HTTP 404)
  curl -fsSL "$1" -o "$2"
}

# --- download binary (versioned name, legacy fallback) ----------------------
asset_name=""
if download "${BASE}/download/${TAG}/${ASSET}" "${tmp}/${ASSET}"; then
  asset_name="${ASSET}"
elif download "${BASE}/download/${TAG}/${LEGACY_ASSET}" "${tmp}/${LEGACY_ASSET}"; then
  # Pre-versioned-naming releases (e.g. v0.2.0) used bare names.
  asset_name="${LEGACY_ASSET}"
  echo "install.sh: ${ASSET} not found; using legacy asset name ${LEGACY_ASSET}"
else
  die "download failed for both ${ASSET} and ${LEGACY_ASSET} from release ${TAG} (network failure, or no ${OS}-${ARCH} build for v${VERSION})"
fi

# --- verify checksum when a sums file exists --------------------------------
if download "${BASE}/download/${TAG}/boop_sha256sums.txt" "${tmp}/boop_sha256sums.txt"; then
  grep " ${asset_name}$" "${tmp}/boop_sha256sums.txt" > "${tmp}/expected.txt" || die "boop_sha256sums.txt has no entry for ${asset_name}; refusing to install"
  if command -v sha256sum >/dev/null 2>&1; then
    sum_cmd="sha256sum"
  elif command -v shasum >/dev/null 2>&1; then
    sum_cmd="shasum -a 256"
  else
    die "found boop_sha256sums.txt but neither sha256sum nor shasum is available to verify it; refusing to install"
  fi
  (cd "${tmp}" && ${sum_cmd} -c "${tmp}/expected.txt" >/dev/null) || die "SHA-256 mismatch for ${asset_name}; refusing to install"
  echo "install.sh: checksum verified for ${asset_name}"
else
  echo "install.sh: warning: no boop_sha256sums.txt on release ${TAG}; installing without checksum verification (older release)" >&2
fi

# --- install -----------------------------------------------------------------
install_dir="${HOME}/.local/bin"
mkdir -p "${install_dir}"
install -m 0755 "${tmp}/${asset_name}" "${install_dir}/boop"
chmod +x "${install_dir}/boop"

echo "install.sh: installed boop $("${install_dir}/boop" --version) to ${install_dir}/boop"
case ":${PATH}:" in
  *":${install_dir}:"*) ;;
  *) echo "install.sh: note: ${install_dir} is not on your PATH; add it, e.g. export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
esac

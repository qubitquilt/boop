#!/usr/bin/env bash
#
# Build the bench payload the Harbor agent uploads into the frozen
# ReviewBench sandbox (benchmark/harbor/README.md, BOOP-461).
#
# The sandbox's image is ReviewBench's frozen node:22-bookworm-slim with
# the repo checked out at HEAD -- it has no bun, no runner runtime, no
# skill catalog, and no OpenRouter client. Downloading those from inside
# the sandbox is impossible by construction (the allowlist only covers
# the model provider), so this scriptlet assembles everything the
# adapter needs on the host and packs it into one tarball the agent
# uploads per trial:
#
#   staging/
#     bin/node           node v26 x86_64 (the production runtime node, pinned
#                        to apps/runner/Dockerfile's NODE_VERSION + SHA)
#     sandbox-provision.sh  the sandbox-side setup the agent execs after extraction
#     bin/rtk            rtk v<RTK_VERSION> x86_64 (the QUB-85 read path;
#                        a musl build, so it runs on the bookworm sandbox)
#     lib/libatomic.so.1 Debian bookworm's libatomic1 -- the sandbox's node 22
#                        does not ship it and node 26 needs it (apps/runner/
#                        Dockerfile installs the same package)
#     dist/              the compiled bench adapter (bun x tsc)
#     node_modules/      production deps only (the adapter's import tree)
#     package.json       "type": "module" + the dependency manifest
#     skills/            the skill catalog from apps/k8s/base/runner-config
#     rtk-config/        the rtk config.toml + filters.toml the image bakes
#
# CodeGraph and the BOOP-9 toolchains are deliberately NOT in the
# payload: codegraph alone is ~280 MB (its own bundled Node), which
# would make the per-trial upload dominate the run, and the review
# pipeline degrades gracefully without either (missing codegraph skips
# the structural lens; missing interpreters fail the tool call, not the
# review). README.md records this fidelity gap beside the bench image.
#
# The payload build is x86-64 work for an x86-64-only sandbox. It runs
# on any amd64 host with bun (the compile) and the download pins; on an
# arm64 host it still builds the tarball, but the payload cannot be
# smoke-tested there (the x86_64 binaries SIGILL under emulation) --
# BOOP-462 records that constraint. harbor:payload:check verifies a
# payload without running it.
#
# Usage: benchmark/harbor/build-payload.sh [--force]
# Output: benchmark/harbor/payload/payload.tar.gz (+ payload/manifest.json)
#
# Prerequisites: bun, curl, tar, sha256sum.

set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
runner_dir="$root/apps/runner"
payload_dir="$root/benchmark/harbor/payload"
staging="$payload_dir/staging"
downloads="$payload_dir/downloads"
out="$payload_dir/payload.tar.gz"
manifest="$payload_dir/manifest.json"

force=0
if [ "${1:-}" = "--force" ]; then force=1; fi

# --- pins (keep in lockstep with apps/runner/Dockerfile) -----------------------
# Node and rtk are parsed from the Dockerfile's ARG defaults so a runtime
# bump in the image cannot drift from the payload. libatomic1 is the
# Debian bookworm gcc-12 build; the Dockerfile installs the same package
# name on ubuntu:24.04 (gcc-14), but the sandbox base is bookworm, so the
# payload carries the bookworm build.
node_version="$(sed -n 's/^ARG NODE_VERSION=//p' "$runner_dir/Dockerfile")"
node_sha="$(sed -n 's/^ARG NODE_SHA256_AMD64=//p' "$runner_dir/Dockerfile")"
rtk_version="$(sed -n 's/^ARG RTK_VERSION=//p' "$runner_dir/Dockerfile")"
rtk_sha="$(sed -n 's/^ARG RTK_SHA256_AMD64=//p' "$runner_dir/Dockerfile")"
libatomic_url="http://deb.debian.org/debian/pool/main/g/gcc-12/libatomic1_12.2.0-14+deb12u1_amd64.deb"
libatomic_sha="fbd4e154a6b444229ea002cc209df099209c0adc09102e5fd21239a3d2b55e2d"

[ -n "$node_version" ] || { echo "node version not found in apps/runner/Dockerfile" >&2; exit 1; }
[ -n "$node_sha" ] || { echo "node sha not found in apps/runner/Dockerfile" >&2; exit 1; }
[ -n "$rtk_version" ] || { echo "rtk version not found in apps/runner/Dockerfile" >&2; exit 1; }
[ -n "$rtk_sha" ] || { echo "rtk sha not found in apps/runner/Dockerfile" >&2; exit 1; }

node_url="https://nodejs.org/dist/v${node_version}/node-v${node_version}-linux-x64.tar.xz"
rtk_url="https://github.com/rtk-ai/rtk/releases/download/v${rtk_version}/rtk-x86_64-unknown-linux-musl.tar.gz"

for dep in curl tar sha256sum bun; do
  command -v "$dep" >/dev/null 2>&1 || {
    echo "missing prerequisite: $dep (see README.md)" >&2
    exit 1
  }
done

# node's tarballs are .tar.xz; xz-utils is the usual decompressor and is
# absent on some minimal hosts, so a python3 (stdlib lzma) fallback keeps
# the build working there too.
decompress_xz() {
  if command -v xz >/dev/null 2>&1; then
    xz -dc "$1"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import lzma, sys
sys.stdout.buffer.write(lzma.decompress(sys.stdin.buffer.read()))' < "$1"
  else
    echo "cannot decompress $1: neither xz nor python3 available" >&2
    exit 1
  fi
}

if [ "$force" = 0 ] && [ -f "$out" ] && [ -f "$manifest" ]; then
  echo "payload exists: $out (delete it or pass --force to rebuild)"
  exit 0
fi

echo "== payload pins"
echo "   node v${node_version} (sha256 ${node_sha:0:12}...)"
echo "   rtk v${rtk_version}"
echo "   libatomic1 bookworm gcc-12"

# --- downloads ----------------------------------------------------------------
mkdir -p "$downloads"

node_tarball="$downloads/node-v${node_version}-linux-x64.tar.xz"
if [ ! -f "$node_tarball" ]; then
  echo "== downloading node v${node_version} (x64)"
  curl -fsSLo "$node_tarball" "$node_url"
fi
echo "   sha256 node tarball"
echo "${node_sha}  $node_tarball" | sha256sum -c -

rtk_tarball="$downloads/rtk-${rtk_version}-x86_64-musl.tar.gz"
if [ ! -f "$rtk_tarball" ]; then
  echo "== downloading rtk v${rtk_version} (x86_64 musl)"
  curl -fsSLo "$rtk_tarball" "$rtk_url"
fi
echo "   sha256 rtk tarball"
echo "${rtk_sha}  $rtk_tarball" | sha256sum -c -

libatomic_deb="$downloads/libatomic1_12.2.0-14+deb12u1_amd64.deb"
if [ ! -f "$libatomic_deb" ]; then
  echo "== downloading libatomic1 (bookworm gcc-12)"
  curl -fsSLo "$libatomic_deb" "$libatomic_url"
fi
echo "   sha256 libatomic1"
echo "${libatomic_sha}  $libatomic_deb" | sha256sum -c -

# --- assemble ------------------------------------------------------------------
rm -rf "$staging"
mkdir -p "$staging/bin" "$staging/lib"

echo "== unpacking node + rtk"
mkdir -p "$staging/_node"
decompress_xz "$node_tarball" | tar -xf - -C "$staging/_node" --strip-components=1 \
  "node-v${node_version}-linux-x64/bin/node"
mv "$staging/_node/bin/node" "$staging/bin/node"
rm -rf "$staging/_node"
chmod 0755 "$staging/bin/node"

mkdir -p "$staging/_rtk"
tar -xzf "$rtk_tarball" -C "$staging/_rtk" rtk
mv "$staging/_rtk/rtk" "$staging/bin/rtk"
rm -rf "$staging/_rtk"
chmod 0755 "$staging/bin/rtk"

echo "== extracting libatomic1 from the deb"
# A .deb is an ar archive; rather than require binutils, the deb's
# data member is streamed out with bun (a guaranteed prerequisite of
# the payload build). The data member is data.tar.xz (bookworm) --
# verified below by the tar -xJf that follows.
deb_data="$staging/_libatomic.tar.xz"
bun -e '
  const fs = require("node:fs");
  const deb = fs.readFileSync(process.argv[1]);
  if (deb.slice(0, 8).toString() !== "!<arch>\n") {
    throw new Error("not an ar archive");
  }
  let off = 8;
  while (off < deb.length) {
    const header = deb.slice(off, off + 60).toString();
    const name = header.slice(0, 16).trim();
    const size = Number(header.slice(48, 58).trim());
    const data = deb.slice(off + 60, off + 60 + size);
    if (name === "data.tar.xz") {
      fs.writeFileSync(process.argv[2], data);
      process.exit(0);
    }
    off += 60 + size + (size % 2);
  }
  throw new Error("data.tar.xz member not found");
' "$libatomic_deb" "$deb_data"
mkdir -p "$staging/_libatomic"
decompress_xz "$deb_data" | tar -xf - -C "$staging/_libatomic" \
  "./usr/lib/x86_64-linux-gnu/libatomic.so.1.2.0"
mv "$staging/_libatomic/usr/lib/x86_64-linux-gnu/libatomic.so.1.2.0" \
  "$staging/lib/libatomic.so.1"
rm -rf "$staging/_libatomic" "$deb_data"
chmod 0755 "$staging/lib/libatomic.so.1"

echo "== compiling the adapter (bun x tsc)"
cd "$runner_dir"
bun install --frozen-lockfile >/dev/null
bun x tsc
[ -f dist/bench-adapter.js ] || { echo "tsc produced no dist/bench-adapter.js" >&2; exit 1; }

# The sandbox carries the production dep tree only (mirrors the bench
# image's npm prune; devDeps like typescript's arm64 binary are dead
# weight in a shared payload). The production install runs in a scratch
# package dir, NOT in the host checkout: the runner's own node_modules
# keeps its devDependencies for local development.
scratch="$(mktemp -d)"
cp "$runner_dir/package.json" "$runner_dir/bun.lock" "$scratch/"
(cd "$scratch" && bun install --production --frozen-lockfile >/dev/null)

echo "== staging the runtime tree"
mkdir -p "$staging/skills" "$staging/rtk-config"
cp -R "$runner_dir/dist" "$staging/dist"
mv "$scratch/node_modules" "$staging/node_modules"
rm -rf "$scratch"
cp "$runner_dir/package.json" "$staging/package.json"
cp -R "$root/apps/k8s/base/runner-config/skills/." "$staging/skills/"
cp -R "$runner_dir/rtk/." "$staging/rtk-config/"
cp "$root/benchmark/harbor/sandbox-provision.sh" "$staging/sandbox-provision.sh"

echo "== packing payload.tar.gz"
tar -czf "$out.tmp" -C "$staging" .
mv "$out.tmp" "$out"
rm -rf "$staging"

payload_sha="$(sha256sum "$out" | cut -d' ' -f1)"
payload_bytes="$(wc -c < "$out" | tr -d ' ')"

# --- manifest -------------------------------------------------------------------
cat > "$manifest" <<EOF
{
  "built": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "payload": {
    "path": "benchmark/harbor/payload/payload.tar.gz",
    "sha256": "$payload_sha",
    "bytes": $payload_bytes
  },
  "pins": {
    "node": { "version": "$node_version", "sha256": "$node_sha" },
    "rtk": { "version": "$rtk_version", "sha256": "$rtk_sha" },
    "libatomic1": { "sha256": "$libatomic_sha" }
  },
  "fidelity_gaps": {
    "codegraph": "excluded (~280 MB; the structural lens degrades gracefully)",
    "toolchains": "excluded (missing interpreters fail individual tool calls, not the review)"
  }
}
EOF

echo
echo "payload: $out ($payload_bytes bytes)"
echo "sha256:  $payload_sha"
echo "manifest: $manifest"

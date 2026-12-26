# BOOP-89: every FROM in this file pulls through mirror.gcr.io,
# never Docker Hub directly — the anonymous quota 429-killed two CI
# builds within seconds of each other, and the mirror serves the
# same Docker Official Images. That includes the syntax frontend
# (`docker/dockerfile` is itself a Docker Hub image, and BuildKit
# fetches it before it reads anything else in this file) and the
# tokenade stage (BOOP-106 added the CodeGraph stage bare, quietly
# reintroducing the failure mode; BOOP-158 restored the mirror). The acceptance
# grep BOOP-89 landed with the ticket:
#
#   grep -rnE '^FROM (golang|node|ubuntu|debian|postgres):|^# syntax=docker/' \
#     apps/*/Dockerfile .github/workflows/*.yaml
#
# must return nothing. If you add a stage, point it at the mirror.
# syntax=mirror.gcr.io/docker/dockerfile:1.7
# QUB-114: staged build (tokenade, node, bun, toolchains,
# build, runtime-base; BOOP-384 adds the bench and production
# entry-point stages on top of runtime-base).
# Each stage has its own cache layer; the runtime stage only carries
# the binaries it actually needs (node, tokenade, toolchain shims,
# git, ca-certificates).
#
# QUB-136: the build stage now uses bun for `bun install` and
# `bun x tsc` (faster cold start than npm + npx, ~2x on the typecheck
# step). The runtime stage still runs `node dist/index.js` — bun
# stays out of the runtime image because the production contract
# is "node 26 + the compiled JS" and a runtime that ships with bun
# on PATH is one more binary a compromised pod could abuse. The
# `npm prune --production` step stays because the dep tree
# (`@octokit/rest`, `@opencode/sdk`, `jsonwebtoken`, `zod`)
# is installed by `bun install` and lives in the same
# `node_modules/` layout that the prune step expects.
#
# BOOP-9: toolchains stage. The reviewer tool surface exposes
# `run_command`, which the LLM uses to run the PR's test suite.
# Without per-language binaries on PATH, every "run pytest" /
# "run go test" / "run mvn test" / "run cargo test" / "run bundle
# exec rspec" call fails with "command not found". The toolchains
# stage downloads the common interpreters + toolchains so a single
# reviewer image covers Python, Go, Java, and Rust repos without
# a per-repo setup image. Same download-and-verify pattern
# as the tokenade and node stages (sha256sum -c against a pinned hash,
# unpack into /opt, symlink from /opt/toolchains/bin so PATH
# resolution is symmetric across languages).
#
# BOOP-384: the `bench` target. The ReviewBench agent contract
# (review-bench/ReviewBench AGENT_CONTRACT.md) runs a reviewer
# container once per pull request on linux/amd64 with no arguments:
# the repo checked out at RB_HEAD is mounted at /work/repo, and the
# only output is one findings JSON file at RB_OUT. The bench stage
# is the production runtime plus the skill catalog baked in (the
# bench container has no ConfigMap mount) and an adapter entry
# point (`dist/bench-adapter.js`) that runs the same review
# pipeline and serializes the narrator's inline comments into that
# file instead of posting to GitHub. The amd64 toolchain pins
# below exist for the same reason: the contract's platform is
# amd64, so the toolchains stage now selects per-arch tarballs
# instead of exiting 1. The production image stays arm64-only
# (build-runner.yaml pins `platforms: linux/arm64`); BOOP-460 builds
# the separate bench target on native amd64 hardware. The bench image is built only by
# `scripts/build-bench-image.sh`, which stages the skill catalog
# into the build context (it lives under apps/k8s/, outside the
# default context).

# Tokenade stage (replaces the BOOP-106 CodeGraph stage and the QUB-85
# rtk stage). Tokenade (pi-infected/tokenade, MIT OR Apache-2.0) is a
# single static binary: `tokenade index`, `query` and `impact` build and
# read the structural index that the review's briefing and its
# code_search tool use. The release ships one static musl tarball per
# arch, so one stage covers both arches with the same shape as the
# toolchain stages: per-arch asset, per-arch sha256 ARG, a case selector
# that exits 1 on an unknown arch, `sha256sum -c`, unpack, `--version`
# smoke.
#
# The sha256 pins are the release's own `.sha256` assets for v2.0.9.
# The release manifest is also signed (manifest.json.sig) if a stronger
# check is ever wanted; the pin here is the cheaper, pinned-in-git one.
#
# rtk is gone: review file reads are plain fs reads. Prompt text is never
# transformed on the way into the model, so no compression step sits on
# that path.

# GH-945: no `ARG TARGETARCH` in this global block. The `=arm64` default
# this line used to carry made `--platform linux/amd64` still select arm64
# Node / Bun / Tokenade assets, which then could not exec on the native
# x86-64 builder (CI run 42923299830 at 23998b6a). Nothing before the
# first FROM uses TARGETARCH, so it is declared per stage below instead,
# where each `ARG TARGETARCH` reads the platform value.
ARG TOKENADE_VERSION=2.0.9
ARG TOKENADE_SHA256_ARM64=1b582e895bcd5a0d09f3fc314ad1e06941931012277671a9fadbb0e5777dcbaa
ARG TOKENADE_SHA256_AMD64=e3d63c60f590e535566783b341a5ffa6271d69c4422754e71b777de8cfbd6bd2
ARG BUN_VERSION=1.3.14
# BOOP-9: toolchain versions + sha256 pins. Same shape as the
# TOKENADE_VERSION pins above: per-arch digest, pinned URL, sha256 -c
# before unpack. Hashes are filled in by the build matrix (the
# build-runner.yaml workflow verifies the bom.json matches the
# Dockerfile; a hash mismatch fails the build).
#
# To bump any version: (1) download the new tarball, (2) record
# the sha256 in bom.json (generated by the workflow's build
# step), (3) update the ARG here. The hash values below are the
# verified pins for the initial BOOP-9 release.
#
# Python uses the python-build-standalone prebuilt (install_only
# variant) — no compile step needed. Go / Java / Rust use the
# official prebuilts. Ruby ships nothing: no maintained arm64
# prebuilt exists and the runtime image cannot compile source, so
# BOOP-161 dropped the dead source tarball; BOOP-51 wires a
# prebuilt and lands under /opt/toolchains/ruby.
ARG PYTHON_VERSION=3.12.14
ARG PYTHON_DATE=20260825
ARG PYTHON_SHA256_ARM64=70162d3fa61a7bf52a9f098ad6f46046f9813ab50e0d2b3cfeb81ee1bad78f1c
# BOOP-384: the amd64 toolchain pins. BOOP-9 landed arm64-only with
# a comment here saying amd64 was intentionally absent; the
# ReviewBench agent contract's platform is linux/amd64, so the four
# pins are filled in with the same per-arch shape and the toolchain
# RUN blocks below now case on TARGETARCH instead of exiting 1.
# Sources, taken the same way the arm64 pins were:
#   Python — python-build-standalone release-asset digest, tag
#            20260825 (cpython-3.12.14+20260825-x86_64-unknown-
#            linux-gnu-install_only.tar.gz)
#   Go     — the go.dev/dl JSON entry for go1.23.4.linux-amd64.tar.gz
#   JDK    — Temurin's published OpenJDK21U-jdk_x64_linux_hotspot_21.0.5_11.tar.gz.sha256.txt
#            (adoptium/temurin21-binaries, tag jdk-21.0.5+11)
#   Rust   — static.rust-lang.org dist/rust-1.81.0-x86_64-unknown-linux-gnu.tar.gz.sha256
# The extraction was verified by re-reading the same sources for
# the arm64 values: all four arm64 pins above matched. The amd64
# image is built on the BOOP-460 native x86-64 runner, not under QEMU.
ARG PYTHON_SHA256_AMD64=cbdd2f0cf02f941bc5c81e546f377275e322733abffe805ac29d2b7e8a58f7e3
ARG GO_VERSION=1.23.4
ARG GO_SHA256_ARM64=16e5017863a7f6071363782b1b8042eb12c6ca4f4cd71528b2123f0a1275b13e
ARG GO_SHA256_AMD64=6924efde5de86fe277676e929dc9917d466efa02fb934197bc2eba35d5680971
ARG JDK_VERSION=21.0.5
ARG JDK_SHA256_ARM64=6482639ed9fd22aa2e704cc366848b1b3e1586d2bf1213869c43e80bca58fe5c
ARG JDK_SHA256_AMD64=3c654d98404c073b8a7e66bffb27f4ae3e7ede47d13284c132d40a83144bfd8c
ARG RUST_VERSION=1.81.0
ARG RUST_SHA256_ARM64=ef4da9c1ecd56bbbb36f42793524cce3062e6a823ae22cb679a945c075c7755b
ARG RUST_SHA256_AMD64=4ca7c24e573dae2f382d8d266babfddc307155e1a0a4025f3bc11db58a6cab3e

# Stage 1: download + verify the Tokenade binary. Independent cache layer
# so an app-source change does not re-download the release.
FROM mirror.gcr.io/library/ubuntu:24.04 AS tokenade
ARG TARGETARCH
ARG TOKENADE_VERSION
ARG TOKENADE_SHA256_ARM64
ARG TOKENADE_SHA256_AMD64
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
        curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
    case "${TARGETARCH:-arm64}" in \
      arm64) TK_ARCH="aarch64-unknown-linux-musl" \
             TK_SHA="$TOKENADE_SHA256_ARM64" ;; \
      amd64) TK_ARCH="x86_64-unknown-linux-musl" \
             TK_SHA="$TOKENADE_SHA256_AMD64" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    TK_ASSET="tokenade-${TOKENADE_VERSION}-${TK_ARCH}.tar.gz"; \
    curl -fsSL "https://github.com/pi-infected/tokenade/releases/download/v${TOKENADE_VERSION}/${TK_ASSET}" \
         -o /tmp/tokenade.tar.gz; \
    echo "${TK_SHA}  /tmp/tokenade.tar.gz" | sha256sum -c -; \
    mkdir -p /out; \
    tar -xzf /tmp/tokenade.tar.gz -C /out tokenade; \
    chmod 0755 /out/tokenade; \
    /out/tokenade --version; \
    rm -f /tmp/tokenade.tar.gz

# Stage 2: install Node 26 from the official nodejs.org tarball.
# Replaces the NodeSource curl-pipe-bash + gnupg path. The tarball
# ships unstripped binaries; strip here so the runtime image does not
# carry debug symbols. binutils is only needed in this stage, so it
# does not bloat the runtime.
FROM mirror.gcr.io/library/ubuntu:24.04 AS node
ARG TARGETARCH
ARG NODE_VERSION=26.12.0
ARG NODE_SHA256_ARM64=fd6cc729fa4448c2ac27c3fca5606019ced63c65a15c152c8df03e0cbce7f4c5
ARG NODE_SHA256_AMD64=fd47865ecd6391ebb431fc815e01b9135bf83ded5cf373247e9331e196b7aded
# libatomic1: the Node 26 binary links against libatomic.so.1.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl xz-utils binutils libatomic1 \
 && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
    case "${TARGETARCH:-arm64}" in \
      arm64) NODE_ARCH="arm64"; NODE_SHA="${NODE_SHA256_ARM64}" ;; \
      amd64) NODE_ARCH="x64"; NODE_SHA="${NODE_SHA256_AMD64}" ;; \
      *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"; \
    echo "${NODE_SHA}  /tmp/node.tar.xz" | sha256sum -c -; \
    mkdir -p /opt/node; \
    tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1; \
    strip /opt/node/bin/node 2>/dev/null || true; \
    # Drop docs/man/examples/include to shrink the node payload.
    rm -rf /opt/node/share \
           /opt/node/include \
           /opt/node/lib/node_modules/npm/man \
           /opt/node/lib/node_modules/npm/docs \
           /tmp/node.tar.xz; \
    ln -sf /opt/node/bin/node /usr/local/bin/node; \
    ln -sf /opt/node/bin/npm  /usr/local/bin/npm; \
    ln -sf /opt/node/bin/npx  /usr/local/bin/npx; \
    node --version; npm --version

# Stage 2b: install bun from the official GitHub release tarball.
# Bun is dev-only (the build stage uses it for `bun install` and
# `bun x tsc`; the runtime stage does not see it). Downloaded
# via a pinned URL (the asset name encodes arch, the URL path
# encodes version) so a downgrade attack or version drift shows
# up immediately as a 404. BUN_VERSION is bumped in lockstep
# with the version the local dev loop + CI run on.
#
# The archive is verified against the release's own SHASUMS256.txt,
# the way the node stage verifies its archive: the checksum line is
# selected by the same asset name the case block picked, so the
# download and the checksum can never be about different assets.
#
# BOOP-460: the amd64 asset is the `baseline` build. The default
# x64 binary is compiled for Haswell and needs AVX2, so it dies
# with "Illegal instruction" on the older native x86-64 builder
# this bench image is built on (an i7-3720QM with AVX but no
# AVX2). The baseline build omits the AVX2 code paths and runs
# there; it is a little slower and otherwise identical. The
# arm64 asset needs no variant, since arm64 has no AVX2.
FROM mirror.gcr.io/library/ubuntu:24.04 AS bun
ARG TARGETARCH
ARG BUN_VERSION
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
    case "${TARGETARCH:-arm64}" in \
      arm64) BUN_ASSET="bun-linux-aarch64" ;; \
      amd64) BUN_ASSET="bun-linux-x64-baseline" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${BUN_ASSET}.zip" \
         -o /tmp/bun.zip; \
    curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/SHASUMS256.txt" \
         -o /tmp/SHASUMS256.txt; \
    BUN_SHA="$(grep -m1 " ${BUN_ASSET}\.zip\$" /tmp/SHASUMS256.txt | cut -d" " -f1)"; \
    test -n "${BUN_SHA}" || (echo "no checksum for ${BUN_ASSET} in the release sums" && exit 1); \
    echo "${BUN_SHA}  /tmp/bun.zip" | sha256sum -c -; \
    mkdir -p /out; \
    unzip -q /tmp/bun.zip -d /out; \
    BUN_BIN="$(find /out -name bun -type f | head -1)"; \
    test -n "${BUN_BIN}" || (echo "bun binary not found in archive" && exit 1); \
    mv "${BUN_BIN}" /out/bun; \
    chmod 0755 /out/bun; \
    /out/bun --version; \
    rm -f /tmp/bun.zip /tmp/SHASUMS256.txt

# Stage 2c: toolchains. BOOP-9. The reviewer tool surface exposes
# `run_command`, which the LLM uses to run the PR's test suite.
# Without per-language binaries on PATH, every "run pytest" /
# "go test" / "bundle exec rspec" / "mvn test" / "cargo test" call
# fails with "command not found". The toolchains stage installs
# the common interpreters + toolchains so a single reviewer image
# covers Python, Go, Java, and Rust repos without a per-repo
# setup image.
#
# Verify-then-unpack pattern matches the tokenade / node / bun stages
# above: download to /tmp/<lang>.tar.*, sha256sum -c against the
# pinned hash, then tar -x into /opt/toolchains/<lang>/. A hash
# mismatch aborts the build loudly (sha256sum -c exits non-zero);
# the build matrix's bom.json check (build-runner.yaml) catches
# a Dockerfile / bom drift on the next build.
#
# Layout: each language lands under /opt/toolchains/<lang>/ so the
# toolchains are co-located for clarity. A parallel /opt/toolchains/bin
# directory holds symlinks to the common entrypoints (python3, go,
# java, cargo, ...) so PATH only needs one entry. Per-language
# package caches go under /opt/toolchains/<lang>/cache so the
# runtime image stays read-only when the tenant PVC (BOOP-14) is
# mounted on top — the cache survives across Jobs and the runner
# never writes into it.
FROM mirror.gcr.io/library/ubuntu:24.04 AS toolchains
ARG TARGETARCH
ARG PYTHON_VERSION
ARG PYTHON_DATE
ARG PYTHON_SHA256_ARM64
ARG PYTHON_SHA256_AMD64
ARG GO_VERSION
ARG GO_SHA256_ARM64
ARG GO_SHA256_AMD64
ARG JDK_VERSION
ARG JDK_SHA256_ARM64
ARG JDK_SHA256_AMD64
ARG RUST_VERSION
ARG RUST_SHA256_ARM64
ARG RUST_SHA256_AMD64
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl xz-utils \
 && rm -rf /var/lib/apt/lists/*

# BOOP-9: the toolchain pins started arm64-only, with each RUN
# failing loudly (`exit 1`) on any other arch so a matrix change
# could never silently build a half-tooled image. BOOP-384 filled
# in the amd64 pins (the ReviewBench agent contract's platform),
# so every block below now cases on TARGETARCH: same
# verify-then-unpack on both arches, and the fall-through stays a
# hard `exit 1` for anything else. The arm64 branch keeps the
# exact asset names and pins it always had.

# Python 3.12 (install_only prebuilt from python-build-standalone).
# The standalone build ships a clean /usr/local-style layout that
# drops into /opt/toolchains/python without a configure step. The
# source distribution (Python-3.12.x.tar.xz) requires gcc + make +
# libffi + ... to compile, which would inflate the image by ~200 MB
# and add 5+ minutes to the build for a binary the runner never
# invokes directly.
RUN set -eux; \
    case "${TARGETARCH:-arm64}" in \
      arm64) PY_ARCH="aarch64"; PY_SHA="${PYTHON_SHA256_ARM64}" ;; \
      amd64) PY_ARCH="x86_64"; PY_SHA="${PYTHON_SHA256_AMD64}" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    PY_ASSET="cpython-${PYTHON_VERSION}+${PYTHON_DATE}-${PY_ARCH}-unknown-linux-gnu-install_only.tar.gz"; \
    curl -fsSL "https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_DATE}/${PY_ASSET}" \
         -o /tmp/python.tar.gz; \
    echo "${PY_SHA}  /tmp/python.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/toolchains/python; \
    tar -xzf /tmp/python.tar.gz -C /opt/toolchains/python --strip-components=1; \
    /opt/toolchains/python/bin/python3 --version; \
    rm -f /tmp/python.tar.gz

# Go 1.23 (official prebuilt from go.dev). The prebuilt ships
# /go/bin/{go,gofmt}; the tarball unpacks into /opt/toolchains/go
# with the canonical /opt/toolchains/go/bin/go path so the symlink
# is one entry, not three.
RUN set -eux; \
    case "${TARGETARCH:-arm64}" in \
      arm64) GO_ARCH="arm64"; GO_SHA="${GO_SHA256_ARM64}" ;; \
      amd64) GO_ARCH="amd64"; GO_SHA="${GO_SHA256_AMD64}" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${GO_ARCH}.tar.gz" \
         -o /tmp/go.tar.gz; \
    echo "${GO_SHA}  /tmp/go.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/toolchains/go; \
    tar -xzf /tmp/go.tar.gz -C /opt/toolchains/go --strip-components=1; \
    /opt/toolchains/go/bin/go version; \
    rm -f /tmp/go.tar.gz

# Ruby has no stage here on purpose (BOOP-161): the source tarball
# this block used to download cannot compile — the runtime image
# ships no gcc / make / -dev packages — so it was 20 MB of download
# and 60 MB of image advertising a `ruby` that did not exist.
# BOOP-51 wires a prebuilt under /opt/toolchains/ruby when it
# lands; until then `bundle exec rspec` fails with `command not
# found`, loudly, exactly as it does.

# OpenJDK 21 (Temurin prebuilt from adoptium/temurin21-binaries).
# The prebuilt ships a self-contained JDK tree; the tarball
# unpacks into /opt/toolchains/jdk with the canonical
# /opt/toolchains/jdk/bin/java path. Temurin names the amd64
# architecture `x64` in its asset names (not `amd64`).
RUN set -eux; \
    case "${TARGETARCH:-arm64}" in \
      arm64) JDK_ARCH="aarch64"; JDK_SHA="${JDK_SHA256_ARM64}" ;; \
      amd64) JDK_ARCH="x64"; JDK_SHA="${JDK_SHA256_AMD64}" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/adoptium/temurin21-binaries/releases/download/jdk-${JDK_VERSION}%2B11/OpenJDK21U-jdk_${JDK_ARCH}_linux_hotspot_${JDK_VERSION}_11.tar.gz" \
         -o /tmp/jdk.tar.gz; \
    echo "${JDK_SHA}  /tmp/jdk.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/toolchains/jdk; \
    tar -xzf /tmp/jdk.tar.gz -C /opt/toolchains/jdk --strip-components=1; \
    /opt/toolchains/jdk/bin/java --version; \
    rm -f /tmp/jdk.tar.gz

# Rust 1.81 (official prebuilt from static.rust-lang.org). The
# prebuilt ships a self-contained toolchain tree (rustc, cargo,
# rustdoc, etc.). The tarball unpacks with `rustc/`, `cargo/`,
# and `rust-std-*/` as siblings of each other (no top-level
# `bin/`); with `--strip-components=1` those land at
# `/opt/toolchains/rust/{rustc,cargo,rust-std-*,...}/`. The smoke
# check below must therefore point at the nested `rustc/bin/rustc`
# path (not `/opt/toolchains/rust/bin/rustc`) and the symlink
# block further down must follow the same layout.
RUN set -eux; \
    case "${TARGETARCH:-arm64}" in \
      arm64) RUST_ARCH="aarch64"; RUST_SHA="${RUST_SHA256_ARM64}" ;; \
      amd64) RUST_ARCH="x86_64"; RUST_SHA="${RUST_SHA256_AMD64}" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://static.rust-lang.org/dist/rust-${RUST_VERSION}-${RUST_ARCH}-unknown-linux-gnu.tar.gz" \
         -o /tmp/rust.tar.gz; \
    echo "${RUST_SHA}  /tmp/rust.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/toolchains/rust; \
    tar -xzf /tmp/rust.tar.gz -C /opt/toolchains/rust --strip-components=1; \
    /opt/toolchains/rust/rustc/bin/rustc --version; \
    /opt/toolchains/rust/cargo/bin/cargo --version; \
    rm -f /tmp/rust.tar.gz

# Symlink the per-language entrypoints into /opt/toolchains/bin so
# a single PATH entry covers every language. The symlinks do NOT
# shadow /opt/node/bin / /usr/bin — each symlink targets the
# versioned binary directly. Ruby is deliberately absent (no
# prebuilt yet — BOOP-51 lands it): a `ruby` symlink would point
# at nothing and fail at review time, so the gap stays visible
# here rather than being masked with `|| true`.
RUN set -eux; \
    mkdir -p /opt/toolchains/bin; \
    ln -sf /opt/toolchains/python/bin/python3 /opt/toolchains/bin/python3; \
    ln -sf /opt/toolchains/python/bin/pip3    /opt/toolchains/bin/pip3; \
    ln -sf /opt/toolchains/go/bin/go         /opt/toolchains/bin/go; \
    ln -sf /opt/toolchains/jdk/bin/java      /opt/toolchains/bin/java; \
    ln -sf /opt/toolchains/jdk/bin/javac     /opt/toolchains/bin/javac; \
    ln -sf /opt/toolchains/rust/cargo/bin/cargo /opt/toolchains/bin/cargo; \
    ln -sf /opt/toolchains/rust/rustc/bin/rustc /opt/toolchains/bin/rustc; \
    mkdir -p /opt/toolchains/python/cache /opt/toolchains/go/cache \
             /opt/toolchains/jdk/cache /opt/toolchains/rust/cache; \
    chmod -R 0755 /opt/toolchains; \
    /opt/toolchains/bin/python3 --version; \
    /opt/toolchains/bin/go version; \
    /opt/toolchains/bin/java --version; \
    /opt/toolchains/bin/cargo --version; \
    /opt/toolchains/bin/rustc --version

# Stage 3: bun install + tsc.
# HOME=/home/runner so the trust store lands at the path the k8s
# pod expects. Runs as `ubuntu` (uid 1000) so the trust store is
# owned by the same user the runner uses at runtime.
FROM node AS build
ARG TARGETARCH
ENV HOME=/home/runner
COPY --from=bun /out/bun /usr/local/bin/bun
WORKDIR /app
# Copy the manifest and bun.lock so `bun install` resolves the
# exact versions the repo tested against. Without the lockfile
# bun reads the manifest directly and may drift on a new caret
# patch; bun.lock is the only lockfile this package ships.
COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache,sharing=locked \
    bun install --frozen-lockfile
COPY src/ ./src/
COPY tsconfig.json ./
# QUB-136: compile TS to JS so the runtime image does not
# need the type-checker. `bun x tsc` is bun's npx equivalent
# — it finds tsc in node_modules and runs it. The compiled JS
# lands in dist/; the COPY below carries it into the runtime
# stage and the .dockerignore drops src/ to keep the image
# slim.
RUN bun x tsc
# QUB-136: strip devDependencies (typescript, @types/node,
# @types/jsonwebtoken) from the node_modules that gets COPYed
# into the runtime stage. QUB-136 dropped `tsx` from devDeps
# entirely (the dev + local-run loops now go through `bun`,
# which runs .ts natively), so the "no tsx in the image" rule
# is satisfied by construction. `npm prune --production` still
# works on a bun-installed tree because bun produces a
# `node_modules/` layout that npm understands. `--ignore-scripts`
# keeps the prune step from re-running native install scripts; the
# OpenCode host's prebuilds (@lydell/node-pty, @parcel/watcher,
# @ff-labs/fff-node) are already in place from `bun install`.
RUN npm prune --production --ignore-scripts

# Stage 4: minimal runtime. ubuntu base + git + ca-certificates + the
# stripped node tarball + the tokenade binary + the app + the toolchains.
#
# BOOP-384: the stage is NAMED (`runtime-base`) and carries no CMD —
# the two stages after it inherit everything here and each mounts its
# own entry point. The LAST stage is what a default `docker build`
# builds (and build-runner.yaml passes no `target:`), so production
# stays last and the default build is byte-for-byte what it always
# was.
FROM mirror.gcr.io/library/ubuntu:24.04 AS runtime-base
ENV DEBIAN_FRONTEND=noninteractive
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
        # BOOP-9: git-lfs is intentionally NOT installed here —
        # the runner image ships without the git-lfs binary and
        # cloneRepo tolerates that path (B-1 fix). libffi8 +
        # libssl3 + zlib1g are kept for the BOOP-51 prebuilt
        # Ruby follow-up; today they are unused weight, but the
        # follow-up ticket needs them and they are small. Ruby
        # is omitted from the bin-dir symlink list and the
        # entry-point sanity check below; a future ticket
        # (BOOP-51) can wire a prebuilt Ruby (the chruby /
        # omnibus style prebuilts are 200+ MB; see BOOP-51 /
        # CVE-scan follow-ups). libatomic1 + libstdc++6 are the
        # Node 26 runtime deps (Node 22 did not need libatomic).
        ca-certificates git libffi8 libssl3 zlib1g libatomic1 libstdc++6 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node  /opt/node /opt/node
COPY --from=tokenade /out/tokenade /usr/local/bin/tokenade
COPY --from=build /app      /app
COPY --from=toolchains /opt/toolchains /opt/toolchains

# /home/runner/.config/runner is the mount point for the
# boop-runner-config ConfigMap (skill files). The kubelet needs
# the parent dirs to exist; the leaf dir is overlaid by the
# mount at runtime, so we only chown the parts that the runner
# actually writes to (the home itself, the /work clone target).
RUN mkdir -p /home/runner/.config/runner /work \
 && chown -R ubuntu:ubuntu /home/runner /work /opt/toolchains \
 && chmod 0755 /home/runner /home/runner/.config /home/runner/.config/runner

ENV HOME=/home/runner \
    NODE_ENV=production \
    # BOOP-9: /opt/toolchains/bin is the single PATH entry
    # covering every per-language entrypoint (python3, go,
    # java, javac, cargo, rustc). /opt/node/bin stays ahead so
    # node / npm / npx resolve first; the toolchain shims
    # shadow nothing. The runtime image's `--version` checks
    # below pin the contract: every entrypoint reports its
    # pinned version, and a future bump that misses a binary
    # fails the build loudly.
    PATH="/opt/node/bin:/opt/toolchains/bin:$PATH" \
    # BOOP-9: JAVA_HOME for the JDK prebuilt. The prebuilt
    # was unpacked into /opt/toolchains/jdk so JAVA_HOME points
    # at that root. JVM-based tooling (Maven, Gradle) reads
    # JAVA_HOME to discover the JDK.
    JAVA_HOME=/opt/toolchains/jdk \
    # BOOP-156: the per-language cache homes live under the tenant
    # PVC's cache root, not in the toolchain trees. The container
    # runs ReadOnlyRootFilesystem: true and the PVC mounts only at
    # /work, so the original BOOP-9 locations
    # (/opt/toolchains/*/cache) were unwritable at runtime — the
    # first `go test` died initializing its build cache, and the
    # gap was never exercised because BOOP-9's acceptance ran
    # only --version smoke checks (which write nothing). The
    # runner's cache-prep pass (lib/cache-prep.ts) mkdirs and
    # prunes each dir per Job, capped by BOOP_CACHE_CAP_MB. The
    # legacy single-tenant path mounts a writable EmptyDir at
    # /work, so the same values work there (per-Job caches).
    # Pre-built toolchain binaries stay at /opt/toolchains/<lang>
    # — only the *caches* moved (CARGO_HOME is the crate cache,
    # not the toolchain binary dir).
    GOPATH=/work/.boop-cache/go/path \
    GOCACHE=/work/.boop-cache/go/build \
    CARGO_HOME=/work/.boop-cache/cargo \
    PIP_CACHE_HOME=/work/.boop-cache/pip \
    npm_config_cache=/work/.boop-cache/npm \
    # Tokenade: the structural index and the CLI's own state live on the
    # per-review writable volume, never the read-only image filesystem.
    # Auto-update is off: the binary is pinned by digest in this image.
    TOKENADE_NO_AUTO_UPDATE=1 \
    TOKENADE_NO_STAR_INVITE=1 \
    TOKENADE_CONFIG_DIR=/work/.tokenade \
    TOKENADE_INDEX_DB=/work/.tokenade/index.db \
    TOKENADE_SEMANTIC_DB=/work/.tokenade/semantic.db \
    TOKENADE_DEDUP_DB=/work/.tokenade/dedup.db \
    TOKENADE_FOLD_STORE_DB=/work/.tokenade/fold_store.db \
    TOKENADE_FILE_SEARCH_DB=/work/.tokenade/file_search.db \
    TOKENADE_STASH_DIR=/work/.tokenade/stash

# Run as the ubuntu default user (uid 1000) so /work and the
# home directory are writable for the runner.
USER ubuntu
WORKDIR /app

# BOOP-9: entry-point sanity. The reviewer tool surface
# (`run_command`) reaches every binary via PATH; the
# `--version` checks below pin the contract — a future bump
# that misses a binary fails the build loudly. The same list
# appears in the toolchains stage; if the two diverge, the
# runtime-side check catches the regression before the image
# reaches production.
RUN /opt/toolchains/bin/python3 --version \
 && /opt/toolchains/bin/go version \
 && /opt/toolchains/bin/java --version \
 && /opt/toolchains/bin/cargo --version \
 && /opt/toolchains/bin/rustc --version
# Tokenade: the binary runs as `ubuntu`, the runtime user, and the
# environment that keeps its state on the writable volume is in place.
RUN tokenade --version \
 && test "${TOKENADE_NO_AUTO_UPDATE}" = "1" \
 && test "${TOKENADE_INDEX_DB}" = "/work/.tokenade/index.db"

# Stage 5: the ReviewBench bench image (BOOP-384). The agent contract
# (review-bench/ReviewBench AGENT_CONTRACT.md) starts one container per
# pull request on linux/amd64, with no arguments:
#
#   -v <checkout at head>:/work/repo   -v <pr metadata>:/work/pr:ro
#   -v <output dir>:/work/out          -e RB_NWO RB_PR_NUMBER RB_BASE
#                                      -e RB_HEAD RB_AGENT RB_OUT ...
#
# and reads one findings JSON file at $RB_OUT. The stage inherits the
# whole production runtime (node, tokenade, toolchains, the
# compiled dist/) and adds exactly two things the cluster otherwise
# provides:
#
#   - the skill catalog. Production mounts the boop-runner-config
#     ConfigMap at /home/runner/.config/runner; the bench container
#     has no ConfigMap, so the catalog is baked at the same path and
#     BOOP_CONFIG_SRC is pinned to it. The catalog lives under
#     apps/k8s/ — outside this file's build context — so
#     `scripts/build-bench-image.sh` stages it into the context as
#     `.bench-skills/` first; a `--target bench` build without that
#     staging fails here with "not found", which is the honest
#     failure.
#   - the entry point. The contract runs the image with no arguments,
#     so CMD starts the adapter; it runs the same review pipeline and
#     serializes the narrator's inline comments into $RB_OUT.
#
# The contract's platform is linux/amd64 only — build it through
# scripts/build-bench-image.sh, which pins --platform; the amd64
# toolchain pins are ARG defaults in this file. BOOP-460 builds this
# target on the dedicated native x86-64 runner.
FROM runtime-base AS bench
COPY --chown=ubuntu:ubuntu .bench-skills/ /home/runner/.config/runner/skills/
ENV BOOP_CONFIG_SRC=/home/runner/.config/runner
CMD ["node", "dist/bench-adapter.js"]

# Stage 6: the production entry point — deliberately the LAST stage,
# so a default `docker build` (and build-runner.yaml, which passes no
# `target:`) produces the production image and never the bench one.
# The CMD moved here from runtime-base so the bench stage can carry
# its own; the image contents are unchanged from the pre-BOOP-384
# production image.
FROM runtime-base AS production
ARG BOOP_VERSION=dev
ARG BOOP_COMMIT=unknown
ENV BOOP_VERSION=${BOOP_VERSION} \
    BOOP_COMMIT=${BOOP_COMMIT}
CMD ["node", "dist/index.js"]

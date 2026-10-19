# BOOP-89: every FROM in this file pulls through mirror.gcr.io,
# never Docker Hub directly — the anonymous quota 429-killed two CI
# builds within seconds of each other, and the mirror serves the
# same Docker Official Images. That includes the syntax frontend
# (`docker/dockerfile` is itself a Docker Hub image, and BuildKit
# fetches it before it reads anything else in this file) and the
# codegraph stage (BOOP-106 added it bare and quietly reintroduced
# the failure mode; BOOP-158 restored the mirror). The acceptance
# grep BOOP-89 landed with the ticket:
#
#   grep -rnE '^FROM (golang|node|ubuntu|debian|postgres):|^# syntax=docker/' \
#     apps/*/Dockerfile .github/workflows/*.yaml
#
# must return nothing. If you add a stage, point it at the mirror.
# syntax=mirror.gcr.io/docker/dockerfile:1.7
# QUB-114: 5-stage build (rtk, node, bun, toolchains, build, runtime).
# Each stage has its own cache layer; the runtime stage only carries
# the binaries it actually needs (node, rtk, toolchain shims,
# git, ca-certificates).
#
# QUB-136: the build stage now uses bun for `bun install` and
# `bun x tsc` (faster cold start than npm + npx, ~2x on the typecheck
# step). The runtime stage still runs `node dist/index.js` — bun
# stays out of the runtime image because the production contract
# is "node 26 + the compiled JS" and a runtime that ships with bun
# on PATH is one more binary a compromised pod could abuse. The
# `npm prune --production` step stays because the dep tree
# (`@octokit/rest`, `@openrouter/agent`, `jsonwebtoken`, `zod`)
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
# as the rtk and node stages (sha256sum -c against a pinned hash,
# unpack into /opt, symlink from /opt/toolchains/bin so PATH
# resolution is symmetric across languages).

# BOOP-106: codegraph stage. CodeGraph (colbymchenry/codegraph, MIT)
# pre-indexes a repo into a SQLite graph of symbols, call edges and
# dependencies. BOOP-107/BOOP-88/BOOP-89/BOOP-340 all assume `codegraph` is on
# PATH; this stage is the only thing that puts it there. Same
# download-and-verify pattern as the rtk stage: per-arch asset,
# per-arch sha256 ARG, a case selector that exits 1 on an unknown
# arch, `sha256sum -c`, unpack, `--version` smoke. Both arches are
# wired (unlike the BOOP-9 toolchains, which are arm64-only)
# because the release publishes both and adding amd64 is then one
# ARG rather than a stage rewrite.
#
# Two things about the tarball drive the layout below:
#
#   1. It is NOT a single binary. Each asset unpacks to a bundle
#      of `bin/codegraph` (a short /bin/sh launcher), `node` (a
#      full Node v24 runtime, 121 MB) and `lib/` (168 MB). The
#      launcher resolves `$(dirname $0)/..` and execs
#      `$DIR/node $DIR/lib/dist/bin/codegraph.js`, so all three
#      must land as siblings at a fixed prefix. Copying just the
#      launcher to /usr/local/bin would look for /usr/local/node
#      and fail at the first call. Hence /opt/codegraph plus a
#      symlink on PATH, not a copy.
#   2. We keep the bundled Node v24 rather than pointing the
#      launcher at the runtime image's own Node 26. The bundle is
#      self-contained and the launcher execs `$DIR/node`; swapping
#      it would couple CodeGraph to the image runtime's major
#      version. `node:sqlite` is unflagged on both 24 and 26, so
#      the swap would also offer no behavioral gain.
#      Trimming the bundle (the .map/.d.ts are ~9 MB, the viewer
#      ~2.5 MB) is a possible follow-up, but the win is small against 283 MB
#      and the risk of dropping a file the CLI lazily requires is
#      not. Ship it intact; revisit if the size becomes a problem.
#
# sha256 pins below are the release-published digests for v1.6.2
# (2026-10-03), taken from the GitHub release asset digests and
# cross-checked against the SHA256SUMS asset. Both bundles carry
# signed SLSA v1.0 L2 build attestations, so the pin is
# independently checkable:
#
#   gh attestation verify codegraph-linux-arm64.tar.gz \
#     -R colbymchenry/codegraph

ARG TARGETARCH=arm64
ARG RTK_VERSION=0.44.2
ARG RTK_SHA256_ARM64=5cd3f7fa2697faf9e5b77a10ce4e699006e02d4752d792f06550697eb4b8e8a9
ARG RTK_SHA256_AMD64=d94cc2a3e57fa534892b5235a726e7eeb7523f205a5f8f48f853bfcae7be7e33
ARG CODEGRAPH_VERSION=1.6.2
ARG CODEGRAPH_SHA256_ARM64=c8c6be292be21d00dea26bad8b28d434731cf612fb8cc475dc10f5b3038b5b64
ARG CODEGRAPH_SHA256_AMD64=ef0af416092128fb1ccc723786000b7edf4a6971fe604acd08bf966e4f37b828
ARG BUN_VERSION=1.3.14
# BOOP-9: toolchain versions + sha256 pins. Same shape as the
# RTK_VERSION pins above: per-arch digest, pinned URL, sha256 -c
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
# BOOP-9: amd64 toolchain pins are intentionally absent — the
# build-runner.yaml workflow builds linux/arm64 only (the
# Apple-silicon runner hosts a k8s arm64 cluster). When amd64
# support ships, fill in the same pin pattern as the arm64
# values and update the case statement in each toolchain's RUN
# block. Until then the toolchain case statement fails loudly
# on amd64 (the `unsupported TARGETARCH` branch exits 1).
ARG GO_VERSION=1.23.4
ARG GO_SHA256_ARM64=16e5017863a7f6071363782b1b8042eb12c6ca4f4cd71528b2123f0a1275b13e
ARG JDK_VERSION=21.0.5
ARG JDK_SHA256_ARM64=6482639ed9fd22aa2e704cc366848b1b3e1586d2bf1213869c43e80bca58fe5c
ARG RUST_VERSION=1.81.0
ARG RUST_SHA256_ARM64=ef4da9c1ecd56bbbb36f42793524cce3062e6a823ae22cb679a945c075c7755b

# Stage 1: download + verify the rtk binary. Independent cache layer
# so a Node or app-source change does not re-download the release.
FROM mirror.gcr.io/library/ubuntu:24.04 AS rtk
ARG TARGETARCH
ARG RTK_VERSION
ARG RTK_SHA256_ARM64
ARG RTK_SHA256_AMD64
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
        curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
    case "${TARGETARCH:-arm64}" in \
      arm64) RTK_ASSET="rtk-aarch64-unknown-linux-gnu.tar.gz" \
             RTK_SHA="$RTK_SHA256_ARM64" ;; \
      amd64) RTK_ASSET="rtk-x86_64-unknown-linux-musl.tar.gz" \
             RTK_SHA="$RTK_SHA256_AMD64" ;; \
      *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/rtk-ai/rtk/releases/download/v${RTK_VERSION}/${RTK_ASSET}" \
         -o /tmp/rtk.tar.gz; \
    echo "$RTK_SHA  /tmp/rtk.tar.gz" | sha256sum -c -; \
    mkdir -p /out; \
    tar -xzf /tmp/rtk.tar.gz -C /out rtk; \
    chmod 0755 /out/rtk; \
    /out/rtk --version; \
    rm -f /tmp/rtk.tar.gz

# Stage 1b: BOOP-106. Download + verify the CodeGraph bundle.
# The unpack keeps the bundle's internal shape intact (bin/,
# node, lib/ as siblings) because the launcher resolves its own
# directory at runtime — see the header comment above for why it
# must not be flattened.
# BOOP-158: mirror.gcr.io, like every other stage — see the header.
FROM mirror.gcr.io/library/ubuntu:24.04 AS codegraph
ARG TARGETARCH
ARG CODEGRAPH_VERSION
ARG CODEGRAPH_SHA256_ARM64
ARG CODEGRAPH_SHA256_AMD64
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
        curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
    case "${TARGETARCH:-arm64}" in \
      arm64) CG_ASSET="codegraph-linux-arm64.tar.gz" \
             CG_SHA="$CODEGRAPH_SHA256_ARM64" ;; \
      amd64) CG_ASSET="codegraph-linux-x64.tar.gz" \
             CG_SHA="$CODEGRAPH_SHA256_AMD64" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/colbymchenry/codegraph/releases/download/v${CODEGRAPH_VERSION}/${CG_ASSET}" \
         -o /tmp/codegraph.tar.gz; \
    echo "${CG_SHA}  /tmp/codegraph.tar.gz" | sha256sum -c -; \
    mkdir -p /out; \
    tar -xzf /tmp/codegraph.tar.gz -C /out --strip-components=1; \
    chmod 0755 /out/bin/codegraph /out/node; \
    # Smoke check: a truncated archive that still hashes wrong, or
    # a bundle whose launcher cannot find its own node, fails the
    # build here rather than on the first tenant review.
    /out/bin/codegraph --version; \
    rm -f /tmp/codegraph.tar.gz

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
      amd64) NODE_ARCH="amd64"; NODE_SHA="${NODE_SHA256_AMD64}" ;; \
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
      amd64) BUN_ASSET="bun-linux-x64" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${BUN_ASSET}.zip" \
         -o /tmp/bun.zip; \
    mkdir -p /out; \
    unzip -q /tmp/bun.zip -d /out; \
    BUN_BIN="$(find /out -name bun -type f | head -1)"; \
    test -n "${BUN_BIN}" || (echo "bun binary not found in archive" && exit 1); \
    mv "${BUN_BIN}" /out/bun; \
    chmod 0755 /out/bun; \
    /out/bun --version; \
    rm -f /tmp/bun.zip

# Stage 2c: toolchains. BOOP-9. The reviewer tool surface exposes
# `run_command`, which the LLM uses to run the PR's test suite.
# Without per-language binaries on PATH, every "run pytest" /
# "go test" / "bundle exec rspec" / "mvn test" / "cargo test" call
# fails with "command not found". The toolchains stage installs
# the common interpreters + toolchains so a single reviewer image
# covers Python, Go, Java, and Rust repos without a per-repo
# setup image.
#
# Verify-then-unpack pattern matches the rtk / node / bun stages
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
ARG GO_VERSION
ARG GO_SHA256_ARM64
ARG JDK_VERSION
ARG JDK_SHA256_ARM64
ARG RUST_VERSION
ARG RUST_SHA256_ARM64
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl xz-utils \
 && rm -rf /var/lib/apt/lists/*

# BOOP-9: arm64 only. The build-runner.yaml workflow builds
# linux/arm64 only. Each case statement below fails loudly on
# amd64 (and any other arch) so a future matrix change that
# adds amd64 fails the build until the sha256 pins are filled
# in. The fall-through is a hard `exit 1`, not a silent
# mismatch.

# Python 3.12 (install_only prebuilt from python-build-standalone).
# The standalone build ships a clean /usr/local-style layout that
# drops into /opt/toolchains/python without a configure step. The
# source distribution (Python-3.12.x.tar.xz) requires gcc + make +
# libffi + ... to compile, which would inflate the image by ~200 MB
# and add 5+ minutes to the build for a binary the runner never
# invokes directly.
RUN set -eux; \
    if [ "${TARGETARCH:-arm64}" != "arm64" ]; then \
        echo "BOOP-9: arm64-only toolchains (TARGETARCH=${TARGETARCH} not supported)" >&2; \
        exit 1; \
    fi; \
    PY_ASSET="cpython-${PYTHON_VERSION}+${PYTHON_DATE}-aarch64-unknown-linux-gnu-install_only.tar.gz"; \
    curl -fsSL "https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_DATE}/${PY_ASSET}" \
         -o /tmp/python.tar.gz; \
    echo "${PYTHON_SHA256_ARM64}  /tmp/python.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/toolchains/python; \
    tar -xzf /tmp/python.tar.gz -C /opt/toolchains/python --strip-components=1; \
    /opt/toolchains/python/bin/python3 --version; \
    rm -f /tmp/python.tar.gz

# Go 1.23 (official prebuilt from go.dev). The prebuilt ships
# /go/bin/{go,gofmt}; the tarball unpacks into /opt/toolchains/go
# with the canonical /opt/toolchains/go/bin/go path so the symlink
# is one entry, not three.
RUN set -eux; \
    if [ "${TARGETARCH:-arm64}" != "arm64" ]; then \
        echo "BOOP-9: arm64-only toolchains (TARGETARCH=${TARGETARCH} not supported)" >&2; \
        exit 1; \
    fi; \
    curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-arm64.tar.gz" \
         -o /tmp/go.tar.gz; \
    echo "${GO_SHA256_ARM64}  /tmp/go.tar.gz" | sha256sum -c -; \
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
# /opt/toolchains/jdk/bin/java path.
RUN set -eux; \
    if [ "${TARGETARCH:-arm64}" != "arm64" ]; then \
        echo "BOOP-9: arm64-only toolchains (TARGETARCH=${TARGETARCH} not supported)" >&2; \
        exit 1; \
    fi; \
    curl -fsSL "https://github.com/adoptium/temurin21-binaries/releases/download/jdk-${JDK_VERSION}%2B11/OpenJDK21U-jdk_aarch64_linux_hotspot_${JDK_VERSION}_11.tar.gz" \
         -o /tmp/jdk.tar.gz; \
    echo "${JDK_SHA256_ARM64}  /tmp/jdk.tar.gz" | sha256sum -c -; \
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
    if [ "${TARGETARCH:-arm64}" != "arm64" ]; then \
        echo "BOOP-9: arm64-only toolchains (TARGETARCH=${TARGETARCH} not supported)" >&2; \
        exit 1; \
    fi; \
    curl -fsSL "https://static.rust-lang.org/dist/rust-${RUST_VERSION}-aarch64-unknown-linux-gnu.tar.gz" \
         -o /tmp/rust.tar.gz; \
    echo "${RUST_SHA256_ARM64}  /tmp/rust.tar.gz" | sha256sum -c -; \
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

# Stage 3: bun install + tsc + trust the rtk filter bundle.
# HOME=/home/runner so the trust store lands at the path the k8s
# pod expects. Runs as `ubuntu` (uid 1000) so the trust store is
# owned by the same user the runner uses at runtime.
FROM node AS build
ARG TARGETARCH
ENV HOME=/home/runner
COPY --from=rtk /out/rtk /usr/local/bin/rtk
COPY --from=bun /out/bun /usr/local/bin/bun
WORKDIR /app
# Copy both manifest and lockfile so `bun install` resolves the
# exact versions the repo tested against. Without the lockfile
# bun reads the manifest directly and may drift on a new caret
# patch. (npm ci refuses without a lockfile; bun install tolerates
# the absence but the lockfile pin is the contract we ship.)
COPY package.json package-lock.json bun.lock ./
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
# skips the @openrouter/sdk postinstall (a non-blocking
# type-staleness check) so the prune step doesn't fire it a
# second time.
RUN npm prune --production --ignore-scripts
# rtk config + filter bundle (QUB-85). Baked into the image so every
# pod starts with the same rtk environment; the filter is trusted at
# build time (next RUN) so the trust store is present before the
# runner ever spawns. Pre-create /home/runner owned by ubuntu so
# the trust step (USER ubuntu) can write into ~/.local.
RUN mkdir -p /home/runner/.config/rtk \
 && chown -R ubuntu:ubuntu /home/runner
COPY --chown=ubuntu:ubuntu rtk/ /home/runner/.config/rtk/
USER ubuntu
RUN mkdir -p /home/runner/.local/share/rtk \
 && /usr/local/bin/rtk trust --yes \
 && /usr/local/bin/rtk trust --list

# Stage 4: minimal runtime. ubuntu base + git + ca-certificates + the
# stripped node tarball + the rtk binary + the app + the rtk trust
# store + the rtk config dir + the toolchains.
FROM mirror.gcr.io/library/ubuntu:24.04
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
COPY --from=rtk   /out/rtk  /usr/local/bin/rtk
# BOOP-106: the CodeGraph bundle keeps its internal shape at a
# fixed prefix; the symlink below is what puts `codegraph` on
# PATH. The launcher resolves symlinks before computing its own
# directory, so it still finds /opt/codegraph/node through the
# link.
COPY --from=codegraph /out /opt/codegraph
COPY --from=build /app      /app
COPY --from=build --chown=ubuntu:ubuntu /home/runner/.config/rtk /home/runner/.config/rtk
COPY --from=build --chown=ubuntu:ubuntu /home/runner/.local/share/rtk /home/runner/.local/share/rtk
COPY --from=toolchains /opt/toolchains /opt/toolchains

# /home/runner/.config/runner is the mount point for the
# boop-runner-config ConfigMap (skill files). The kubelet needs
# the parent dirs to exist; the leaf dir is overlaid by the
# mount at runtime, so we only chown the parts that the runner
# actually writes to (the home itself, the /work clone target,
# the rtk tee target). The trust store + rtk config dirs are
# already chowned via the COPY --chown above.
RUN mkdir -p /home/runner/.config/runner /work/rtk-tee /work \
 && chown -R ubuntu:ubuntu /home/runner /work /opt/toolchains /opt/codegraph \
 && chmod 0755 /home/runner /home/runner/.config /home/runner/.config/runner
# BOOP-106: `codegraph` on PATH. A symlink rather than a copy
# because the launcher recomputes its bundle root from its own
# location — copying the file alone would break it.
RUN ln -sf /opt/codegraph/bin/codegraph /usr/local/bin/codegraph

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
    # QUB-85: rtk is on the read path. Telemetry is killed at
    # both layers (config.toml + env) so a future config edit
    # cannot accidentally re-enable the daily ping. Tee lands
    # inside the workdir so a failed rtk call's recovery hint
    # stays in the same namespace the pod owns.
    RTK_TELEMETRY_DISABLED=1 \
    RTK_TEE_DIR=/work/rtk-tee \
    # BOOP-106: CodeGraph telemetry is ON BY DEFAULT (verified:
    # `codegraph telemetry` reports "enabled (default)"). It
    # aggregates tool/command/language counts and never code,
    # paths or symbol names — but the runner's egress policy is
    # 0.0.0.0/0:443 minus link-local, so an on-by-default
    # phone-home is reachable from a pod holding customer source.
    # Both documented off-switches are set here so neither the
    # env var alone nor a future config edit can re-enable it.
    CODEGRAPH_TELEMETRY=0 \
    DO_NOT_TRACK=1 \
    # BOOP-106: WAL valve. CodeGraph folds its write-ahead log
    # back into the main db only when the -wal file exceeds a soft
    # threshold, which by DEFAULT scales to the larger of 256 MB
    # and a quarter of the index size (capped at 2 GB). A Solo
    # tenant's PVC is 1 GiB (storageQuotaGi, onboarding.go), shared
    # with the working tree, the LFS cache and .boop-cache/ — so
    # an unbounded transient is not ours to risk. Pinning both
    # knobs makes the peak write amplification a known constant
    # instead of a function of repo size: 64 MB valve during
    # indexing, 64 MB at rest (which is also the resting default).
    # Measured: a 495-file repo indexes to a 31.5 MiB db, where
    # the default valve would still open at 256 MB. Revisit once
    # BOOP-107 reports real index sizes on a tenant PVC.
    CODEGRAPH_WAL_VALVE_MB=64 \
    CODEGRAPH_WAL_HEAL_MB=64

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
# BOOP-106: the same check for codegraph. Run as `ubuntu` (the
# runtime user) so it exercises the real PATH resolution — a
# bundle whose node is missing, unreadable or not executable by
# the runtime user fails here, not on a tenant's first review.
RUN codegraph --version \
 && test "$(echo ${CODEGRAPH_TELEMETRY})" = "0" \
 && test "${DO_NOT_TRACK}" = "1" \
 && test "${CODEGRAPH_WAL_VALVE_MB}" = "64" \
 && test "${CODEGRAPH_WAL_HEAL_MB}" = "64"

CMD ["node", "dist/index.js"]  

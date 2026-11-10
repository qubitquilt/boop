#!/usr/bin/env bash
#
# Build the ReviewBench bench image (BOOP-384).
#
# The bench target (apps/runner/Dockerfile, stage `bench`) is the
# production runtime plus the skill catalog baked in, with the
# adapter as its entry point. The agent contract's platform is
# linux/amd64 only.
#
# The skill catalog lives under apps/k8s/ — outside this Dockerfile's
# build context (apps/runner) — so this script stages it into the
# context as `.bench-skills/` first and removes it afterwards. A
# `docker build --target bench` run WITHOUT this staging fails in the
# COPY with "not found"; that is the honest failure, not a bug.
#
#   scripts/build-bench-image.sh [-t <tag>] [--push]
#
#   scripts/build-bench-image.sh
#   scripts/build-bench-image.sh -t ghcr.io/qubitquilt/boop-bench:dev --push
#
# NEEDS: docker buildx with an amd64-capable builder. On an arm64 host
# (every builder this repo runs today — see BOOP-410) the build
# reaches the bun/toolchain stages under amd64 emulation, where bun's
# x86_64 binary SIGILLs under QEMU; the image therefore cannot be
# produced end to end until the amd64 build host exists (BOOP-410).
# The toolchain pins it needs are ARG defaults in the Dockerfile.
set -euo pipefail

usage() { sed -n '3,26p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

tag="ghcr.io/qubitquilt/boop-bench:dev"
push=0
while [ $# -gt 0 ]; do
  case "$1" in
    -t|--tag) [ $# -ge 2 ] || usage; tag="$2"; shift 2 ;;
    --push) push=1; shift ;;
    -h|--help) usage ;;
    *) usage ;;
  esac
done

# The repo root is three levels up from this script (apps/runner/scripts).
# BOOP-462: this was `../..`, which resolves to apps/ -- one level short --
# so the skill-catalog staging looked for apps/apps/k8s/... and the build
# never got as far as the image. The script had never been run: BOOP-410's
# amd64 build host did not exist until then.
repo_root="$(cd "$(dirname "$0")/../../.." && pwd)"
context="${repo_root}/apps/runner"
staged="${context}/.bench-skills"

cleanup() { rm -rf "${staged}"; }
trap cleanup EXIT

# The catalog lives outside the build context (apps/k8s/), so it is staged
# in and removed after. Check the source first: a wrong repo_root would
# otherwise fail as a confusing "cannot stat apps/apps/k8s/...".
catalog="${repo_root}/apps/k8s/base/runner-config/skills"
if [ ! -d "${catalog}" ]; then
  echo "skill catalog not found: ${catalog}" >&2
  exit 1
fi

echo "== staging the skill catalog into the build context"
rm -rf "${staged}"
cp -R "${catalog}" "${staged}"

echo "== building ${tag} (linux/amd64, target bench)"
build_args=(buildx build --platform linux/amd64 --target bench -f "${context}/Dockerfile" -t "${tag}" "${context}")
if [ "${push}" -eq 1 ]; then
  build_args+=(--push)
else
  build_args+=(--load)
fi
docker "${build_args[@]}"

echo "== built ${tag}"

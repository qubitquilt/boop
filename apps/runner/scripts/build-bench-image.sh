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
#   scripts/build-bench-image.sh [-t <tag>] [--push] [--metadata-file <path>]
#
#   scripts/build-bench-image.sh
#   scripts/build-bench-image.sh -t ghcr.io/qubitquilt/boop-bench:dev --push
#   scripts/build-bench-image.sh --tag ghcr.io/qubitquilt/boop-bench:sha-<commit> \
#     --push --metadata-file "$RUNNER_TEMP/bench-metadata.json"
#
# NEEDS: docker buildx with an amd64-capable builder. BOOP-460 runs
# this on native x86-64 hardware so bun and the other toolchains never
# run under QEMU. The toolchain pins are ARG defaults in the Dockerfile.
set -euo pipefail

usage() { sed -n '3,26p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

tag="ghcr.io/qubitquilt/boop-bench:dev"
push=0
metadata_file=""
while [ $# -gt 0 ]; do
  case "$1" in
    -t|--tag) [ $# -ge 2 ] || usage; tag="$2"; shift 2 ;;
    --push) push=1; shift ;;
    --metadata-file) [ $# -ge 2 ] || usage; metadata_file="$2"; shift 2 ;;
    -h|--help) usage ;;
    *) usage ;;
  esac
done

repo_root="$(cd "$(dirname "$0")/../../.." && pwd)"
context="${repo_root}/apps/runner"
staged="${context}/.bench-skills"

cleanup() { rm -rf "${staged}"; }
trap cleanup EXIT

echo "== staging the skill catalog into the build context"
rm -rf "${staged}"
cp -R "${repo_root}/apps/k8s/base/runner-config/skills" "${staged}"

echo "== building ${tag} (linux/amd64, target bench)"
build_args=(buildx build --platform linux/amd64 --target bench -f "${context}/Dockerfile" -t "${tag}" "${context}")
if [ "${push}" -eq 1 ]; then
  build_args+=(--push)
else
  build_args+=(--load)
fi
if [ -n "${metadata_file}" ]; then
  build_args+=(--metadata-file "${metadata_file}")
fi
docker "${build_args[@]}"

if [ -n "${metadata_file}" ]; then
  [ -s "${metadata_file}" ] || { echo "ERROR: buildx did not write metadata to ${metadata_file}" >&2; exit 1; }
  digest="$(jq -er '."containerimage.digest" | select(test("^sha256:[0-9a-f]{64}$"))' "${metadata_file}")"
  echo "== ${tag}@${digest}"
else
  echo "== built ${tag}"
fi

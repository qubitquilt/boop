#!/usr/bin/env bash
# Verify that GHCR serves the exact digest a workflow is about to pin.
#
# The sync-image-digests workflow resolves :stable through the GitHub
# Packages API. That API describes the package record, not the bytes a
# kubelet receives. A record can exist while the registry answers
# "manifest unknown" for the digest (a deleted version, a visibility
# change, or an authorization layer in front of the registry), and the
# pin then lands as an image no pod can pull.
#
# This check reads the manifest through the registry API with
# `docker buildx imagetools inspect`, which needs no Docker daemon. For
# an image index it also reads the linux/arm64 child manifest, because
# every image this repository builds targets the arm64 nodes. A missing
# index, a missing child, a malformed answer, or a failed registry call
# fails closed.
#
# Usage:
#
#   .github/scripts/verify-image-digest.sh <image> <sha256:digest>
#
# The caller must authenticate to ghcr.io first (docker/login-action).
# The check proves the registry serves the digest to that identity. It
# does not prove the cluster's imagePullSecret can read it.
set -euo pipefail

image="${1:-}"
digest="${2:-}"

if [ -z "${image}" ] || [ -z "${digest}" ]; then
  echo "usage: $0 <image> <sha256:digest>" >&2
  exit 2
fi

if ! [[ "${digest}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::refusing to verify a malformed digest: ${digest}" >&2
  exit 2
fi

ref="${image}@${digest}"
workdir="$(mktemp -d)"
trap 'rm -rf "${workdir}"' EXIT

if ! docker buildx imagetools inspect "${ref}" --raw > "${workdir}/manifest.json"; then
  echo "::error::GHCR does not serve ${ref}" >&2
  exit 1
fi

if ! jq -e . "${workdir}/manifest.json" > /dev/null 2>&1; then
  echo "::error::GHCR returned a non-JSON manifest for ${ref}" >&2
  exit 1
fi

media_type="$(jq -r '.mediaType // empty' "${workdir}/manifest.json")"
case "${media_type}" in
  application/vnd.oci.image.index.v1+json | application/vnd.docker.distribution.manifest.list.v2+json)
    arm64_digest="$(
      jq -r '[.manifests[]? | select(.platform.os == "linux" and .platform.architecture == "arm64") | .digest] | first // empty' \
        "${workdir}/manifest.json"
    )"
    if [ -z "${arm64_digest}" ]; then
      echo "::error::${ref} has no linux/arm64 manifest" >&2
      exit 1
    fi
    if ! docker buildx imagetools inspect "${image}@${arm64_digest}" > /dev/null; then
      echo "::error::GHCR lists linux/arm64 manifest ${arm64_digest} for ${ref} but does not serve it" >&2
      exit 1
    fi
    echo "verified ${ref} (linux/arm64 manifest ${arm64_digest})"
    ;;
  application/vnd.oci.image.manifest.v1+json | application/vnd.docker.distribution.manifest.v2+json)
    # A single-platform manifest has no child to read. The digest is
    # served, which is what this check can prove without pulling the
    # config blob.
    echo "verified ${ref} (single manifest)"
    ;;
  *)
    echo "::error::${ref} returned unsupported media type '${media_type}'" >&2
    exit 1
    ;;
esac

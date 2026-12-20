#!/usr/bin/env bash
# Create a GitHub-signed commit for sync-image-digests via GraphQL.
#
# Local `git commit && git push` produces unsigned commits that are
# blocked by main-hardening (`required_signatures` and unattributed
# change rules). GitHub's `createCommitOnBranch` mutation creates and
# signs the commit server-side.
#
# Usage:
#
#   .github/scripts/commit-digest-sync.sh <repo> <branch> <head_oid> <is_update> <headline> <file...>
#
# Requires GH_TOKEN in the environment and `gh` + `jq` on PATH.
set -euo pipefail

repo="${1:-}"
branch="${2:-}"
head_oid="${3:-}"
is_update="${4:-}"
headline="${5:-}"
shift 5 || true

if [ -z "${repo}" ] || [ -z "${branch}" ] || [ -z "${head_oid}" ] || [ -z "${is_update}" ] || [ -z "${headline}" ] || [ "$#" -lt 1 ]; then
  echo "usage: $0 <repo> <branch> <head_oid> <is_update> <headline> <file...>" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=.github/scripts/gh-with-retry.sh disable=SC1091
source "${SCRIPT_DIR}/gh-with-retry.sh"

if [ "${is_update}" = "false" ]; then
  gh_with_retry gh api -X POST "repos/${repo}/git/refs" \
    -f ref="refs/heads/${branch}" \
    -f sha="${head_oid}" > /dev/null
fi

additions="[]"
for file in "$@"; do
  b64="$(base64 < "${file}" | tr -d '\n')"
  additions="$(
    jq -n \
      --argjson arr "${additions}" \
      --arg path "${file}" \
      --arg contents "${b64}" \
      '$arr + [{ path: $path, contents: $contents }]'
  )"
done

payload="$(mktemp)"
trap 'rm -f "${payload}"' EXIT

jq -n \
  --arg repo "${repo}" \
  --arg branch "${branch}" \
  --arg oid "${head_oid}" \
  --arg headline "${headline}" \
  --argjson additions "${additions}" \
  '{
    query: "mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid url } } }",
    variables: {
      input: {
        branch: {
          repositoryNameWithOwner: $repo,
          branchName: $branch
        },
        expectedHeadOid: $oid,
        message: {
          headline: $headline
        },
        fileChanges: {
          additions: $additions
        }
      }
    }
  }' > "${payload}"

resp="$(gh_with_retry gh api graphql --input "${payload}")"

err_msg="$(printf '%s' "${resp}" | jq -r '.errors[0].message // empty')"
if [ -n "${err_msg}" ]; then
  echo "::error::createCommitOnBranch failed for ${branch}: ${err_msg}" >&2
  exit 1
fi

commit_oid="$(printf '%s' "${resp}" | jq -r '.data.createCommitOnBranch.commit.oid // empty')"
if [ -z "${commit_oid}" ]; then
  echo "::error::createCommitOnBranch did not return a commit OID for ${branch}" >&2
  exit 1
fi

echo "Created signed commit ${commit_oid} on ${branch}."

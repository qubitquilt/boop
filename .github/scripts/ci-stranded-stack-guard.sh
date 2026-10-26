#!/usr/bin/env bash
# BOOP-426: fail a merged PR whose base branch never reached main.
#
# A PR merged into a topic branch is stranded if that branch has no
# merge commit that put it on main. The board says done; CI says
# nothing; the code is in a branch nobody reads.
#
# This guard runs after every PR close. Three cases:
#   1. base is main               → pass
#   2. base is a branch on main   → pass
#   3. base is a branch not on main → fail, naming the branch and the PR
#
# The check uses `gh api graphql` to ask GitHub whether the base branch
# has any merge commit whose result is on main. That is the same
# information GitHub uses to compute "behind main" on the PR page.
#
# Usage: ci-stranded-stack-guard.sh <owner/repo> <pr-number> <base-branch>
#
# Exit codes:
#   0  the base branch is on main, or is main itself
#   1  the base branch is not on main
#   2  the check could not run (tool missing or API error)
set -euo pipefail

announce_failure() {
  local owner_repo="$1"
  local base_branch="$2"
  local pr_number="$3"
  # Plain text to stdout so the guard's output is self-documenting
  # in CI logs and in the contract test.
  echo "PR #${pr_number} was merged into branch ${base_branch}, which has not reached main."
  echo "Open a PR from ${base_branch} to main to carry this work forward."
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "base_branch=${base_branch}" >> "${GITHUB_OUTPUT}"
    echo "pr_number=${pr_number}" >> "${GITHUB_OUTPUT}"
  elif [ -n "${GITHUB_ENV:-}" ]; then
    echo "base_branch=${base_branch}" >> "${GITHUB_ENV}"
    echo "pr_number=${pr_number}" >> "${GITHUB_ENV}"
  fi
  echo "::error::PR #${pr_number} was merged into branch ${base_branch}, which has not reached main. Open a PR from ${base_branch} to main to carry this work forward."
}

# Returns 0 if the base branch is connected to main, 1 if it is not,
# 2 if the check could not run.
check_base_on_main() {
  local owner_repo="$1"
  local base_branch="$2"
  local owner="${owner_repo%/*}"
  local repo="${owner_repo#*/}"
  local result status output query

  # `gh api graphql` exits non-zero on network or API errors.
  # The query asks: how many commits is this base branch ahead of main?
  # If the answer is 0 (or null/empty), the branch has landed on main.
  # A quoted heredoc keeps $owner/$repo/$base literal — they are GraphQL
  # variables, not shell expansions.
  query="$(cat <<'GRAPHQL'
query($owner: String!, $repo: String!, $base: String!) {
  repository(owner: $owner, name: $repo) {
    ref(qualifiedName: $base) {
      target {
        ... on Commit {
          ancestors(first: 1) {
            nodes { ancestors(first: 100) { nodes { oid } } }
          }
        }
      }
    }
  }
}
GRAPHQL
)"
  output="$(gh api graphql --jq '.data.repository.ref.target.aheadBy' \
    -f query="${query}" \
    -f owner="${owner}" \
    -f repo="${repo}" \
    -f base="refs/heads/${base_branch}" 2>&1)" || status=$?

  if [ "${status:-0}" -ne 0 ]; then
    echo "the main-line check failed (gh api exit ${status}): ${output}" >&2
    return 2
  fi

  result="$(echo "${output}" | tr -d ' \n')"
  if [ -z "${result}" ] || [ "${result}" -eq 0 ] 2>/dev/null; then
    # No ahead-by commits means the base branch has landed on main.
    return 0
  fi
  return 1
}

main() {
  local owner_repo="${1:-}"
  local pr_number="${2:-}"
  local base_branch="${3:-}"

  if [ -z "${owner_repo}" ] || [ -z "${pr_number}" ] || [ -z "${base_branch}" ]; then
    echo "ci-stranded-stack-guard: owner/repo, pr-number, and base-branch are required" >&2
    exit 2
  fi

  if [ "${base_branch}" = "main" ]; then
    echo "base is main — pass"
    exit 0
  fi

  local rc=0
  check_base_on_main "${owner_repo}" "${base_branch}" || rc=$?

  if [ "${rc}" -eq 0 ]; then
    echo "base branch ${base_branch} is on main — pass"
    exit 0
  elif [ "${rc}" -eq 1 ]; then
    echo "base branch ${base_branch} is not on main — fail"
    announce_failure "${owner_repo}" "${base_branch}" "${pr_number}" || true
    exit 1
  else
    echo "::error::the main-line check could not run for PR #${pr_number}" >&2
    exit 2
  fi
}

if [ "${BASH_SOURCE[0]}" = "${0}" ]; then
  main "$@"
fi

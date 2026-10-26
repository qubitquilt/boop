#!/usr/bin/env bash
# BOOP-426: fail a merged PR whose base branch never reached main.
#
# A PR merged into a topic branch is stranded if that branch never
# reaches main: no merged PR carried it there and its commits are not
# on main. The house's squash merges mean a branch's commits stay off
# main even after it lands, so the check asks two questions and passes
# on either:
#   - was a PR from the base branch into main merged? (survives squash)
#   - are the base branch's commits already on main? (aheadBy == 0;
#     covers merge commits and fast-forwards that landed without a PR)
# A missing ref or an empty response is not a pass: with no merged PR
# vouching for it, the branch counts as stranded.
#
# This guard runs after every PR close. Three cases:
#   1. base is main               → pass
#   2. base is a branch on main   → pass
#   3. base is a branch not on main → fail, naming the branch and the PR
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

# Returns 0 if the base branch has reached main, 1 if it has not,
# 2 if the check could not run.
check_base_on_main() {
  local owner_repo="$1"
  local base_branch="$2"
  local owner="${owner_repo%/*}"
  local repo="${owner_repo#*/}"
  local status output query ahead_by merged_count

  # `gh api graphql` exits non-zero on network or API errors.
  # aheadBy counts the base branch's own commits that main lacks: the
  # ref compared to is main, so the base branch is the head of that
  # comparison. totalCount counts merged PRs from the base branch into
  # main, which is the squash-proof signal.
  # A quoted heredoc keeps $owner/$repo/$base literal — they are GraphQL
  # variables, not shell expansions.
  query="$(cat <<'GRAPHQL'
query($owner: String!, $repo: String!, $base: String!) {
  repository(owner: $owner, name: $repo) {
    ref(qualifiedName: "refs/heads/main") {
      compare(headRef: $base) { aheadBy }
    }
    pullRequests(headRefName: $base, baseRefName: "main", states: MERGED, first: 1) {
      totalCount
    }
  }
}
GRAPHQL
)"
  output="$(gh api graphql \
    --jq '.data.repository.ref.compare.aheadBy, .data.repository.pullRequests.totalCount' \
    -f query="${query}" \
    -f owner="${owner}" \
    -f repo="${repo}" \
    -f base="${base_branch}" 2>&1)" || status=$?

  if [ "${status:-0}" -ne 0 ]; then
    echo "the main-line check failed (gh api exit ${status}): ${output}" >&2
    return 2
  fi

  ahead_by="$(echo "${output}" | sed -n '1p' | tr -d ' \n')"
  merged_count="$(echo "${output}" | sed -n '2p' | tr -d ' \n')"

  # A merged PR from the base branch into main proves it landed, even
  # when a squash merge left its commits off main.
  if [ -n "${merged_count}" ] && [ "${merged_count}" != "null" ] \
    && [ "${merged_count}" -gt 0 ] 2>/dev/null; then
    return 0
  fi

  # No merged PR to vouch for it: fall back to ancestry. Zero commits
  # ahead of main means everything the branch carries is already there.
  if [ -n "${ahead_by}" ] && [ "${ahead_by}" != "null" ] \
    && [ "${ahead_by}" -eq 0 ] 2>/dev/null; then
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

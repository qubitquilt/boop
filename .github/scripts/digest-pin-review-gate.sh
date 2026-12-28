#!/usr/bin/env bash
# Code-owner gate for digest pin PRs (#1618).
#
# PR #1617 auto-merged six seconds after the @qubit-quilt-agent
# CODEOWNERS review was requested, because branch protection requires
# no approvals. The maintainer decision on #1618 holds the gate scoped
# to pin PRs: auto-merge is armed only after @qubit-quilt-agent has
# APPROVED the pin PR's current head commit. A review of an older head
# does not count, because a later sync push changes the pins under
# review; when the head is unapproved, any auto-merge an earlier
# approval armed is disarmed again.
#
# Usage:
#   digest-pin-review-gate.sh check <owner/repo> <pr-number>
#     Sync-workflow path (create and update): arm auto-merge only when
#     a qualifying approval already covers the current head; otherwise
#     warn and leave the PR open for review or a manual merge.
#   digest-pin-review-gate.sh arm <owner/repo> <pr-number> <approved-commit-sha>
#     Review-event path: arm auto-merge when the approval's commit is
#     still the PR head; a stale approval disarms and warns.
#
# Fails closed: an unreadable head SHA, a failed review lookup, or a
# failed arm/disarms exits non-zero and leaves nothing newly armed.
# A pending review is the expected held state, not a failure: it
# warns and exits 0 so the release tail stays green while the PR
# waits.
#
# Requires GH_TOKEN in the environment and `gh` + `jq` on PATH.
set -euo pipefail

CODEOWNER_LOGIN="qubit-quilt-agent"

mode="${1:-}"
repo="${2:-}"
pr="${3:-}"
approved_sha=""

usage() {
  echo "usage: $0 check <owner/repo> <pr-number>" >&2
  echo "       $0 arm <owner/repo> <pr-number> <approved-commit-sha>" >&2
}

case "${mode}" in
  check)
    [ "$#" -eq 3 ] || { usage; exit 2; }
    ;;
  arm)
    approved_sha="${4:-}"
    [ "$#" -eq 4 ] || { usage; exit 2; }
    ;;
  *)
    usage
    exit 2
    ;;
esac

if [ -z "${repo}" ] || [ -z "${pr}" ]; then
  usage
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=.github/scripts/gh-with-retry.sh disable=SC1091
source "${SCRIPT_DIR}/gh-with-retry.sh"

pr_json="$(gh_with_retry gh api "repos/${repo}/pulls/${pr}")" \
  || { echo "::error::Could not read PR #${pr} in ${repo}; auto-merge not armed." >&2; exit 1; }
head_sha="$(printf '%s' "${pr_json}" | jq -r '.head.sha // empty')"
if ! [[ "${head_sha}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::PR #${pr} head SHA '${head_sha}' is not a commit SHA; auto-merge not armed." >&2
  exit 1
fi

armed="$(gh_with_retry gh pr view "${pr}" --repo "${repo}" --json autoMergeRequest --jq '.autoMergeRequest != null')" \
  || { echo "::error::Could not read auto-merge state for PR #${pr} in ${repo}; auto-merge not armed." >&2; exit 1; }

# Disarm when an earlier approval armed auto-merge but the current
# head is unapproved (a sync push landed after that approval).
disarm_if_armed() {
  if [ "${armed}" = "true" ]; then
    if gh_with_retry gh pr merge "${pr}" --disable-auto --repo "${repo}"; then
      echo "Auto-merge disarmed for PR #${pr}: current head ${head_sha} has no qualifying approval."
    else
      echo "::error::Could not disarm auto-merge for PR #${pr}; it may merge unapproved pins." >&2
      exit 1
    fi
  fi
}

arm_auto_merge() {
  if [ "${armed}" = "true" ]; then
    echo "Auto-merge already enabled for PR #${pr}."
    return 0
  fi
  if gh_with_retry gh pr merge "${pr}" --auto --squash --repo "${repo}"; then
    echo "Auto-merge enabled for PR #${pr}."
  else
    echo "::error::Auto-merge not enabled for PR #${pr}; the approved pin PR needs a manual merge or a retry." >&2
    exit 1
  fi
}

if [ "${mode}" = "arm" ]; then
  if [ "${approved_sha}" != "${head_sha}" ]; then
    disarm_if_armed
    echo "::warning::Approval @ ${approved_sha} does not cover current head ${head_sha} of PR #${pr}; stale approval, auto-merge not armed."
    exit 0
  fi
else
  reviews_json="$(gh_with_retry gh api "repos/${repo}/pulls/${pr}/reviews" --paginate)" \
    || { echo "::error::Could not read reviews for PR #${pr} in ${repo}; auto-merge not armed." >&2; exit 1; }
  approved_count="$(printf '%s' "${reviews_json}" | jq -s --arg login "${CODEOWNER_LOGIN}" --arg sha "${head_sha}" '
    (add // []) | [.[] | select(.user.login == $login and .state == "APPROVED" and .commit_id == $sha)] | length
  ')"
  if [ "${approved_count}" = "0" ]; then
    disarm_if_armed
    echo "::warning::Digest pin PR #${pr} is not auto-merge armed: waiting for @${CODEOWNER_LOGIN} CODEOWNERS approval on ${head_sha} (#1618 gate)."
    exit 0
  fi
fi

arm_auto_merge

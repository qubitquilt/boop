#!/usr/bin/env bash
# Code-owner gate for digest pin PRs (#1618).
#
# PR #1617 auto-merged six seconds after the @qubit-quilt-agent
# CODEOWNERS review was requested, because branch protection requires
# no approvals. The maintainer decision on #1618 holds the gate scoped
# to pin PRs: auto-merge is armed only after a qualifying approver has
# APPROVED the pin PR's current head commit. Qualifying approvers are
# the @qubit-quilt-agent CODEOWNERS bot and the maintainer
# @michaelruelas: the bot never submits reviews (proven live on the
# v0.3.2 pin PR #1629, where the maintainer's approval was skipped by
# the arm workflow and the PR waited for a manual merge), so a gate
# that waits only for the bot would strand every pin PR. Every other
# approver fails closed. The approver set is a column-0 constant
# pinned by test-sync-gate.sh against sync-pin-review-arm.yaml's arm
# condition; on startup the gate also queries
# `gh api repos/<repo> --jq .owner.login` and emits a ::warning:: on
# drift or a failed/empty lookup, without swapping the resolved owner
# into APPROVER_LOGINS (for qubitquilt/boop the API owner is the
# organization, which cannot approve PRs, and replacing the maintainer
# with it would reproduce the #1629 stranding). If the maintainer
# changes, update REPO_OWNER_LOGIN and the arm workflow literal
# together.
#
# Both modes converge the PR's auto-merge state (they arm and disarm);
# neither is a read-only probe. The names say which call site feeds
# them the approval evidence:
#
# Usage:
#   digest-pin-review-gate.sh check <owner/repo> <pr-number>
#     Sync-workflow path: read the PR's reviews and arm auto-merge
#     only when a qualifying approver's latest review on the current
#     head is an approval; otherwise warn and leave the PR open for
#     review or a manual merge.
#   digest-pin-review-gate.sh arm <owner/repo> <pr-number> <approved-commit-sha> <reviewer-login>
#     Review-event path: arm auto-merge only when the approval's
#     commit is still the PR head AND the reviewer is a qualifying
#     approver. A stale or non-qualifying approval disarms and warns.
#
# Fails closed: an unreadable head SHA, a failed review lookup, or a
# failed arm/disarms exits non-zero. Every fail-closed exit first
# disarms any auto-merge an earlier approval armed, so an unknown
# review state on an armed PR can never merge an unreviewed head.
# A pending review is the expected held state, not a failure: it
# warns and exits 0 so the release tail stays green while the PR
# waits.
#
# Requires GH_TOKEN in the environment and `gh` + `jq` on PATH.
set -euo pipefail

CODEOWNER_LOGIN="qubit-quilt-agent"
# The maintainer also qualifies: he actually reviews pin PRs, while the
# CODEOWNERS bot never reviews. Column-0 constants are required by
# test-sync-gate.sh, which resolves APPROVER_LOGINS tokens and asserts
# equality with sync-pin-review-arm.yaml's arm condition.
REPO_OWNER_LOGIN="michaelruelas"
APPROVER_LOGINS=("${CODEOWNER_LOGIN}" "${REPO_OWNER_LOGIN}")
APPROVER_DISPLAY="@${CODEOWNER_LOGIN} or @${REPO_OWNER_LOGIN}"

# check_owner_drift queries the repository owner login via the GitHub
# API and warns loudly on drift, a failed lookup, or an empty answer.
# It deliberately leaves APPROVER_LOGINS/APPROVER_DISPLAY pinned: for
# qubitquilt/boop .owner.login is the owning organization, which cannot
# approve PRs, and replacing the maintainer with the org would drop
# @michaelruelas from the qualifying set (#1629 regression) and desync
# the arm workflow. Both REPO_OWNER_LOGIN and the arm workflow literal
# must be updated together when the maintainer changes.
check_owner_drift() {
  local resolved
  if ! resolved="$(gh_with_retry gh api "repos/${repo}" --jq '.owner.login // empty')"; then
    echo "::warning::Could not read owner of '${repo}' via gh api repos/${repo} --jq .owner.login; keeping configured maintainer '@${REPO_OWNER_LOGIN}' as qualifying approver. (#1673)" >&2
    return 0
  fi
  if [ -z "${resolved}" ]; then
    echo "::warning::Empty owner login from gh api repos/${repo} --jq .owner.login; keeping configured maintainer '@${REPO_OWNER_LOGIN}' as qualifying approver. (#1673)" >&2
    return 0
  fi
  if [ "$(printf '%s' "${resolved}" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "${REPO_OWNER_LOGIN}" | tr '[:upper:]' '[:lower:]')" ]; then
    echo "::warning::Resolved repo owner '@${resolved}' differs from configured maintainer '@${REPO_OWNER_LOGIN}' for '${repo}'; keeping '@${REPO_OWNER_LOGIN}' in APPROVER_LOGINS to match sync-pin-review-arm.yaml. If the maintainer changed, update REPO_OWNER_LOGIN and the arm workflow together. (#1673)" >&2
  fi
}

is_qualifying_approver() {
  local login="$1" approver login_lower approver_lower
  # GitHub logins are case-insensitive: compare lowercased so a
  # casing variant cannot silently fall back to warn + exit 0.
  login_lower="$(printf '%s' "${login}" | tr '[:upper:]' '[:lower:]')"
  for approver in "${APPROVER_LOGINS[@]}"; do
    approver_lower="$(printf '%s' "${approver}" | tr '[:upper:]' '[:lower:]')"
    if [ "${login_lower}" = "${approver_lower}" ]; then
      return 0
    fi
  done
  return 1
}

mode="${1:-}"
repo="${2:-}"
pr="${3:-}"
approved_sha=""
reviewer_login=""

usage() {
  echo "usage: $0 check <owner/repo> <pr-number>" >&2
  echo "       $0 arm <owner/repo> <pr-number> <approved-commit-sha> <reviewer-login>" >&2
}

case "${mode}" in
  check)
    [ "$#" -eq 3 ] || { usage; exit 2; }
    ;;
  arm)
    approved_sha="${4:-}"
    reviewer_login="${5:-}"
    [ "$#" -eq 5 ] || { usage; exit 2; }
    if ! [[ "${approved_sha}" =~ ^[0-9a-f]{40}$ ]]; then
      echo "::error::Approved commit SHA '${approved_sha}' is not a commit SHA." >&2
      usage
      exit 2
    fi
    if [ -z "${reviewer_login}" ]; then
      echo "::error::Reviewer login is empty." >&2
      usage
      exit 2
    fi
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

check_owner_drift

# Read the auto-merge state first: every later fail-closed exit must be
# able to disarm an auto-merge an earlier approval armed, which needs
# to know whether one is armed.
armed="$(gh_with_retry gh pr view "${pr}" --repo "${repo}" --json autoMergeRequest --jq '.autoMergeRequest != null')" \
  || { echo "::error::Could not read auto-merge state for PR #${pr} in ${repo}; auto-merge not armed." >&2; exit 1; }

head_sha=""

# Disarm when an earlier approval armed auto-merge but the current head
# is unapproved (a sync push landed after that approval), or when the
# approval state cannot be established at all (fail closed).
disarm_if_armed() {
  if [ "${armed}" = "true" ]; then
    if gh_with_retry gh pr merge "${pr}" --disable-auto --repo "${repo}"; then
      echo "Auto-merge disarmed for PR #${pr}: current head ${head_sha:-<unreadable>} has no qualifying approval."
    else
      echo "::error::Could not disarm auto-merge for PR #${pr}; it may merge unapproved pins." >&2
      exit 1
    fi
  fi
}

fail_closed() {
  local message="$1"
  disarm_if_armed
  echo "::error::${message}" >&2
  exit 1
}

pr_json="$(gh_with_retry gh api "repos/${repo}/pulls/${pr}")" \
  || fail_closed "Could not read PR #${pr} in ${repo}; auto-merge not armed."
head_sha="$(printf '%s' "${pr_json}" | jq -r '.head.sha // empty')"
if ! [[ "${head_sha}" =~ ^[0-9a-f]{40}$ ]]; then
  fail_closed "PR #${pr} head SHA '${head_sha}' is not a commit SHA; auto-merge not armed."
fi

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
  if ! is_qualifying_approver "${reviewer_login}"; then
    disarm_if_armed
    echo "::warning::Approval by @${reviewer_login} on PR #${pr} is not from a qualifying approver (${APPROVER_DISPLAY}); auto-merge not armed."
    exit 0
  fi
else
  reviews_json="$(gh_with_retry gh api "repos/${repo}/pulls/${pr}/reviews" --paginate)" \
    || fail_closed "Could not read reviews for PR #${pr} in ${repo}; auto-merge not armed."
  # Per-user store: an approval is never erased by a later
  # COMMENTED or PENDING review (they don't block merge in GitHub).
  # A CHANGES_REQUESTED review does block, so it replaces any earlier
  # state. A new APPROVED always replaces. Non-qualifying users are
  # tracked too so a qualifying user's first review (e.g.
  # CHANGES_REQUESTED) does not prevent their later APPROVED.
  approvers_json="$(printf '%s\n' "${APPROVER_LOGINS[@]}" | tr '[:upper:]' '[:lower:]' | jq -R . | jq -sc .)"
  approved_count="$(printf '%s' "${reviews_json}" | jq -s --argjson approvers "${approvers_json}" --arg sha "${head_sha}" '
    (add // [])
    | map(select(.user != null and .user.login != null))
    | reduce .[] as $r ({};
      .[$r.user.login | ascii_downcase] =
        if ($r.state == "APPROVED") then $r
        elif (($r.state == "COMMENTED" or $r.state == "PENDING") and (.[$r.user.login | ascii_downcase].state == "APPROVED")) then .[$r.user.login | ascii_downcase]
        else $r
        end
    )
    | [.[] | select(((.user.login | ascii_downcase) as $login | $approvers | index($login) != null) and .state == "APPROVED" and .commit_id == $sha)]
    | length
  ')"
  if [ "${approved_count}" = "0" ]; then
    disarm_if_armed
    echo "::warning::Digest pin PR #${pr} is not auto-merge armed: waiting for ${APPROVER_DISPLAY} approval on ${head_sha} (#1618 gate)."
    exit 0
  fi
fi

arm_auto_merge

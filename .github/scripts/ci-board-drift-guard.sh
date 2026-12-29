#!/usr/bin/env bash
# #876 (repo half): weekly report of board-to-repo drift.
#
# Four repo-side checks, all read-only against GitHub:
#   1. Remote branches whose ticket id maps to an issue that is Done.
#   2. Worktrees with uncommitted changes older than a day.
#   3. Prunable worktrees.
#   4. Merged PRs whose title or body references a ticket that is not Done.
#
# Board-side checks (Project 3 status vs branches and open/merged PRs) are
# deliberately NOT here: the maintainer has not yet settled the route for
# board read access (new secret vs committed export). This script reports
# only what the repository and the GitHub issues API can prove.
#
# A clean run exits 0 without opening or updating an issue. Any findings
# produce one report in a single issue labelled kind/drift-report: an
# existing open report issue gets its body replaced, otherwise one is
# opened. No comments are added, so repeated weeks cannot pile up noise.
#
# Usage: ci-board-drift-guard.sh [owner/repo] [git-repo-dir]
#
# Environment:
#   GH_REPO           default owner/repo (set by the workflow)
#   GH_TOKEN          read by gh
#   DRIFT_TICKET_MAP  override for docs/agents/ticket-map.md (contract tests)
#
# Exit codes:
#   0  clean or report published
#   2  a lookup or API call failed (the tree is not vouched for)
set -euo pipefail

DRIFT_LABEL="kind/drift-report"
DRIFT_ISSUE_TITLE="ci: board/repo drift report"
DRIFT_AGE_MINUTES=1440
SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TICKET_MAP="${DRIFT_TICKET_MAP:-${SCRIPT_ROOT}/docs/agents/ticket-map.md}"
# `Closes #NNN` fulfils a ticket; `Part of #NNN` is a slice PR toward an
# open parent ticket (docs/agents/pr-discipline.md), not drift.
PART_OF_PATTERN='[[:space:]]*[pP][aA][rR][tT][[:space:]]+[oO][fF][[:space:]]*:?[[:space:]]*#?([0-9]+|[bB][oO][oO][pP]-[0-9]+)'

declare -A ISSUE_STATE=()
declare -A TICKET_TO_ISSUE=()
declare -A BRANCH_KANEO_ID=()
declare -A BRANCH_ISSUE=()
declare -A UNMAPPED_KANEO_IDS=()
declare -A WORKTREE_DIRTY_BRANCH=()
declare -A WORKTREE_PRUNE_BRANCH=()
declare -A PR_ISSUE=()
declare -A PR_URL=()
declare -A PR_REF=()
work=""
RESOLVED_ISSUE=""

fatal() {
  echo "::error::ci-board-drift-guard: $1" >&2
  exit 2
}

# gh api --paginate --jq emits one JSON selection per page, so every
# catalog call returns plain lines regardless of how many pages exist.
gh_lines() {
  local endpoint="$1" jq_prog="$2" out
  out="$(gh api "${endpoint}" --paginate --jq "${jq_prog}")" \
    || fatal "gh api ${endpoint} failed"
  printf '%s\n' "${out}"
}

load_ticket_map() {
  local line kaneo_id issue_number
  [ -r "${TICKET_MAP}" ] || fatal "ticket map is not readable: ${TICKET_MAP}"
  while IFS= read -r line; do
    if [[ "${line}" =~ ^\|\ *(BOOP-[0-9]+)\ *\|\ *\[#([0-9]+)\] ]]; then
      kaneo_id="${BASH_REMATCH[1]}"
      issue_number="${BASH_REMATCH[2]}"
      TICKET_TO_ISSUE["${kaneo_id}"]="${issue_number}"
    fi
  done < "${TICKET_MAP}"
}

# The GitHub issue is the board item (Project 3). Done means the issue is
# closed or carries status:done; PRs are excluded from the /issues feed.
load_issue_states() {
  local owner_repo="$1" catalog line issue_number state labels
  catalog="$(gh_lines "repos/${owner_repo}/issues?state=all&per_page=100" \
    '.[] | select(.pull_request == null) | [.number, .state, ([.labels[].name] | join(","))] | @tsv')"
  while IFS=$'\t' read -r issue_number state labels; do
    [ -n "${issue_number}" ] || continue
    if [ "${state}" = "closed" ] || [[ ",${labels}," == *",status:done,"* ]]; then
      ISSUE_STATE["${issue_number}"]="done"
    else
      ISSUE_STATE["${issue_number}"]="open"
    fi
  done <<< "${catalog}"
}

# Resolve a legacy BOOP-<n> strictly through docs/agents/ticket-map.md;
# an unmapped legacy id is collected for the report rather than silently
# treated as issue #n. #<n> / <n> is the only direct issue-number path.
# Sets RESOLVED_ISSUE and returns 0 on a hit, 1 on a miss.
resolve_issue() {
  local ref="$1" issue_number kaneo_id
  RESOLVED_ISSUE=""
  if [[ "${ref}" =~ ^[bB][oO][oO][pP]-([0-9]+)$ ]]; then
    kaneo_id="BOOP-${BASH_REMATCH[1]}"
    if [ -z "${TICKET_TO_ISSUE[${kaneo_id}]+x}" ]; then
      UNMAPPED_KANEO_IDS["${kaneo_id}"]=1
      return 1
    fi
    issue_number="${TICKET_TO_ISSUE[${kaneo_id}]}"
  elif [[ "${ref}" =~ ^#?([0-9]+)$ ]]; then
    issue_number="${BASH_REMATCH[1]}"
  else
    return 1
  fi
  # Only refs that name a real issue in this repository count as tickets.
  if [ -n "${ISSUE_STATE[${issue_number}]+x}" ]; then
    RESOLVED_ISSUE="${issue_number}"
    return 0
  fi
  return 1
}

# Emit every BOOP-<n> and #<n> reference in the text, one per line,
# after removing `Part of #NNN` slice cues.
ticket_refs() {
  local rest="$1" token cleaned
  cleaned="$(printf '%s' "${rest}" | sed -E "s/${PART_OF_PATTERN}//gI")"
  rest="${cleaned}"
  while [[ "${rest}" =~ ([bB][oO][oO][pP]-[0-9]+) ]]; do
    token="${BASH_REMATCH[1]}"
    printf 'BOOP-%s\n' "${token##*-}"
    rest="${rest#*"${token}"}"
  done
  rest="${cleaned}"
  while [[ "${rest}" =~ \#([0-9]+) ]]; do
    printf '#%s\n' "${BASH_REMATCH[1]}"
    rest="${rest#*"${BASH_REMATCH[0]}"}"
  done
}

check_branches() {
  local owner_repo="$1" catalog branch kaneo_id issue_number
  catalog="$(gh_lines "repos/${owner_repo}/branches?per_page=100" '.[].name')"
  while IFS= read -r branch; do
    [ -n "${branch}" ] || continue
    if [[ "${branch}" =~ [bB][oO][oO][pP]-([0-9]+) ]]; then
      kaneo_id="BOOP-${BASH_REMATCH[1]}"
      if resolve_issue "${kaneo_id}"; then
        issue_number="${RESOLVED_ISSUE}"
        if [ "${ISSUE_STATE[${issue_number}]}" = "done" ]; then
          BRANCH_KANEO_ID["${branch}"]="${kaneo_id}"
          BRANCH_ISSUE["${branch}"]="${issue_number}"
        fi
      fi
    fi
  done <<< "${catalog}"
}

check_pulls() {
  local owner_repo="$1" catalog pr_number title body url text ref issue_number refs
  catalog="$(gh_lines "repos/${owner_repo}/pulls?state=closed&per_page=100" \
    '.[] | select(.merged_at != null) | [.number, .title, (.body // ""), .html_url] | @tsv')"
  while IFS=$'\t' read -r pr_number title body url; do
    [ -n "${pr_number}" ] || continue
    text="${title} ${body}"
    refs="$(ticket_refs "${text}")"
    while IFS= read -r ref; do
      [ -n "${ref}" ] || continue
      if resolve_issue "${ref}"; then
        issue_number="${RESOLVED_ISSUE}"
        if [ "${ISSUE_STATE[${issue_number}]}" != "done" ]; then
          PR_ISSUE["${pr_number}"]="${issue_number}"
          PR_URL["${pr_number}"]="${url}"
          PR_REF["${pr_number}"]="${ref}"
        fi
      fi
    done <<< "${refs}"
  done <<< "${catalog}"
}

# Parse `git worktree list --porcelain` into path<TAB>branch<TAB>prunable.
worktree_records() {
  local repo_dir="$1" porcelain
  porcelain="$(git -C "${repo_dir}" worktree list --porcelain)" \
    || fatal "git worktree list failed for ${repo_dir}"
  printf '%s\n' "${porcelain}" | awk '
    BEGIN { RS = ""; FS = "\n" }
    {
      path = ""; branch = ""; prunable = 0
      for (i = 1; i <= NF; i++) {
        if ($i ~ /^worktree /) path = substr($i, 10)
        else if ($i ~ /^branch refs\/heads\//) branch = substr($i, 19)
        else if ($i ~ /^prunable/) prunable = 1
      }
      if (path != "") print path "\t" branch "\t" prunable
    }
  '
}

# An uncommitted file that has not been touched for a day is stale work
# waiting to be committed or dropped. Only dirty existing paths are aged;
# deletions have no file mtime to read.
worktree_has_old_dirty_files() {
  local wt_path="$1" status line entry candidate
  status="$(git -C "${wt_path}" -c core.quotePath=false status --porcelain)" \
    || fatal "git status failed for worktree ${wt_path}"
  while IFS= read -r line; do
    [ -n "${line}" ] || continue
    entry="${line:3}"
    if [[ "${entry}" == *" -> "* ]]; then entry="${entry#* -> }"; fi
    entry="${entry%\"}"
    entry="${entry#\"}"
    candidate="${wt_path}/${entry}"
    if [ -e "${candidate}" ] \
      && [ -n "$(find "${candidate}" -type f -mmin +"${DRIFT_AGE_MINUTES}" -print -quit)" ]; then
      return 0
    fi
  done <<< "${status}"
  return 1
}

check_worktrees() {
  local repo_dir="$1" records path branch prunable
  records="$(worktree_records "${repo_dir}")"
  while IFS=$'\t' read -r path branch prunable; do
    [ -n "${path}" ] || continue
    if [ "${prunable}" = "1" ]; then
      WORKTREE_PRUNE_BRANCH["${path}"]="${branch}"
    elif [ -d "${path}" ] && worktree_has_old_dirty_files "${path}"; then
      WORKTREE_DIRTY_BRANCH["${path}"]="${branch}"
    fi
  done <<< "${records}"
}

# Layout only: every check stores its own data in keyed maps, so no
# delimited strings are decoded here.
render_report() {
  local owner_repo="$1" out_file="$2"
  local base="https://github.com/${owner_repo}" key branch kaneo_id issue_number pr_number url ref path
  {
    echo "# Board/repo drift report"
    echo
    echo "Weekly repository-side drift guard for \`${owner_repo}\` ($(date -u +%Y-%m-%d))."
    echo
    echo "Board-side checks (Project 3 status vs branches and PRs) await the maintainer's route decision; this report covers the four repo-side checks only."
    echo

    if [ "${#BRANCH_KANEO_ID[@]}" -gt 0 ]; then
      echo "## Remote branches for Done tickets"
      echo
      while IFS= read -r key; do
        branch="${key}"
        kaneo_id="${BRANCH_KANEO_ID[${key}]}"
        issue_number="${BRANCH_ISSUE[${key}]}"
        echo "- Branch [\`${branch}\`](${base}/tree/${branch}) names [${kaneo_id}](${base}/issues/${issue_number}), whose issue #${issue_number} is Done."
      done < <(printf '%s\n' "${!BRANCH_KANEO_ID[@]}" | sort)
      echo
    fi

    if [ "${#WORKTREE_DIRTY_BRANCH[@]}" -gt 0 ]; then
      echo "## Worktrees with uncommitted changes older than a day"
      echo
      while IFS= read -r key; do
        path="${key}"
        branch="${WORKTREE_DIRTY_BRANCH[${key}]}"
        if [ -n "${branch}" ]; then
          echo "- Worktree \`${path}\` (branch \`${branch}\`) has uncommitted changes older than 24 hours."
        else
          echo "- Worktree \`${path}\` (detached) has uncommitted changes older than 24 hours."
        fi
      done < <(printf '%s\n' "${!WORKTREE_DIRTY_BRANCH[@]}" | sort)
      echo
    fi

    if [ "${#WORKTREE_PRUNE_BRANCH[@]}" -gt 0 ]; then
      echo "## Prunable worktrees"
      echo
      while IFS= read -r key; do
        path="${key}"
        branch="${WORKTREE_PRUNE_BRANCH[${key}]}"
        if [ -n "${branch}" ]; then
          echo "- Worktree \`${path}\` (branch \`${branch}\`) is prunable; run \`git worktree prune\`."
        else
          echo "- Worktree \`${path}\` (detached) is prunable; run \`git worktree prune\`."
        fi
      done < <(printf '%s\n' "${!WORKTREE_PRUNE_BRANCH[@]}" | sort)
      echo
    fi

    if [ "${#PR_ISSUE[@]}" -gt 0 ]; then
      echo "## Merged PRs referencing tickets that are not Done"
      echo
      while IFS= read -r key; do
        pr_number="${key}"
        issue_number="${PR_ISSUE[${key}]}"
        url="${PR_URL[${key}]}"
        ref="${PR_REF[${key}]}"
        echo "- Merged PR [#${pr_number}](${url}) references ${ref} ([issue #${issue_number}](${base}/issues/${issue_number})), which is not Done."
      done < <(printf '%s\n' "${!PR_ISSUE[@]}" | sort -n)
      echo
    fi

    if [ "${#UNMAPPED_KANEO_IDS[@]}" -gt 0 ]; then
      echo "## Unmapped legacy ticket ids (not checked)"
      echo
      echo "${#UNMAPPED_KANEO_IDS[@]} legacy reference(s) are absent from \`docs/agents/ticket-map.md\` and were not checked against GitHub issues:"
      echo
      while IFS= read -r key; do
        echo "- ${key}"
      done < <(printf '%s\n' "${!UNMAPPED_KANEO_IDS[@]}" | sort)
      echo
    fi
  } > "${out_file}"
}

publish_report() {
  local owner_repo="$1" report_file="$2" existing
  existing="$(gh api "repos/${owner_repo}/issues?state=open&labels=${DRIFT_LABEL}&per_page=100" \
    --jq ".[] | select(.title == \"${DRIFT_ISSUE_TITLE}\") | .number" | head -n 1)" \
    || fatal "could not look for an existing drift issue"
  if [ -n "${existing}" ]; then
    gh api "repos/${owner_repo}/issues/${existing}" -X PATCH -F "body=@${report_file}" --silent \
      || fatal "could not update drift issue #${existing}"
    echo "updated drift issue #${existing}"
  else
    # The REST issues API creates a missing label with push access. This
    # is the only new label the guard needs; no workflow creates comments.
    gh api "repos/${owner_repo}/issues" -X POST \
      -f title="${DRIFT_ISSUE_TITLE}" -F "body=@${report_file}" \
      -f "labels[]=${DRIFT_LABEL}" --silent \
      || fatal "could not open a drift issue"
    echo "opened drift issue"
  fi
}

main() {
  local owner_repo="${1:-${GH_REPO:-}}" repo_dir="${2:-.}"
  local report
  [ -n "${owner_repo}" ] || fatal "owner/repo is required (argument or GH_REPO)"
  [ -d "${repo_dir}" ] || fatal "git repo directory does not exist: ${repo_dir}"

  work="$(mktemp -d)" || fatal "mktemp failed"
  trap '[ -z "${work}" ] || rm -rf "${work}"' EXIT
  report="${work}/report.md"

  load_ticket_map
  load_issue_states "${owner_repo}"
  check_branches "${owner_repo}"
  check_pulls "${owner_repo}"
  check_worktrees "${repo_dir}"

  if [ "${#BRANCH_KANEO_ID[@]}" -eq 0 ] \
    && [ "${#WORKTREE_DIRTY_BRANCH[@]}" -eq 0 ] \
    && [ "${#WORKTREE_PRUNE_BRANCH[@]}" -eq 0 ] \
    && [ "${#PR_ISSUE[@]}" -eq 0 ] \
    && [ "${#UNMAPPED_KANEO_IDS[@]}" -eq 0 ]; then
    echo "no board/repo drift found"
    exit 0
  fi

  render_report "${owner_repo}" "${report}"
  publish_report "${owner_repo}" "${report}"
}

main "$@"

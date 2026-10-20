#!/usr/bin/env bash
# The two CI guards over .github/workflows/**.
#
#   1. No GitHub-hosted `runs-on:` (BOOP-378). GitHub bills hosted
#      minutes and does not bill self-hosted minutes, so every hosted
#      `runs-on` is a regression.
#   2. No `branches:` filter under a `pull_request:` trigger
#      (BOOP-388). GitHub matches that filter against the pull
#      request's BASE branch, so a filter of `[main]` meant that a
#      pull request based on a topic branch — every stacked pull
#      request — never queued the workflow at all.
#
# Both scans are textual: the runner pod ships no YAML library, and
# `grep` over a fixed pattern is enough. The known blind spots are
# documented beside each scan.
#
# Usage: ci-workflow-guard.sh [workflow-dir]
#
# Exit codes:
#   0  clean
#   1  a violation was found (the violations are on stdout)
#   2  a scan could not run, so the tree is not vouched for
#
# The distinction between 1 and 2 matters: a scan that broke must
# never read as a clean tree.
#
# The script is also sourceable. The contract test sources it to
# drive one scan at a time, so a fail-closed path that the other
# scan would have masked is still exercised.
set -euo pipefail

# --- 1. GitHub-hosted runners -------------------------------------------
#
# Blind spot: `runs-on: ${{ matrix.os }}` with a hosted label in the
# matrix. This repo does not use that shape. If it ever does, extend
# this guard rather than dropping it.
scan_hosted_runners() {
  local dir="$1"
  local pattern hits status
  # `grep` exits 1 both when it found nothing and when the directory
  # is not there, so the directory is checked first. A missing or
  # unreadable directory has to read as a failure, not as a clean
  # tree.
  if [ ! -d "${dir}" ] || [ ! -r "${dir}" ]; then
    echo "the hosted-runner scan failed (${dir} is not a readable directory)" >&2
    return 2
  fi
  pattern="^[[:space:]]*runs-on:[[:space:]]*[\"']?(ubuntu|windows|macos)-(latest|[0-9])"
  status=0
  hits="$(grep -rIn --include='*.y*ml' -E "${pattern}" "${dir}")" || status=$?
  if [ "${status}" -gt 1 ]; then
    echo "the hosted-runner scan failed (exit ${status})" >&2
    return 2
  fi
  if [ -n "${hits}" ]; then
    printf '%s\n' "${hits}"
    return 1
  fi
  return 0
}

# --- 2. A branch filter under a pull_request trigger --------------------
#
# The pattern walks from each `pull_request:` key to the next key at
# the same indent level and looks for a `branches:` between them. A
# `branches:` under a `push:` trigger is not a violation: that is how
# an image stays main-only.
#
# `grep -r` is used rather than a file list so the scan covers a
# workflow in a subdirectory, and so it needs no `find` — the runner
# image is a slimmed Ubuntu that does not ship it.
scan_pull_request_branch_filter() {
  local dir="$1"
  local hits status
  status=0
  hits="$(grep -rIn --include='*.y*ml' '' "${dir}" | awk '
    {
      first = index($0, ":")
      file = substr($0, 1, first - 1)
      rest = substr($0, first + 1)
      second = index(rest, ":")
      line = substr(rest, 1, second - 1)
      text = substr(rest, second + 1)
      if (text ~ /^  pull_request:[[:space:]]*$/){ in_pr = 1; next }
      if (in_pr && text ~ /^  [a-zA-Z_-]+:/){ in_pr = 0 }
      if (in_pr && text ~ /^[[:space:]]+branches:/){ print file ":" line ": " text }
    }
  ')" || status=$?
  if [ "${status}" -ne 0 ]; then
    echo "the branch-filter scan failed (exit ${status})" >&2
    return 2
  fi
  if [ -n "${hits}" ]; then
    printf '%s\n' "${hits}"
    return 1
  fi
  return 0
}

# --- main ---------------------------------------------------------------
#
# The two scans are independent, so each one reports its own failure
# mode. A scan that could not run is exit 2, which outranks a
# violation: the tree is not vouched for either way, and the reason
# is worth the more specific one.
main() {
  local dir="${1:-.github/workflows}"
  local overall=0
  local rc hits

  rc=0
  hits="$(scan_hosted_runners "${dir}")" || rc=$?
  if [ "${rc}" -eq 1 ]; then
    while IFS= read -r hit; do
      local file="${hit%%:*}"
      local rest="${hit#*:}"
      local line="${rest%%:*}"
      echo "::error file=${file},line=${line}::GitHub-hosted runner; use boop-runner-set (BOOP-378)"
    done <<< "${hits}"
    overall=1
  elif [ "${rc}" -eq 2 ]; then
    echo "::error::the hosted-runner scan could not run; the guard cannot vouch for the workflows"
    overall=2
  fi

  rc=0
  hits="$(scan_pull_request_branch_filter "${dir}")" || rc=$?
  if [ "${rc}" -eq 1 ]; then
    while IFS= read -r hit; do
      local file="${hit%%:*}"
      local rest="${hit#*:}"
      local line="${rest%%:*}"
      echo "::error file=${file},line=${line}::a branch filter under pull_request skips stacked PRs; see BOOP-388"
    done <<< "${hits}"
    overall=1
  elif [ "${rc}" -eq 2 ]; then
    echo "::error::the branch-filter scan could not run; the guard cannot vouch for the workflows"
    overall=2
  fi

  if [ "${overall}" -eq 0 ]; then
    echo "No GitHub-hosted runners, and no branch filter under any pull_request trigger."
  fi
  exit "${overall}"
}

# The main block runs when the script is executed, not when it is
# sourced. The contract test sources the script to drive one scan at
# a time.
if [ "${BASH_SOURCE[0]}" = "${0}" ]; then
  main "$@"
fi

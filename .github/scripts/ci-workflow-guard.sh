#!/usr/bin/env bash
# The three CI guards over .github/workflows/**.
#
#   1. No GitHub-hosted `runs-on:` (BOOP-378). GitHub bills hosted
#      minutes and does not bill self-hosted minutes, so every hosted
#      `runs-on` is a regression.
#   2. No `branches:` filter under a `pull_request:` trigger
#      (BOOP-388). GitHub matches that filter against the pull
#      request's BASE branch, so a filter of `[main]` meant that a
#      pull request based on a topic branch — every stacked pull
#      request — never queued the workflow at all.
#   3. Only build-runner-bench.yaml can request the privileged AMD64
#      runner group. Only its dedicated manual workflow may target that group.
#
# The scans are textual: the runner pod ships no YAML library, and
# `grep` over fixed patterns is enough. The privileged AMD64 runner is
# exclusive to its trusted, manual/main-branch workflow. The known
# blind spots are documented beside each scan.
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
# scan would have masked is still exercised. Each scan captures the
# exit status of every command it runs itself, so its behaviour does
# not depend on the shell options it happens to inherit.
set -euo pipefail

# A directory the scans can read. `grep` exits 1 both when it found
# nothing and when the path is not there, so the path is checked
# before the scan rather than after it.
guard_dir_is_readable() {
  [ -d "$1" ] && [ -r "$1" ]
}

# Turn a `file:line:text` hit into a GitHub annotation. The matched
# text is carried in the message so the operator can see which filter
# it was, not only where it is.
annotate_hits() {
  local message="$1"
  local hits="$2"
  local hit file rest line text
  while IFS= read -r hit; do
    file="${hit%%:*}"
    rest="${hit#*:}"
    line="${rest%%:*}"
    text="${rest#*:}"
    echo "::error file=${file},line=${line}::${message} (${text})"
  done <<< "${hits}"
}

# --- 1. GitHub-hosted runners -------------------------------------------
#
# Blind spot: `runs-on: ${{ matrix.os }}` with a hosted label in the
# matrix. This repo does not use that shape. If it ever does, extend
# this guard rather than dropping it.
scan_hosted_runners() {
  local dir="$1"
  local pattern hits status
  if ! guard_dir_is_readable "${dir}"; then
    echo "the hosted-runner scan failed (${dir} is not a readable directory)" >&2
    return 2
  fi
  pattern="^[[:space:]]*runs-on:[[:space:]]*[\"']?(ubuntu|windows|macos)-(latest|[0-9])"
  status=0
  hits="$(grep -rIn --include='*.y*ml' -E "${pattern}" "${dir}")" || status=$?
  if [ "${status}" -gt 1 ]; then
    echo "the hosted-runner scan failed (grep exit ${status})" >&2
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
# The rule: the `pull_request:` trigger selects on paths only. A
# `branches:` or a `branches-ignore:` filter under it is a violation.
# GitHub matches both against the pull request's BASE branch, so
# either one can exclude the base a stacked pull request targets:
# `branches: [main]` excludes every topic branch, and
# `branches-ignore: [main]` excludes main itself. A `branches:` filter
# under a `push:` trigger is not a violation — that is how an image
# stays main-only.
#
# The scope is the `pull_request:` trigger, and that is every trigger
# in this repository that carries a base-branch filter: `pull_request`
# is the only one used, and `pull_request_target` — which GitHub also
# matches against the base branch — appears in no workflow here. A
# workflow that adopted `pull_request_target` would need this scan to
# cover it too, and the reset below would have to change with it.
#
# `grep -r` is used rather than a file list so the scan covers a
# workflow in a subdirectory, and so it needs no `find` — the runner
# image is a slimmed Ubuntu that does not ship it.
#
# The grep and the awk are two steps rather than a pipeline, so each
# one's exit status is the command's own and not the pipeline's. The
# guard's fail-closed behaviour then does not depend on `pipefail`
# being set in whatever shell runs it.
scan_pull_request_branch_filter() {
  local dir="$1"
  local list hits grep_status=0 awk_status=0 mktemp_status=0
  if ! guard_dir_is_readable "${dir}"; then
    echo "the branch-filter scan failed (${dir} is not a readable directory)" >&2
    return 2
  fi
  # `mktemp` is checked like every other command: an unchecked
  # failure would leave an empty list file, and the scan would read
  # nothing and report a clean tree over a tree it never looked at.
  list=""
  list="$(mktemp)" || mktemp_status=$?
  if [ "${mktemp_status}" -ne 0 ] || [ -z "${list}" ]; then
    echo "the branch-filter scan failed (mktemp is not available)" >&2
    return 2
  fi
  grep -rIn --include='*.y*ml' '' "${dir}" > "${list}" || grep_status=$?
  if [ "${grep_status}" -gt 1 ]; then
    rm -f "${list}"
    if [ "${grep_status}" -eq 127 ]; then
      echo "the branch-filter scan failed (grep is not available)" >&2
    else
      echo "the branch-filter scan failed (grep exit ${grep_status})" >&2
    fi
    return 2
  fi
  # The `pull_request:` anchor matches the key at two spaces with
  # anything after the colon, so a trailing comment on the key does
  # not make the block invisible. The block ends at the next key at
  # the same two-space indent; a deeper line is still inside it.
  hits="$(awk '
    {
      first = index($0, ":")
      file = substr($0, 1, first - 1)
      rest = substr($0, first + 1)
      second = index(rest, ":")
      line = substr(rest, 1, second - 1)
      text = substr(rest, second + 1)
      if (text ~ /^  pull_request:/){ in_pr = 1; next }
      if (in_pr && text ~ /^  [a-zA-Z_-]+:/){ in_pr = 0 }
      if (in_pr && text ~ /^[[:space:]]+branches(-ignore)?:/){ print file ":" line ": " text }
    }
  ' "${list}")" || awk_status=$?
  rm -f "${list}"
  if [ "${awk_status}" -ne 0 ]; then
    if [ "${awk_status}" -eq 127 ]; then
      echo "the branch-filter scan failed (awk is not available)" >&2
    else
      echo "the branch-filter scan failed (awk exit ${awk_status})" >&2
    fi
    return 2
  fi
  if [ -n "${hits}" ]; then
    printf '%s\n' "${hits}"
    return 1
  fi
  return 0
}

# A privileged DinD runner is registered for this repository. Only its
# dedicated main-branch/manual image workflow may select it; PR workflows
# must never run on the privileged runner, including pull_request_target.
#
# This is intentionally strict and textual. `runs-on` must be the exact
# scalar label in the allowed workflow; arrays, expressions, and aliases
# fail closed rather than broadening the trust boundary silently.
scan_bench_runner_isolation() {
  local dir="$1"
  local hits grep_status=0 allowed bad="" line file text
  if ! guard_dir_is_readable "${dir}"; then
    echo "the benchmark-runner scan failed (${dir} is not a readable directory)" >&2
    return 2
  fi

  allowed="${dir%/}/build-runner-bench.yaml"
  hits="$(grep -rIn --include='*.y*ml' -F 'boop-bench-amd64' "${dir}")" || grep_status=$?
  if [ "${grep_status}" -gt 1 ]; then
    echo "the benchmark-runner scan failed (grep exit ${grep_status})" >&2
    return 2
  fi

  while IFS= read -r line; do
    [ -n "${line}" ] || continue
    file="${line%%:*}"
    text="${line#*:}"
    text="${text#*:}"
    if [ "${file}" != "${allowed}" ] || ! [[ "${text}" =~ ^[[:space:]]*(group|labels):[[:space:]]*boop-bench-amd64[[:space:]]*$ ]]; then
      bad+="${line}"$'\n'
    fi
  done <<< "${hits}"

  if [ -f "${allowed}" ]; then
    local pr_hits pr_status=0 runs_on_status=0 group_status=0 labels_status=0
    pr_hits="$(grep -nE '^[[:space:]]*pull_request(_target)?:' "${allowed}")" || pr_status=$?
    if [ "${pr_status}" -gt 1 ]; then
      echo "the benchmark-runner scan failed (grep exit ${pr_status})" >&2
      return 2
    fi
    if [ -n "${pr_hits}" ]; then
      bad+="${allowed}: ${pr_hits}"$'\n'
    fi
    grep -qE '^[[:space:]]*runs-on:[[:space:]]*$' "${allowed}" || runs_on_status=$?
    grep -qE '^[[:space:]]*group:[[:space:]]*boop-bench-amd64[[:space:]]*$' "${allowed}" || group_status=$?
    grep -qE '^[[:space:]]*labels:[[:space:]]*boop-bench-amd64[[:space:]]*$' "${allowed}" || labels_status=$?
    if [ "${runs_on_status}" -gt 1 ] || [ "${group_status}" -gt 1 ] || [ "${labels_status}" -gt 1 ]; then
      echo "the benchmark-runner scan failed while validating the approved runner group" >&2
      return 2
    fi
    if [ "${runs_on_status}" -ne 0 ] || [ "${group_status}" -ne 0 ] || [ "${labels_status}" -ne 0 ]; then
      bad+="${allowed}: runs-on must map group and labels to boop-bench-amd64"$'\n'
    fi
  fi

  if [ -n "${bad}" ]; then
    printf '%s' "${bad}"
    return 1
  fi
  return 0
}

# Map a scan's exit status onto the guard's overall status. 0 is
# "nothing to say", 1 is "a violation", and anything else is "the
# scan could not run". A status the guard does not know is a failure
# to run, never a clean tree.
guard_overall_rc() {
  case "$1" in
    0) echo 0 ;;
    1) echo 1 ;;
    *) echo 2 ;;
  esac
}

# --- main ---------------------------------------------------------------
#
# The scans are independent, so each one reports its own failure
# mode. A scan that could not run is exit 2, which outranks a
# violation: the tree is not vouched for either way, and the reason
# is worth the more specific one.
main() {
  local dir="${1:-.github/workflows}"
  local overall=0
  local rc hits scan_overall

  rc=0
  hits="$(scan_hosted_runners "${dir}")" || rc=$?
  scan_overall="$(guard_overall_rc "${rc}")"
  if [ "${rc}" -eq 1 ]; then
    annotate_hits "GitHub-hosted runner; use boop-runner-set (BOOP-378)" "${hits}"
  elif [ "${rc}" -ne 0 ]; then
    echo "::error::the hosted-runner scan could not run (exit ${rc}); the guard cannot vouch for the workflows"
  fi
  if [ "${scan_overall}" -gt "${overall}" ]; then overall="${scan_overall}"; fi

  rc=0
  hits="$(scan_pull_request_branch_filter "${dir}")" || rc=$?
  scan_overall="$(guard_overall_rc "${rc}")"
  if [ "${rc}" -eq 1 ]; then
    annotate_hits "a branch filter under pull_request skips stacked PRs; see BOOP-388" "${hits}"
  elif [ "${rc}" -ne 0 ]; then
    echo "::error::the branch-filter scan could not run (exit ${rc}); the guard cannot vouch for the workflows"
  fi
  if [ "${scan_overall}" -gt "${overall}" ]; then overall="${scan_overall}"; fi

  rc=0
  hits="$(scan_bench_runner_isolation "${dir}")" || rc=$?
  scan_overall="$(guard_overall_rc "${rc}")"
  if [ "${rc}" -eq 1 ]; then
    annotate_hits "the privileged AMD64 runner is exclusive to build-runner-bench.yaml with no PR trigger" "${hits}"
  elif [ "${rc}" -ne 0 ]; then
    echo "::error::the privileged-runner scan could not run (exit ${rc}); the guard cannot vouch for the workflows"
  fi
  if [ "${scan_overall}" -gt "${overall}" ]; then overall="${scan_overall}"; fi

  if [ "${overall}" -eq 0 ]; then
    echo "No hosted runners, branch-filtered PR triggers, or unsafe privileged-runner uses."
  fi
  exit "${overall}"
}

# The main block runs when the script is executed, not when it is
# sourced. The contract test sources the script to drive one scan at
# a time.
if [ "${BASH_SOURCE[0]}" = "${0}" ]; then
  main "$@"
fi

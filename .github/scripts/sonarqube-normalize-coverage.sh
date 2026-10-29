#!/usr/bin/env bash
# Normalize a coverage report so its paths are repo-root-relative.
#
# Sonar matches the paths inside a coverage report against the paths
# it analyzes. Boop scans the monorepo from the repository root, but
# every report here is produced from inside its own package:
#
# - `go test -coverprofile` writes module-relative paths
#   (internal/store/store.go) because the command runs in
#   apps/receiver.
# - node --test's lcov reporter and bun's lcov reporter write paths
#   relative to the working directory of the run (src/lib/util.ts) —
#   both probed on the tool versions CI uses.
#
# Both would match nothing when the scanner looks for
# apps/receiver/internal/store/store.go. This script rewrites the
# entries with a prefix so they do. It is idempotent: a path that
# already carries the prefix, or is absolute, is left alone, so a
# re-run never double-prefixes.
#
# Usage:
#   sonarqube-normalize-coverage.sh go-prefix   <dir-prefix> <go-coverprofile>
#   sonarqube-normalize-coverage.sh lcov-prefix <dir-prefix> <lcov-file>
set -euo pipefail

usage() {
  echo "usage: $0 {go-prefix|lcov-prefix} <dir-prefix> <report-file>" >&2
  exit 2
}

[ "$#" -eq 3 ] || usage
mode=$1
prefix=$2
file=$3

case "$mode" in
  go-prefix|lcov-prefix) ;;
  *) usage ;;
esac

if [ -z "$prefix" ] || case "$prefix" in /*|.|..|./**|../**) true ;; *) false ;; esac; then
  echo "dir-prefix must be a repo-relative directory (got '$prefix')" >&2
  exit 2
fi

if [ ! -f "$file" ]; then
  echo "::error::coverage report not found: $file" >&2
  exit 1
fi

tmp="$(mktemp "${file}.norm.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

awk -v mode="$mode" -v prefix="$prefix" '
  function pre(s) {
    # Already prefixed or absolute: leave alone (idempotent).
    if (index(s, prefix "/") == 1 || substr(s, 1, 1) == "/") return s;
    return prefix "/" s;
  }
  mode == "go-prefix" {
    # First line is the `mode: set` header — keep verbatim.
    if (NR == 1 && $0 ~ /^mode:/) { print; next }
    print pre($0);
    next;
  }
  mode == "lcov-prefix" {
    # Only SF: lines carry file paths; DA/LF/LH/end_of_record are data.
    if ($0 ~ /^SF:/) {
      print "SF:" pre(substr($0, 4));
      next;
    }
    print;
    next;
  }
' "$file" > "$tmp"

mv "$tmp" "$file"
trap - EXIT

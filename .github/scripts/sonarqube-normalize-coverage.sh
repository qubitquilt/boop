#!/usr/bin/env bash
# Normalize a coverage report so its paths match the files the Sonar
# scanner analyzes.
#
# Sonar matches the paths inside a coverage report against the paths
# it analyzes. Boop scans the monorepo from the repository root, but
# every report here is produced from inside its own package:
#
# - `go test -coverprofile` writes import-path-qualified entries:
#   the module path from go.mod plus the package path
#   (github.com/michaelruelas/boop-receiver/internal/store/store.go —
#   probed on go1.26.10, which is the major CI's go.mod pins). Those
#   entries match no analyzed file. go-prefix reads the module path
#   from <dir>/go.mod, strips it, and prefixes the module directory,
#   so the entry reads apps/receiver/internal/store/store.go.
# - node --test's lcov reporter and bun's lcov reporter write paths
#   relative to the working directory of the run (src/lib/util.ts) —
#   probed on node v26.12 and on bun 1.3.14, the version setup-bun
#   pins for the coverage job. lcov-prefix prepends the package
#   directory so the entry reads apps/runner/src/lib/util.ts.
#
# Both modes are idempotent: a path that already carries the prefix,
# or is absolute, is left alone, so a re-run never double-prefixes.
# An absolute path that passes through is announced with a
# ::warning:: — it is correct for idempotency but a reporter that
# starts emitting absolute paths would otherwise surface only as
# silent 0% coverage on that surface.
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

# go-prefix derives the strip source from the module's own go.mod, so
# a module-path rename cannot silently break the rewrite.
modpath=""
if [ "$mode" = go-prefix ]; then
  if [ ! -f "$prefix/go.mod" ]; then
    echo "::error::go.mod not found at $prefix/go.mod — go-prefix needs the module's go.mod to strip its import path" >&2
    exit 1
  fi
  modpath="$(awk '/^module[ \t]/ { print $2; exit }' "$prefix/go.mod")"
  if [ -z "$modpath" ]; then
    echo "::error::$prefix/go.mod has no module directive" >&2
    exit 1
  fi
fi

tmp="$(mktemp "${file}.norm.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

awk -v mode="$mode" -v prefix="$prefix" -v modpath="$modpath" '
  function pre(s) {
    # Already prefixed: leave alone (idempotent).
    if (index(s, prefix "/") == 1) return s;
    # Absolute: leave alone, but tell the operator — a reporter that
    # changed its path shape would otherwise surface only as 0%.
    if (substr(s, 1, 1) == "/") {
      if (!(s in absseen)) {
        absseen[s] = 1;
        absn++;
        abslist[absn] = s;
      }
      return s;
    }
    return prefix "/" s;
  }
  mode == "go-prefix" {
    # First line is the `mode: set` header — keep verbatim.
    if (NR == 1 && $0 ~ /^mode:/) { print; next }
    # Entry: <path>:<positions> <numStmts> <count>. The first colon
    # separates the path; paths cannot contain colons.
    sep = index($0, ":");
    if (sep == 0) { print; next }
    p = substr($0, 1, sep - 1);
    rest = substr($0, sep);
    # Strip the module import path when the entry carries it (probed
    # go1.26.10: entries are import-path-qualified).
    if (modpath != "" && index(p, modpath "/") == 1) {
      p = substr(p, length(modpath) + 2);
    }
    print pre(p) rest;
    next;
  }
  mode == "lcov-prefix" {
    # Only SF: lines carry file paths; TN/FN/DA/BRDA/LF/LH and the
    # rest are data or per-file records that pass through verbatim.
    if ($0 ~ /^SF:/) {
      print "SF:" pre(substr($0, 4));
      next;
    }
    print;
    next;
  }
  END {
    if (absn > 0) {
      list = abslist[1];
      for (i = 2; i <= absn && i <= 5; i++) list = list ", " abslist[i];
      more = (absn > 5) ? sprintf(" (and %d more)", absn - 5) : "";
      printf "::warning::%d absolute path(s) in %s passed through the %s rewrite unmatched — check the reporting tool'\''s path shape: %s%s\n", absn, FILENAME, mode, list, more > "/dev/stderr";
    }
  }
' "$file" > "$tmp"

mv "$tmp" "$file"
trap - EXIT

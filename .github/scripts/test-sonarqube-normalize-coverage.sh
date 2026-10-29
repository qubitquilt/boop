#!/usr/bin/env bash
# Contract test for sonarqube-normalize-coverage.sh.
#
# Pins the two transformations the sonarqube workflow relies on:
#
# - go-prefix strips the module import path (go 1.26.10 emits
#   import-path-qualified coverprofile entries — these fixtures are
#   copied from real `go test -coverpkg=./... -coverprofile` output)
#   and prefixes the module directory.
# - lcov-prefix prefixes the SF: entries with the package directory;
#   the fixture carries the line types real node/bun lcov output has
#   (TN/FN/FNDA/FNF/FNH/BRDA/BRF/BRH alongside DA/LF/LH), which must
#   pass through verbatim.
#
# It also pins the guards by their stderr messages, not just their
# exit booleans — awk and `set -u` fail on their own, so an exit-code
# assertion alone would stay green if a guard were deleted — and the
# ::warning:: an absolute-path passthrough emits. A prefix regression
# here surfaces in Sonar as 0% coverage with no error anywhere, which
# is exactly the silent failure a contract test exists for.
set -euo pipefail

SCRIPT="$(cd "$(dirname "$0")" && pwd)/sonarqube-normalize-coverage.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() { echo "::error::$1" >&2; exit 1; }

assert_line() {
  # assert_line <file> <regex> <what>
  grep -qE -- "$2" "$1" || fail "$3: expected line not found in $1: $2"
}
refute_line() {
  # refute_line <file> <regex> <what>
  # A real if, not `grep && fail || true`: script-check installs its
  # linter through apt with no version pin, and the version that
  # resolves there (0.9.0 when this was written) flags that idiom as
  # SC2015 while some newer versions accept it — the exact version
  # must never be assumed, so the lint-stable form stands.
  if grep -qE -- "$2" "$1"; then
    fail "$3: unexpected line found in $1: $2"
  fi
}

expect_fail() {
  # expect_fail <expected-stderr-substring> <args...>
  # Asserts BOTH the non-zero exit and the guard's own message: the
  # message is what proves the named guard ran, rather than awk or
  # `set -u` happening to fail for another reason.
  local want="$1"
  shift
  local rc=0 out=""
  out="$(bash "$SCRIPT" "$@" 2>&1 >/dev/null)" || rc=$?
  if [ "${rc}" -eq 0 ]; then
    fail "expected failure for: $*"
  fi
  printf '%s' "${out}" | grep -qF -- "${want}" \
    || fail "expected stderr to name the guard (${want}) for: $* — got: ${out}"
}

mkdir -p "$WORK/apps/receiver/coverage"

# --- go-prefix ---------------------------------------------------------
# The module path does not match the directory name, and the profile
# entries are the real tool's output shape (go1.26.10,
# `go test -count=1 -coverpkg=./... -coverprofile=...`).

printf 'module github.com/michaelruelas/boop-receiver\n\ngo 1.26.0\n' \
  > "$WORK/apps/receiver/go.mod"

cat > "$WORK/apps/receiver/coverage/coverage.out" <<'EOF'
mode: set
github.com/michaelruelas/boop-receiver/cmd/app/main.go:3.14,3.15 0 0
github.com/michaelruelas/boop-receiver/cmd/app/main.go:3.14,3.15 0 0
github.com/michaelruelas/boop-receiver/internal/store/store.go:3.24,4.11 1 1
github.com/michaelruelas/boop-receiver/internal/store/store.go:4.11,6.3 1 0
github.com/michaelruelas/boop-receiver/internal/store/store.go:7.2,7.14 1 1
apps/receiver/internal/api/handler.go:1.1,2.2 1 0
/abs/mnt/pkg.go:1.1,2.2 1 0
EOF

# The script reads <dir-prefix>/go.mod relative to its cwd.
cd "$WORK"

stderr="$(bash "$SCRIPT" go-prefix apps/receiver apps/receiver/coverage/coverage.out 2>&1 >/dev/null)"
printf '%s' "$stderr" | grep -qF -- "::warning::" \
  || fail "an absolute-path passthrough must emit a ::warning:: (O1)"
printf '%s' "$stderr" | grep -qF -- "/abs/mnt/pkg.go" \
  || fail "the ::warning:: should name the passthrough file"

profile="$WORK/apps/receiver/coverage/coverage.out"
assert_line "$profile" '^mode: set$' "go-prefix: the mode header"
assert_line "$profile" \
  '^apps/receiver/cmd/app/main\.go:3\.14,3\.15 0 0$' "go-prefix strips the module path"
assert_line "$profile" \
  '^apps/receiver/internal/store/store\.go:3\.24,4\.11 1 1$' "go-prefix strips the module path"
assert_line "$profile" \
  '^apps/receiver/internal/api/handler\.go:1\.1,2\.2 1 0$' "go-prefix already-prefixed entry"
assert_line "$profile" \
  '^/abs/mnt/pkg\.go:1\.1,2\.2 1 0$' "go-prefix absolute entry"
refute_line "$profile" 'github\.com/michaelruelas' "go-prefix"
refute_line "$profile" 'apps/receiver/apps/receiver' "go-prefix idempotency"

# Idempotent: a second pass must not double-prefix or re-strip.
bash "$SCRIPT" go-prefix apps/receiver apps/receiver/coverage/coverage.out
assert_line "$profile" \
  '^apps/receiver/internal/store/store\.go:3\.24,4\.11 1 1$' "go-prefix idempotency"
refute_line "$profile" 'apps/receiver/apps/receiver' "go-prefix idempotency"

# --- lcov-prefix -------------------------------------------------------
# Still under $WORK: the failure section below resolves its fixture
# directories the same way the script does in CI — relative to cwd.

cat > "$WORK/lcov.info" <<'EOF'
TN:util
SF:src/lib/util.ts
FN:3,add
FNDA:1,add
DA:1,5
DA:2,0
LF:2
LH:1
BRDA:1,0,0,5
BRF:1
BRH:1
FNF:1
FNH:1
end_of_record
SF:src/other.ts
DA:1,0
end_of_record
EOF

bash "$SCRIPT" lcov-prefix apps/web-admin "$WORK/lcov.info"

assert_line "$WORK/lcov.info" '^SF:apps/web-admin/src/lib/util\.ts$' "lcov-prefix"
assert_line "$WORK/lcov.info" '^SF:apps/web-admin/src/other\.ts$' "lcov-prefix"
assert_line "$WORK/lcov.info" '^TN:util$' "lcov-prefix test-name lines"
assert_line "$WORK/lcov.info" '^FN:3,add$' "lcov-prefix function lines"
assert_line "$WORK/lcov.info" '^FNDA:1,add$' "lcov-prefix function-data lines"
assert_line "$WORK/lcov.info" '^DA:1,5$' "lcov-prefix data lines"
assert_line "$WORK/lcov.info" '^BRDA:1,0,0,5$' "lcov-prefix branch lines"
assert_line "$WORK/lcov.info" '^BRF:1$' "lcov-prefix branch totals"
assert_line "$WORK/lcov.info" '^FNF:1$' "lcov-prefix function totals"
assert_line "$WORK/lcov.info" '^end_of_record$' "lcov-prefix records"
refute_line "$WORK/lcov.info" '^SF:src/' "lcov-prefix"

# Idempotent.
bash "$SCRIPT" lcov-prefix apps/web-admin "$WORK/lcov.info"
assert_line "$WORK/lcov.info" '^SF:apps/web-admin/src/lib/util\.ts$' "lcov-prefix idempotency"
refute_line "$WORK/lcov.info" 'apps/web-admin/apps/web-admin' "lcov-prefix idempotency"

# Absolute SF entries are left alone — and warned about, naming the
# offending path like the Go case above.
printf 'SF:/abs/src/x.ts\nDA:1,1\nend_of_record\n' > "$WORK/abs.info"
stderr="$(bash "$SCRIPT" lcov-prefix apps/web-admin "$WORK/abs.info" 2>&1 >/dev/null)"
assert_line "$WORK/abs.info" '^SF:/abs/src/x\.ts$' "lcov-prefix absolute"
printf '%s' "$stderr" | grep -qF -- "::warning::" \
  || fail "an absolute-path passthrough must emit a ::warning:: (O1)"
printf '%s' "$stderr" | grep -qF -- "/abs/src/x.ts" \
  || fail "the ::warning:: should name the passthrough path (O1)"

# --- failures: every guard pinned by its own message -------------------

expect_fail "coverage report not found" \
  go-prefix apps/receiver "$WORK/does-not-exist.out"
expect_fail "coverage report not found" \
  lcov-prefix apps/web-admin "$WORK/does-not-exist.info"
expect_fail "usage:" bogus-mode apps/receiver "$WORK/lcov.info"
expect_fail "usage:" go-prefix apps/receiver
expect_fail "dir-prefix must be a repo-relative directory" \
  go-prefix . "$WORK/lcov.info"
expect_fail "dir-prefix must be a repo-relative directory" \
  go-prefix .. "$WORK/lcov.info"
expect_fail "dir-prefix must be a repo-relative directory" \
  lcov-prefix ./apps/web-admin "$WORK/lcov.info"
expect_fail "dir-prefix must be a repo-relative directory" \
  lcov-prefix ../apps/web-admin "$WORK/lcov.info"
expect_fail "go.mod not found" \
  go-prefix nosuchdir "$WORK/lcov.info"

# A module directory whose go.mod has no module directive.
mkdir -p "$WORK/emptymod"
printf 'go 1.26.0\n' > "$WORK/emptymod/go.mod"
expect_fail "has no module directive" \
  go-prefix emptymod "$WORK/lcov.info"

echo "sonarqube-normalize-coverage contract test: OK"

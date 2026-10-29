#!/usr/bin/env bash
# Contract test for sonarqube-normalize-coverage.sh.
#
# Pins the two transformations the sonarqube workflow relies on:
# go coverprofile entries and lcov SF entries get a repo-relative
# directory prefix, headers and data lines stay verbatim, the pass is
# idempotent, and bad input fails loudly. The scanner matches report
# entries against analyzed paths — a prefix regression shows up in
# Sonar as 0% coverage with no error anywhere, which is exactly the
# kind of silent failure a contract test exists for.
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
  # A real if, not `grep && fail || true` — shellcheck 0.9.0 (the
  # version script-check installs) flags that idiom as SC2015.
  if grep -qE -- "$2" "$1"; then
    fail "$3: unexpected line found in $1: $2"
  fi
}

# --- go-prefix ---------------------------------------------------------

cat > "$WORK/profile.out" <<'EOF'
mode: set
internal/store/store.go:10.12,12.3 2 1
internal/api/handler.go:1.1,2.2 1 0
EOF

bash "$SCRIPT" go-prefix apps/receiver "$WORK/profile.out"

head -n 1 "$WORK/profile.out" | grep -qx 'mode: set' \
  || fail "go-prefix: the mode header must stay verbatim"
assert_line "$WORK/profile.out" \
  '^apps/receiver/internal/store/store\.go:10\.12,12\.3 2 1$' "go-prefix"
assert_line "$WORK/profile.out" \
  '^apps/receiver/internal/api/handler\.go:1\.1,2\.2 1 0$' "go-prefix"
refute_line "$WORK/profile.out" '^internal/' "go-prefix"

# Idempotent: a second pass must not double-prefix.
bash "$SCRIPT" go-prefix apps/receiver "$WORK/profile.out"
assert_line "$WORK/profile.out" \
  '^apps/receiver/internal/store/store\.go:10\.12,12\.3 2 1$' "go-prefix idempotency"
refute_line "$WORK/profile.out" 'apps/receiver/apps/receiver' "go-prefix idempotency"

# Absolute entries are left alone.
printf 'mode: set\n/abs/mnt/pkg.go:1.1,2.2 1 0\n' > "$WORK/abs.out"
bash "$SCRIPT" go-prefix apps/receiver "$WORK/abs.out"
assert_line "$WORK/abs.out" '^/abs/mnt/pkg\.go:1\.1,2\.2 1 0$' "go-prefix absolute"

# --- lcov-prefix -------------------------------------------------------

cat > "$WORK/lcov.info" <<'EOF'
SF:src/lib/util.ts
DA:1,5
DA:2,0
LF:2
LH:1
end_of_record
SF:src/other.ts
DA:1,0
end_of_record
EOF

bash "$SCRIPT" lcov-prefix apps/web-admin "$WORK/lcov.info"

assert_line "$WORK/lcov.info" '^SF:apps/web-admin/src/lib/util\.ts$' "lcov-prefix"
assert_line "$WORK/lcov.info" '^SF:apps/web-admin/src/other\.ts$' "lcov-prefix"
assert_line "$WORK/lcov.info" '^DA:1,5$' "lcov-prefix data lines"
assert_line "$WORK/lcov.info" '^end_of_record$' "lcov-prefix records"
refute_line "$WORK/lcov.info" '^SF:src/' "lcov-prefix"

# Idempotent.
bash "$SCRIPT" lcov-prefix apps/web-admin "$WORK/lcov.info"
assert_line "$WORK/lcov.info" '^SF:apps/web-admin/src/lib/util\.ts$' "lcov-prefix idempotency"
refute_line "$WORK/lcov.info" 'apps/web-admin/apps/web-admin' "lcov-prefix idempotency"

# Absolute SF entries are left alone.
printf 'SF:/abs/src/x.ts\nDA:1,1\nend_of_record\n' > "$WORK/abs.info"
bash "$SCRIPT" lcov-prefix apps/web-admin "$WORK/abs.info"
assert_line "$WORK/abs.info" '^SF:/abs/src/x\.ts$' "lcov-prefix absolute"

# --- failures ----------------------------------------------------------

if bash "$SCRIPT" go-prefix apps/receiver "$WORK/does-not-exist.out" 2>/dev/null; then
  fail "a missing report must fail"
fi
if bash "$SCRIPT" bogus-mode apps/receiver "$WORK/profile.out" 2>/dev/null; then
  fail "an unknown mode must fail"
fi
if bash "$SCRIPT" go-prefix /abs/prefix "$WORK/profile.out" 2>/dev/null; then
  fail "an absolute dir-prefix must fail"
fi
if bash "$SCRIPT" go-prefix apps/receiver 2>/dev/null; then
  fail "missing arguments must fail"
fi

echo "sonarqube-normalize-coverage contract test: OK"

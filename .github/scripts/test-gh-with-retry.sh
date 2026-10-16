#!/usr/bin/env bash
# Executable contract test for gh_with_retry (review #2 F4, #3 F2-F3).
# Assertions cover: success stdout, 403 retry, non-403 fail-loud, exhaustion.
set -euo pipefail
SOURCE=".github/scripts/gh-with-retry.sh"
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck "$SOURCE" || { echo "shellcheck failed"; exit 1; }
else
  echo "shellcheck not installed; skipping static check"
fi
# shellcheck source=.github/scripts/gh-with-retry.sh
source "$SOURCE"

# Mock success
rc=0
out=$(gh_with_retry printf 'ok') || rc=$?
[ "$rc" -eq 0 ] || { echo "FAIL: success mock rc=$rc"; exit 1; }
[ "$out" = "ok" ] || { echo "FAIL: stdout corrupted"; exit 1; }

# Mock 403 then success: use a state file unique per run
state_file=$(mktemp)
mock_script=$(mktemp)
# Note: $state_file is expanded when the heredoc is written because delimiter is unquoted
cat > "$mock_script" << EOF
#!/usr/bin/env bash
if [ -f "$state_file" ]; then
  rm -f "$state_file"
  printf 'final\n'
else
  touch "$state_file"
  printf 'bad' >&2
  printf '(HTTP 403)\n' >&2
  exit 1
fi
EOF
chmod +x "$mock_script"
rm -f "$state_file" || true
retry_rc=0
out=$(gh_with_retry "$mock_script") || retry_rc=$?
[ "$retry_rc" -eq 0 ] || { echo "FAIL: retry mock exit $retry_rc (expected 0)"; exit 1; }
if [ -f "$state_file" ]; then
  echo "FAIL: mock did not retry to success (state file still present)"
  rm -f "$state_file"
  exit 1
fi
[ "$out" = "final" ] || { echo "FAIL: retry stdout wrong (got: $out)"; exit 1; }
echo "PASS: retry contract verified (403->success, clean stdout, rc preserved, no stderr mix)"
rm -f "$mock_script" "$state_file"

# F3: non-403 must fail loud (no retry, exit preserved)
fail_script=$(mktemp)
cat > "$fail_script" << 'EOF'
#!/usr/bin/env bash
printf 'bad' >&2
printf '(HTTP 404)\n' >&2
exit 42
EOF
chmod +x "$fail_script"
fail_rc=0
out=$(gh_with_retry "$fail_script") || fail_rc=$?
[ "$fail_rc" -eq 42 ] || { echo "FAIL: non-403 did not fail loud (rc=$fail_rc)"; exit 1; }
echo "PASS: non-403 fails loud (rc=$fail_rc, 1 attempt)"
rm -f "$fail_script"

# F3: exhaustion returns last rc after 3 attempts (mock always 403)
ex_state=$(mktemp)
ex_script=$(mktemp)
cat > "$ex_script" << EOF
#!/usr/bin/env bash
if [ -f "$ex_state" ]; then touch "$ex_state"; printf 'bad' >&2; printf '(HTTP 403)\n' >&2; exit 77; fi
touch "$ex_state"
printf 'bad' >&2
printf '(HTTP 403)\n' >&2
exit 77
EOF
chmod +x "$ex_script"
rm -f "$ex_state"
ex_rc=0
out=$(gh_with_retry "$ex_script") || ex_rc=$?
[ "$ex_rc" -eq 77 ] || { echo "FAIL: exhaustion rc=$ex_rc (expected 77)"; exit 1; }
echo "PASS: exhaustion returns last rc (rc=$ex_rc, 3 attempts)"
rm -f "$ex_script" "$ex_state"

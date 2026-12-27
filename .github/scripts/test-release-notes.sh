#!/usr/bin/env bash
# Contract test for release-notes.sh, the unified-release notes
# renderer. It reads changelog/<version>.md from the checkout,
# writes the body to the out-file, and prints the frontmatter
# title. Every malformed shape must fail closed so a release
# cannot ship with empty or mislabeled notes.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NOTES="${SCRIPT_DIR}/release-notes.sh"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

fail() {
  echo "FAIL: $1"
  exit 1
}

mkdir -p "${work}/changelog"
cd "${work}"

expect_fail() {
  local label="$1" want_rc="$2" want_text="$3"
  shift 3
  local rc=0 err
  err="$("$NOTES" "$@" 2>&1 >/dev/null)" || rc=$?
  [ "${rc}" = "${want_rc}" ] || fail "${label}: expected exit ${want_rc}, got ${rc} (${err})"
  case "${err}" in
    *"${want_text}"*) ;;
    *) fail "${label}: stderr lacks '${want_text}': ${err}" ;;
  esac
}

# Valid entry: title on stdout, body verbatim in the out-file.
cat > changelog/1.2.3.md <<'EOF'
---
version: 1.2.3
date: 2026-12-26
title: One unified headline here
---

Intro paragraph.

### New

- Something new. (thanks to @someone)

### Fixes

- Something fixed.
EOF
title="$("$NOTES" 1.2.3 "${work}/body.md")" \
  || fail "valid entry: renderer exited non-zero"
[ "${title}" = "One unified headline here" ] \
  || fail "valid entry: title is '${title}'"
grep -q '^### New$' "${work}/body.md" || fail "valid entry: body lacks the New section"
grep -q 'thanks to @someone' "${work}/body.md" || fail "valid entry: body lost the bullet"
if grep -q '^title:' "${work}/body.md"; then
  fail "valid entry: frontmatter leaked into the body"
fi

# Missing entry fails closed.
expect_fail "missing entry" 1 "not found" 9.9.9 "${work}/body.md"

# Version mismatch between filename and frontmatter.
cat > changelog/2.0.0.md <<'EOF'
---
version: 9.9.9
title: A mismatched headline
---

### New

- Thing.
EOF
expect_fail "version mismatch" 1 "does not match" 2.0.0 "${work}/body.md"

# Missing title.
cat > changelog/3.0.0.md <<'EOF'
---
version: 3.0.0
date: 2026-12-26
---

### New

- Thing.
EOF
expect_fail "missing title" 1 "needs a title" 3.0.0 "${work}/body.md"

# One-word and seven-word titles are mis-sized.
cat > changelog/4.0.0.md <<'EOF'
---
version: 4.0.0
title: Headline
---

### New

- Thing.
EOF
expect_fail "one-word title" 1 "two to six words" 4.0.0 "${work}/body.md"

cat > changelog/5.0.0.md <<'EOF'
---
version: 5.0.0
title: One two three four five six seven
---

### New

- Thing.
EOF
expect_fail "seven-word title" 1 "two to six words" 5.0.0 "${work}/body.md"

# Body without grouped sections.
cat > changelog/6.0.0.md <<'EOF'
---
version: 6.0.0
title: Nothing grouped here
---

Just a paragraph, no sections.
EOF
expect_fail "no sections" 1 "no grouped" 6.0.0 "${work}/body.md"

# Usage and malformed version are exit 2.
expect_fail "usage" 2 "usage:" 
expect_fail "bad version" 2 "is not a" v1.2 "${work}/body.md"

echo "PASS: release notes renderer contract tests passed"

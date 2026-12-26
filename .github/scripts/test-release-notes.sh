#!/usr/bin/env bash
# Contract test for release-notes.sh against temp git repo fixtures:
# section grouping, PR links, owned-paths scoping, footer, and the
# bootstrap ranges (v0.1.0..HEAD, else full history).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NOTES="${SCRIPT_DIR}/release-notes.sh"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
repo="${work}/repo"
mkdir -p "${repo}"
cd "${repo}"
git init -q -b main .
git config user.email test@example.com
git config user.name "Release Notes Test"
git config commit.gpgsign false
git config tag.gpgsign false
git remote add origin git@github.com:qubitquilt/boop.git

fail() {
  echo "FAIL: $1"
  exit 1
}

commit_change() {
  local file="$1" msg="$2"
  mkdir -p "$(dirname "${file}")"
  printf '%s\n' "${msg}" >> "${file}"
  git add "${file}"
  git commit -qm "${msg}"
}

commit_change apps/receiver/main.go "feat(receiver): seed pre-tag receiver baseline"
commit_change apps/web-tenant/page.tsx "init web-tenant"
git tag v0.1.0
git tag receiver-v0.1.0
git tag web-tenant-v0.1.0

commit_change apps/receiver/main.go "feat(receiver): add export api (#1234)"
commit_change apps/receiver/main.go "fix(receiver): guard null deref (#77)"
fix_sha="$(git rev-parse HEAD)"
commit_change apps/receiver/main.go "feat(receiver)!: drop legacy mode (#99)"
commit_change docs/readme.md "docs: tweak readme (#5)"
commit_change apps/web-tenant/page.tsx "chore(web-tenant): tidy imports (#42)"

notes_out="$(bash "${NOTES}" receiver receiver-v0.1.0 0.2.0)"

assert_contains() {
  local label="$1" needle="$2" haystack="$3"
  case "${haystack}" in
    *"${needle}"*) ;;
    *) fail "${label}: expected output containing '${needle}', got:
${haystack}" ;;
  esac
}

assert_not_contains() {
  local label="$1" needle="$2" haystack="$3"
  case "${haystack}" in
    *"${needle}"*) fail "${label}: output must not contain '${needle}', got:
${haystack}" ;;
    *) ;;
  esac
}

assert_contains "header" "## receiver v0.2.0" "${notes_out}"
assert_contains "breaking section" "### Breaking changes" "${notes_out}"
assert_contains "breaking entry" "- drop legacy mode ([#99](https://github.com/qubitquilt/boop/pull/99))" "${notes_out}"
assert_contains "features section" "### Features" "${notes_out}"
assert_contains "feature entry" "- add export api ([#1234](https://github.com/qubitquilt/boop/pull/1234))" "${notes_out}"
assert_contains "fixes section" "### Fixes" "${notes_out}"
assert_contains "fix entry" "- guard null deref ([#77](https://github.com/qubitquilt/boop/pull/77))" "${notes_out}"
assert_not_contains "out-of-scope commit" "tweak readme" "${notes_out}"
assert_not_contains "conventional prefix stripped" "feat(receiver):" "${notes_out}"
# RELEASE_HEAD_SHA overrides the range end: ending at the fix commit
# drops the later breaking entry. The Actions-colliding HEAD_REF name
# must NOT do this — it names a workflow_run ref, not a range end, so
# the same value under HEAD_REF leaves the range at HEAD.
range_out="$(RELEASE_HEAD_SHA="${fix_sha}" bash "${NOTES}" receiver receiver-v0.1.0 0.2.0)"
assert_contains "range override includes fix" "guard null deref" "${range_out}"
assert_not_contains "range override ends range" "drop legacy mode" "${range_out}"
collision_out="$(HEAD_REF="${fix_sha}" bash "${NOTES}" receiver receiver-v0.1.0 0.2.0)"
assert_contains "HEAD_REF is not the override" "drop legacy mode" "${collision_out}"

assert_contains "footer prev tag" "> Previous tag: receiver-v0.1.0" "${notes_out}"
assert_contains "footer owned paths" "apps/receiver/**" "${notes_out}"
assert_contains "footer owned paths skills" "skills/**" "${notes_out}"

# Breaking commit appears once (breaking section only).
count="$(printf '%s\n' "${notes_out}" | grep -c "drop legacy mode" || true)"
[ "${count}" = "1" ] || fail "breaking entry count expected 1, got ${count}"

# Web-tenant notes: only its own commit, under Other (chore).
web_out="$(bash "${NOTES}" web-tenant web-tenant-v0.1.0 0.1.1)"
assert_contains "web header" "## web-tenant v0.1.1" "${web_out}"
assert_contains "web other section" "### Other" "${web_out}"
assert_contains "web entry" "- tidy imports ([#42](https://github.com/qubitquilt/boop/pull/42))" "${web_out}"
assert_not_contains "web excludes receiver" "add export api" "${web_out}"

# Bootstrap with v0.1.0 resolvable: range v0.1.0..HEAD, footer marks it.
# The pre-tag commit must be excluded: full history would include
# "seed pre-tag receiver baseline", so this pins the range branch
# (deleting it must fail here, not just drop coverage silently).
boot_out="$(bash "${NOTES}" receiver "" 0.1.0)"
assert_contains "bootstrap entry" "- add export api" "${boot_out}"
assert_not_contains "bootstrap excludes pre-tag commit" "seed pre-tag receiver baseline" "${boot_out}"
assert_contains "bootstrap footer" "> Previous tag: none (bootstrap)" "${boot_out}"

# Full-history fallback + no-origin fallback: plain (#n), no link.
repo2="${work}/repo2"
mkdir -p "${repo2}"
cd "${repo2}"
git init -q -b main .
git config user.email test@example.com
git config user.name "Release Notes Test"
git config commit.gpgsign false
git config tag.gpgsign false
commit_change apps/cli/main.go "feat(cli): list runs (#55)"

plain_out="$(bash "${NOTES}" cli "" 0.1.0)"
assert_contains "full history entry" "- list runs (#55)" "${plain_out}"
assert_not_contains "plain PR fallback" "github.com" "${plain_out}"

echo "PASS: release-notes.sh contract tests passed"

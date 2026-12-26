#!/usr/bin/env bash
# Contract test for release-plan.sh against a temp git repo fixture:
# bootstrap, unchanged skip, patch/minor derivation, pre-1.0 breaking,
# breaking-at-major skip, explicit bump, force, and the fail-closed
# computed-tag collision guard.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLAN="${SCRIPT_DIR}/release-plan.sh"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
repo="${work}/repo"
mkdir -p "${repo}"
cd "${repo}"
git init -q -b main .
git config user.email test@example.com
git config user.name "Release Plan Test"
git config commit.gpgsign false
git config tag.gpgsign false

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

# Print field n (1-based, tab-separated) of the plan line for surface $1.
# Extra args: BUMP FORCE.
plan_field() {
  local surface="$1" bump="${2:-auto}" force="${3:-0}" n="$4"
  env SURFACES="${surface}" BUMP="${bump}" FORCE="${force}" RELEASE_HEAD_SHA=HEAD \
    bash "${PLAN}" | awk -F'\t' -v s="${surface}" -v n="${n}" '$1 == s { print $n }'
}

expect() {
  local label="$1" surface="$2" bump="$3" force="$4" field="$5" want="$6"
  local got
  got="$(plan_field "${surface}" "${bump}" "${force}" "${field}")"
  [ "${got}" = "${want}" ] || fail "${label}: expected field ${field}='${want}', got '${got}'"
}

# c1: initial receiver + runner content, no tags.
commit_change apps/receiver/main.go "init receiver"
commit_change apps/runner/index.ts "init runner"

# Bootstrap: no <surface>-v* tag -> cut 0.1.0.
expect "bootstrap action" receiver auto 0 2 "cut"
expect "bootstrap version" receiver auto 0 3 "0.1.0"
expect "bootstrap tag" receiver auto 0 4 "receiver-v0.1.0"
expect "bootstrap prev empty" receiver auto 0 5 ""
expect "bootstrap reason" receiver auto 0 6 "bootstrap"
expect "bootstrap runner" runner auto 0 3 "0.1.0"

git tag receiver-v0.1.0
git tag runner-v0.1.0

# HEAD exactly at prev_tag, no force -> skip unchanged.
expect "at-prev action" receiver auto 0 2 "skip"
expect "at-prev reason" receiver auto 0 6 "unchanged"
expect "at-prev version empty" receiver auto 0 3 ""

# fix -> patch cut; runner untouched -> skip.
commit_change apps/receiver/main.go "fix(receiver): patch null deref"
expect "fix version" receiver auto 0 3 "0.1.1"
expect "fix action" receiver auto 0 2 "cut"
expect "fix reason" receiver auto 0 6 "changed"
expect "runner unchanged" runner auto 0 2 "skip"
expect "runner unchanged reason" runner auto 0 6 "unchanged"

# feat in range -> minor.
commit_change apps/receiver/main.go "feat(receiver): add export endpoint"
expect "feat version" receiver auto 0 3 "0.2.0"

# breaking pre-1.0 -> minor (not a skip, not patch).
commit_change apps/receiver/main.go "feat(receiver)!: break the export api"
expect "breaking pre-1.0 version" receiver auto 0 3 "0.2.0"
expect "breaking pre-1.0 action" receiver auto 0 2 "cut"

git tag receiver-v1.0.0

# breaking at major >= 1 -> skip needs-manual-major under auto.
commit_change apps/receiver/main.go "feat(receiver)!: break it again"
expect "breaking at major action" receiver auto 0 2 "skip"
expect "breaking at major reason" receiver auto 0 6 "needs-manual-major"
expect "breaking at major version empty" receiver auto 0 3 ""

# Explicit major reaches a major cut.
expect "explicit major version" receiver major 0 3 "2.0.0"
expect "explicit major action" receiver major 0 2 "cut"

# Explicit bump overrides the auto derivation (incl. the major skip).
expect "explicit patch version" receiver patch 0 3 "1.0.1"

# FORCE cuts an unchanged surface (runner paths untouched since tag).
expect "force runner action" runner auto 1 2 "cut"
expect "force runner version" runner auto 1 3 "0.1.1"
expect "force runner reason" runner auto 1 6 "forced"

# Fail-closed collision guard: computed tag exists at another commit.
tag_other_sha="$(git rev-parse HEAD~1)"
git tag receiver-v9.9.9
# shellcheck source=.github/scripts/release-plan.sh disable=SC1091
source "${PLAN}"
rc=0
collision_out="$(computed_tag_collision receiver receiver-v9.9.9 "${tag_other_sha}" 2>&1)" || rc=$?
[ "${rc}" -ne 0 ] || fail "collision guard exited 0 for a burned tag"
case "${collision_out}" in
  *receiver-v9.9.9*) ;;
  *) fail "collision guard did not name the tag: ${collision_out}" ;;
esac
head_sha_now="$(git rev-parse HEAD)"
computed_tag_collision receiver receiver-v9.9.9 "${head_sha_now}" \
  || fail "collision guard rejected a tag already at HEAD"

# Unknown surface and invalid BUMP fail.
rc=0
env SURFACES=nope bash "${PLAN}" > /dev/null 2>&1 || rc=$?
[ "${rc}" -ne 0 ] || fail "unknown surface exited 0"
rc=0
env SURFACES=receiver BUMP=huge bash "${PLAN}" > /dev/null 2>&1 || rc=$?
[ "${rc}" -ne 0 ] || fail "invalid BUMP exited 0"

# RELEASE_HEAD_SHA is the plan knob (same spelling release-notes.sh
# uses, so a step copied between the scripts keeps working). The
# unprefixed HEAD_SHA must not steer the plan: an unresolvable
# RELEASE_HEAD_SHA fails closed, the same value under HEAD_SHA is
# ignored and the plan defaults to HEAD.
rc=0
env SURFACES=receiver RELEASE_HEAD_SHA=no-such-ref bash "${PLAN}" > /dev/null 2>&1 || rc=$?
[ "${rc}" -ne 0 ] || fail "unresolvable RELEASE_HEAD_SHA exited 0"
rc=0
env -u RELEASE_HEAD_SHA SURFACES=receiver HEAD_SHA=no-such-ref bash "${PLAN}" > /dev/null 2>&1 || rc=$?
[ "${rc}" -eq 0 ] || fail "HEAD_SHA=no-such-ref must be ignored (plan defaults to HEAD)"

# Plan-level collision wiring: a computed tag that already exists at
# a different (off-head) commit must abort the whole plan through the
# release-plan.sh main path — non-zero exit, stderr naming
# surface+tag, and no partial plan on stdout — not just fail when
# computed_tag_collision is called directly above. The v1.0.1 tag
# sits on a side commit that is not merged into the plan head, so it
# is not prev_tag (which is scoped to tags merged into HEAD) and the
# patch the fix commit computes collides with it.
repo2="${work}/repo2"
mkdir -p "${repo2}"
cd "${repo2}"
git init -q -b main .
git config user.email test@example.com
git config user.name "Release Plan Test"
git config commit.gpgsign false
git config tag.gpgsign false
commit_change apps/receiver/main.go "init receiver"
git tag receiver-v1.0.0
commit_change apps/receiver/main.go "fix(receiver): patch null deref"
git checkout -qb side 'HEAD~1'
commit_change apps/receiver/main.go "fix(receiver): side-branch fix"
git tag receiver-v1.0.1
git checkout -q main

rc=0
plan_out="$(env SURFACES="runner receiver" BUMP=auto FORCE=0 RELEASE_HEAD_SHA=HEAD bash "${PLAN}" 2> plan_err.txt)" || rc=$?
[ "${rc}" -ne 0 ] || fail "plan-level collision exited 0 for a burned computed tag"
[ -z "${plan_out}" ] || fail "plan-level collision emitted a partial plan: ${plan_out}"
grep -q "receiver-v1.0.1" plan_err.txt || fail "plan-level collision did not name the tag: $(cat plan_err.txt)"
grep -q "receiver" plan_err.txt || fail "plan-level collision did not name the surface: $(cat plan_err.txt)"

# Positive control: without the burned tag the same fixture cuts.
git tag -d receiver-v1.0.1 > /dev/null
plan_out="$(env SURFACES="runner receiver" BUMP=auto FORCE=0 RELEASE_HEAD_SHA=HEAD bash "${PLAN}")"
printf '%s\n' "${plan_out}" | awk -F'\t' '$1 == "receiver" && $2 == "cut" && $3 == "1.0.1" { found = 1 } END { exit(found ? 0 : 1) }' \
  || fail "positive control: expected a receiver 1.0.1 cut line, got: ${plan_out}"

echo "PASS: release-plan.sh contract tests passed"

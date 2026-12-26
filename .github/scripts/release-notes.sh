#!/usr/bin/env bash
# Draft markdown body for one surface's GitHub release.
#
# Usage:
#
#   release-notes.sh <surface> <prev_tag_or_empty> <version>
#
# Prints the draft to stdout. Entries come from non-merge commits in
# <prev_tag>..HEAD touching the surface's owned paths (see
# release-surfaces.sh); with an empty prev_tag (bootstrap) the range
# is v0.1.0..HEAD when that ref resolves, else full history over the
# owned paths. RELEASE_HEAD_SHA overrides the range end (default
# HEAD). The RELEASE_ prefix keeps the override from colliding with
# GitHub Actions' HEAD_REF (the workflow_run head_ref field
# sync-image-digests populates), which names a branch or tag rather
# than a range end — a copied step would otherwise silently change
# the notes range.
#
# Sections: Breaking changes / Features / Fixes / Other; empty
# sections are omitted. A trailing (#1234) in a subject is linked to
# the PR when the repo slug derives from the origin remote, and
# rendered as plain (#1234) otherwise. Breaking = subject `!:` or a
# BREAKING CHANGE footer. The footer blockquote records the previous
# tag and the owned paths used, for audit scoping.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=.github/scripts/release-surfaces.sh disable=SC1091
source "${SCRIPT_DIR}/release-surfaces.sh"

surface="${1:-}"
prev_tag="${2:-}"
version="${3:-}"
if [ -z "${surface}" ] || [ -z "${version}" ]; then
  echo "usage: $0 <surface> <prev_tag_or_empty> <version>" >&2
  exit 2
fi
surface_paths "${surface}" > /dev/null

head_sha="${RELEASE_HEAD_SHA:-HEAD}"

# Owned paths as git pathspecs (trailing /** -> directory pathspec)
# and as printed for the footer (verbatim map entries).
specs=()
owned_printed=""
while IFS= read -r p; do
  specs+=("${p%/\*\*}")
  if [ -n "${owned_printed}" ]; then
    owned_printed="${owned_printed}, "
  fi
  owned_printed="${owned_printed}${p}"
done < <(surface_paths "${surface}")

range=""
if [ -n "${prev_tag}" ]; then
  range="${prev_tag}..${head_sha}"
elif git rev-parse --verify 'v0.1.0^{commit}' > /dev/null 2>&1; then
  range="v0.1.0..${head_sha}"
else
  range="${head_sha}"
fi

# Repo slug (owner/repo) from origin, when derivable.
repo_slug=""
origin_url="$(git remote get-url origin 2> /dev/null || true)"
origin_url="${origin_url%.git}"
origin_url="${origin_url%/}"
if [ -n "${origin_url}" ] && [[ "${origin_url}" =~ github\.com[:/]([^/]+/[^/]+)$ ]]; then
  repo_slug="${BASH_REMATCH[1]}"
fi

sec_breaking=""
sec_features=""
sec_fixes=""
sec_other=""

while IFS= read -r hash; do
  [ -n "${hash}" ] || continue
  subject="$(git show -s --format=%s "${hash}")"
  body="$(git show -s --format=%B "${hash}")"

  pr_num=""
  if [[ "${subject}" =~ \(#([0-9]+)\)$ ]]; then
    pr_num="${BASH_REMATCH[1]}"
    subject="${subject%"${BASH_REMATCH[0]}"}"
    subject="${subject% }"
  fi
  cleaned="${subject}"
  if [[ "${cleaned}" =~ ^[A-Za-z][A-Za-z0-9]*(\([^()]*\))?!?:[[:space:]]*(.*)$ ]]; then
    type_part="${cleaned%%(*}"
    type_part="${type_part%%!:*}"
    type_part="${type_part%%:*}"
    cleaned="${BASH_REMATCH[2]}"
  else
    type_part=""
  fi

  entry="- ${cleaned}"
  if [ -n "${pr_num}" ]; then
    if [ -n "${repo_slug}" ]; then
      entry="${entry} ([#${pr_num}](https://github.com/${repo_slug}/pull/${pr_num}))"
    else
      entry="${entry} (#${pr_num})"
    fi
  fi

  breaking=0
  if [[ "${subject}" =~ ^[A-Za-z][A-Za-z0-9]*(\([^()]*\))?!: ]] || grep -Eq '^BREAKING[ -]CHANGE:' <<< "${body}"; then
    breaking=1
  fi

  if [ "${breaking}" = "1" ]; then
    sec_breaking+="${entry}"$'\n'
  elif [ "${type_part}" = "feat" ]; then
    sec_features+="${entry}"$'\n'
  elif [ "${type_part}" = "fix" ]; then
    sec_fixes+="${entry}"$'\n'
  else
    sec_other+="${entry}"$'\n'
  fi
done < <(git log --no-merges --format=%H "${range}" -- "${specs[@]}")

printf '## %s v%s\n\n' "${surface}" "${version}"

emit_section() {
  local title="$1" entries="$2"
  if [ -n "${entries}" ]; then
    printf '### %s\n\n%s\n' "${title}" "${entries}"
  fi
}

emit_section "Breaking changes" "${sec_breaking}"
emit_section "Features" "${sec_features}"
emit_section "Fixes" "${sec_fixes}"
if [ -z "${sec_breaking}${sec_features}${sec_fixes}${sec_other}" ]; then
  sec_other="- No changes recorded for this surface."$'\n'
fi
emit_section "Other" "${sec_other}"

prev_display="${prev_tag:-none (bootstrap)}"
printf '> Previous tag: %s\n' "${prev_display}"
printf '> Owned paths: %s\n' "${owned_printed}"

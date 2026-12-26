#!/usr/bin/env bash
# Compute the per-surface release plan.
#
# Inputs (environment):
#   SURFACES  Space-separated surfaces to plan. Default: all six
#             (receiver runner cli web-admin web-tenant web-site).
#   BUMP      auto|patch|minor|major. Default auto. Explicit bump
#             overrides the auto derivation for cut surfaces; major
#             is reachable only here.
#   FORCE     0|1. Default 0. FORCE=1 cuts even unchanged surfaces.
#   RELEASE_HEAD_SHA  Ref/SHA to plan against. Default HEAD.
#   RELEASE_ prefix matches release-notes.sh and cannot collide
#   with Actions' HEAD_REF (a workflow_run ref, not a range end).
#
# Output: one TSV line per surface, in SURFACES order:
#   surface <TAB> action(cut|skip) <TAB> new_version <TAB> tag
#   <TAB> prev_tag <TAB> reason
# Skipped surfaces leave new_version and tag empty. Reasons:
# bootstrap, changed, forced, unchanged, needs-manual-major.
#
# Rules:
# - No prior <surface>-v* tag: bootstrap cut at 0.1.0.
# - Unchanged owned paths since prev_tag and !FORCE: skip (unchanged).
#   HEAD exactly at prev_tag and !FORCE is the same case, checked first.
# - Auto bump from scoped commits: breaking (subject `!:` or a
#   BREAKING CHANGE footer) bumps minor while prev major is 0; at
#   major >= 1 a breaking change skips with needs-manual-major
#   (never auto-major; use BUMP=major). Any feat bumps minor;
#   anything else bumps patch.
# - Fail closed: a computed tag that already exists at a different
#   commit aborts the whole plan (exit 1, nothing on stdout) rather
#   than overwriting a burned tag.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=.github/scripts/release-surfaces.sh disable=SC1091
source "${SCRIPT_DIR}/release-surfaces.sh"

# Paths given to git: a trailing `/**` becomes the plain directory
# pathspec, which git matches recursively. Other paths pass through.
surface_pathspecs() {
  local surface="$1" p
  while IFS= read -r p; do
    printf '%s\n' "${p%/\*\*}"
  done < <(surface_paths "${surface}")
}

# Echo "breaking feat" flags (0/1) for commits in prev..head touching
# the surface's owned paths.
scan_range() {
  local surface="$1" prev="$2" head="$3"
  local -a specs=()
  local p
  while IFS= read -r p; do
    specs+=("${p}")
  done < <(surface_pathspecs "${surface}")
  local subjects bodies breaking=0 feat=0
  subjects="$(git log --no-merges --format=%s "${prev}..${head}" -- "${specs[@]}")"
  bodies="$(git log --no-merges --format=%B "${prev}..${head}" -- "${specs[@]}")"
  if grep -Eq '^[A-Za-z][A-Za-z0-9]*(\([^()]*\))?!:' <<< "${subjects}"; then
    breaking=1
  elif grep -Eq '^BREAKING[ -]CHANGE:' <<< "${bodies}"; then
    breaking=1
  fi
  if grep -Eq '^feat(\([^()]*\))?!?:' <<< "${subjects}"; then
    feat=1
  fi
  printf '%s %s\n' "${breaking}" "${feat}"
}

bump_version() {
  local prev_ver="$1" bump="$2" major minor patch
  IFS=. read -r major minor patch <<< "${prev_ver}"
  case "${bump}" in
    major) printf '%s.0.0\n' "$((major + 1))" ;;
    minor) printf '%s.%s.0\n' "${major}" "$((minor + 1))" ;;
    patch) printf '%s.%s.%s\n' "${major}" "${minor}" "$((patch + 1))" ;;
    *) echo "bump_version: unknown bump '${bump}'" >&2; return 1 ;;
  esac
}

# Fail-closed guard: if <tag> already exists at a commit other than
# <head_sha>, print an error naming surface+tag and return 1. Returns
# 0 when the tag is absent or already points at <head_sha>.
computed_tag_collision() {
  local surface="$1" tag="$2" head_sha="$3" existing
  if existing="$(git rev-parse --verify "refs/tags/${tag}^{commit}" 2> /dev/null)"; then
    if [ "${existing}" != "${head_sha}" ]; then
      echo "release-plan: computed tag ${tag} for surface ${surface} already exists at ${existing}, not ${head_sha}; refusing to overwrite a burned tag" >&2
      return 1
    fi
  fi
  return 0
}

plan_main() {
  local surfaces="${SURFACES:-${RELEASE_SURFACES}}"
  local bump="${BUMP:-auto}"
  local force="${FORCE:-0}"
  local head_ref="${RELEASE_HEAD_SHA:-HEAD}"

  case "${bump}" in
    auto | patch | minor | major) ;;
    *) echo "release-plan: BUMP must be auto|patch|minor|major, got '${bump}'" >&2; return 2 ;;
  esac
  case "${force}" in
    0 | 1) ;;
    *) echo "release-plan: FORCE must be 0 or 1, got '${force}'" >&2; return 2 ;;
  esac

  local head_sha
  head_sha="$(git rev-parse --verify "${head_ref}^{commit}")" || {
    echo "release-plan: cannot resolve RELEASE_HEAD_SHA '${head_ref}' to a commit" >&2
    return 2
  }

  local lines="" surface prev_tag tag new_version action reason
  # shellcheck disable=SC2086 # SURFACES is a space-separated list by contract.
  for surface in ${surfaces}; do
    surface_paths "${surface}" > /dev/null || return 1
    local -a specs=()
    local p
    while IFS= read -r p; do
      specs+=("${p}")
    done < <(surface_pathspecs "${surface}") || return 1

    # Previous tag is the highest <surface>-v* merged into the plan
    # head. Scoping to merged tags keeps a tag that exists off-head
    # (e.g. on a side branch) from becoming prev_tag, so a computed
    # tag colliding with it still reaches the fail-closed guard
    # below instead of being masked as the previous version.
    prev_tag="$(git tag --merged "${head_sha}" -l "${surface}-v*" --sort=-v:refname | head -1)"
    action="cut"
    new_version=""
    tag=""
    reason=""

    if [ -z "${prev_tag}" ]; then
      new_version="0.1.0"
      tag="${surface}-v${new_version}"
      reason="bootstrap"
    else
      local prev_sha prev_ver prev_major changed
      prev_sha="$(git rev-parse --verify "${prev_tag}^{commit}")"
      prev_ver="${prev_tag#"${surface}-v"}"
      prev_major="${prev_ver%%.*}"
      changed=0
      if [ -n "$(git diff --name-only "${prev_tag}..${head_sha}" -- "${specs[@]}")" ]; then
        changed=1
      fi

      if [ "${head_sha}" = "${prev_sha}" ] && [ "${force}" != "1" ]; then
        action="skip"
        reason="unchanged"
      elif [ "${changed}" != "1" ] && [ "${force}" != "1" ]; then
        action="skip"
        reason="unchanged"
      elif [ "${bump}" != "auto" ]; then
        new_version="$(bump_version "${prev_ver}" "${bump}")"
        tag="${surface}-v${new_version}"
        reason="changed"
        if [ "${changed}" != "1" ]; then
          reason="forced"
        fi
      else
        local breaking feat
        read -r breaking feat <<< "$(scan_range "${surface}" "${prev_tag}" "${head_sha}")"
        if [ "${breaking}" = "1" ] && [ "${prev_major}" -ge 1 ]; then
          action="skip"
          reason="needs-manual-major"
        else
          local auto_bump="patch"
          if [ "${breaking}" = "1" ] || [ "${feat}" = "1" ]; then
            auto_bump="minor"
          fi
          new_version="$(bump_version "${prev_ver}" "${auto_bump}")"
          tag="${surface}-v${new_version}"
          reason="changed"
          if [ "${changed}" != "1" ]; then
            reason="forced"
          fi
        fi
      fi
    fi

    if [ "${action}" = "cut" ]; then
      computed_tag_collision "${surface}" "${tag}" "${head_sha}" || return 1
    else
      new_version=""
      tag=""
    fi

    lines+="${surface}"$'\t'"${action}"$'\t'"${new_version}"$'\t'"${tag}"$'\t'"${prev_tag}"$'\t'"${reason}"$'\n'
  done

  printf '%s' "${lines}"
}

if [ "${BASH_SOURCE[0]:-}" = "${0:-}" ]; then
  plan_main
fi

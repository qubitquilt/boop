#!/usr/bin/env bash
# Render the GitHub release body and title for one unified version
# from its hand-authored changelog entry.
#
# Usage:
#
#   release-notes.sh <version> <out-file>
#
# Reads changelog/<version>.md in the current checkout: YAML
# frontmatter between --- lines carrying version and title, then
# the markdown body (grouped sections a human authored; see
# changelog/README.md). Writes the body to <out-file> and prints
# the title on stdout, mirroring OpenChamber's
# scripts/changelog/release-notes.mjs. Fails closed on a missing
# entry, a version mismatch, a missing or mis-sized title, or a
# body with no grouped (###) sections: a release with nothing to
# say must not ship with empty notes.
set -euo pipefail

version="${1:-}"
out_file="${2:-}"
if [ -z "${version}" ] || [ -z "${out_file}" ]; then
  echo "usage: $0 <version> <out-file>" >&2
  exit 2
fi
if ! [[ "${version}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "release-notes: '${version}' is not a <major>.<minor>.<patch> version" >&2
  exit 2
fi

entry="changelog/${version}.md"
if [ ! -f "${entry}" ]; then
  echo "release-notes: ${entry} not found; add the changelog entry before dispatching the release" >&2
  exit 1
fi

fail() {
  echo "release-notes: $1" >&2
  exit 1
}

trim() {
  local v="$1"
  v="${v#"${v%%[![:space:]]*}"}"
  v="${v%"${v##*[![:space:]]}"}"
  if [ "${#v}" -ge 2 ]; then
    case "${v}" in
      \"*\") v="${v:1:${#v}-2}" ;;
    esac
  fi
  printf '%s' "${v}"
}

body_file="$(mktemp)"
trap 'rm -f "${body_file}"' EXIT

fm_version=""
fm_title=""
seen_open=0
seen_close=0
while IFS= read -r line || [ -n "${line}" ]; do
  if [ "${seen_close}" = "0" ]; then
    if [ "${seen_open}" = "0" ]; then
      [ "${line}" = "---" ] || fail "${entry} must start with a --- frontmatter line"
      seen_open=1
      continue
    fi
    if [ "${line}" = "---" ]; then
      seen_close=1
      continue
    fi
    case "${line}" in
      version:*)
        fm_version="$(trim "${line#version:}")"
        ;;
      title:*)
        fm_title="$(trim "${line#title:}")"
        ;;
    esac
    continue
  fi
  printf '%s\n' "${line}" >> "${body_file}"
done < "${entry}"

[ "${seen_close}" = "1" ] || fail "${entry} frontmatter is not closed by a --- line"
[ "${fm_version}" = "${version}" ] \
  || fail "${entry} frontmatter version '${fm_version}' does not match requested '${version}'"
[ -n "${fm_title}" ] \
  || fail "${entry} needs a title in its front matter (two to six words naming the headline change)"
title_words="$(printf '%s' "${fm_title}" | wc -w | tr -d '[:space:]')"
if [ "${title_words}" -lt 2 ] || [ "${title_words}" -gt 6 ]; then
  fail "${entry} title '${fm_title}' is ${title_words} words; use two to six words"
fi
grep -q '^### ' "${body_file}" \
  || fail "${entry} body has no grouped (###) sections; a release with nothing to say does not ship"

mkdir -p "$(dirname "${out_file}")"
cat "${body_file}" > "${out_file}"
printf '%s\n' "${fm_title}"

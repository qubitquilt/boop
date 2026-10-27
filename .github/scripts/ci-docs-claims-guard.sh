#!/usr/bin/env bash
# BOOP-432 / #727: verify machine-checkable claims in docs match code.
#
# Three claim types are checked:
#   1. Route paths  — quoted as `/api/…` in docs, verified against the
#                     receiver's mux registrations in main.go.
#   2. Env var names — quoted as `$BOOP_…` or `BOOP_…` in docs (uppercase),
#                      verified against getenv/getenvf calls in receiver Go.
#   3. Artifact field names — quoted as `"field"` inside `apps/api/openapi.yaml`,
#                             verified against the same file's components.
#
# A claim that is absent from docs is skipped (nothing to check).
# A claim present in docs that has no code match fails the PR.
# A clean tree passes.
#
# Usage: ci-docs-claims-guard.sh [repo-root]
#
# Exit codes:
#   0  clean
#   1  a violation was found (the claim name is on stdout)
#   2  a scan could not run, so the tree is not vouched for
#
# The runner image ships: grep, sed, awk, cut, sort, uniq, tr, find (no find).
# No make, no python.  The scans use only the tools that are there.
set -euo pipefail

# repo_root defaults to the script's parent directory's parent.
REPO_ROOT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

dir_is_readable() {
  [ -d "$1" ] && [ -r "$1" ]
}

file_is_readable() {
  [ -f "$1" ] && [ -r "$1" ]
}

# Emit a GitHub annotation for a claim mismatch.
annotate() {
  local file="$1"
  local line="$2"
  local claim="$3"
  echo "::error file=${file},line=${line}::undocumented claim: ${claim}"
}

# Normalise a route pattern for comparison with documented paths.
# Replaces Go mux parameter tokens with the same placeholder.
normalise_route() {
  sed 's/{[^}]*}/<id>/g'
}

# ---------------------------------------------------------------------------
# Scan 1: Route paths in docs vs receiver mux registrations
# ---------------------------------------------------------------------------

scan_routes() {
  local docs_dir="${REPO_ROOT}/docs"
  local main_go="${REPO_ROOT}/apps/receiver/cmd/receiver/main.go"
  local hits status

  if ! dir_is_readable "${docs_dir}"; then
    echo "route scan failed (docs dir is not readable)" >&2
    return 2
  fi

  # Collect documented route paths (lines containing /api/ or /auth/).
  # Pattern: captures the path segment only (second capture group).
  local doc_routes
  doc_routes="$(grep -rnoE '(GET|POST|PUT|PATCH|DELETE|OPTIONS)[[:space:]]+(/[^[:space:](,`"]+)' "${docs_dir}" \
    | while IFS=: read -r file line match; do
        # extract just the path portion from "VERB /path"
        path="${match#* }"
        # strip trailing punctuation the regex may have captured
        printf '%s\n' "${path}" | sed 's/[,)`:]*$//'
      done \
    | sort -u)" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "route scan failed (grep exit ${status})" >&2
    return 2
  fi

  if [ -z "${doc_routes}" ]; then
    # No routes documented — nothing to check.
    return 0
  fi

  # Routes are documented; main.go must exist to verify them.
  if ! file_is_readable "${main_go}"; then
    echo "route scan failed (main.go is not readable)" >&2
    return 2
  fi

  # Collect registered routes from main.go's mux.HandleFunc calls.
  # We extract the pattern string from: mux.HandleFunc("METHOD /path", ...)
  local registered
  registered="$(grep -oE 'mux\.HandleFunc\s*\(\s*"(GET|POST|PUT|PATCH|DELETE|OPTIONS)[[:space:]]+(/[^"]+)"' "${main_go}" \
    | sed -E 's/.*"(GET|POST|PUT|PATCH|DELETE|OPTIONS)[[:space:]]+([^"]+)".*/\2/' \
    | sort -u)" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "route scan failed (grep exit ${status})" >&2
    return 2
  fi

  # Normalise both for comparison.
  local norm_doc norm_reg
  norm_doc="$(printf '%s\n' "${doc_routes}" | normalise_route | sort -u)"
  norm_reg="$(printf '%s\n' "${registered}" | normalise_route | sort -u)"

  # Each documented path must appear in the registered set.
  local ok=0
  while IFS= read -r route; do
    [ -z "${route}" ] && continue
    # normalised form
    norm_route="$(printf '%s\n' "${route}" | normalise_route)"
    if ! printf '%s\n' "${norm_reg}" | grep -qxF "${norm_route}"; then
      # Find the original (unnormalised) line in the docs for the annotation.
      local src
      src="$(grep -rnE '(GET|POST|PUT|PATCH|DELETE|OPTIONS)[[:space:]]+'"${route}"'' "${docs_dir}" \
        | head -1)" || true
      if [ -n "${src}" ]; then
        file="${src%%:*}"
        linenum="${src#*:}"
        linenum="${linenum%%:*}"
      else
        file="docs"
        linenum=1
      fi
      annotate "${file}" "${linenum}" "${route}"
      ok=1
    fi
  done <<< "${doc_routes}"

  return "${ok}"
}

# ---------------------------------------------------------------------------
# Scan 2: Env var names in docs vs receiver Go source
# ---------------------------------------------------------------------------

scan_env_vars() {
  local docs_dir="${REPO_ROOT}/docs"
  local receiver_dir="${REPO_ROOT}/apps/receiver"
  local hits status

  if ! dir_is_readable "${docs_dir}"; then
    echo "env-var scan failed (docs dir is not readable)" >&2
    return 2
  fi

  # Documented BOOP_ env vars: $BOOP_... or just BOOP_... (uppercase, start BOOP_).
  # We look for the bare name (without $) to match the getenv calls.
  local doc_vars
  doc_vars="$(grep -rhoE '\$BOOP_[A-Z_][A-Z0-9_]*|BOOP_[A-Z_][A-Z0-9_]*' "${docs_dir}" \
    | sed 's/^\$//' \
    | sort -u)" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "env-var scan failed (grep exit ${status})" >&2
    return 2
  fi

  # Nothing documented → nothing to check.
  if [ -z "${doc_vars}" ]; then
    return 0
  fi

  # doc vars exist: receiver dir must be present to verify them.
  if ! dir_is_readable "${receiver_dir}"; then
    echo "env-var scan failed (receiver dir is not readable)" >&2
    return 2
  fi

  # Code-registered vars: the set of names passed to getenv/getenvf/os.Getenv
  # in the receiver.  We exclude the retired OIDC keys that are deliberately
  # not read (they are documented as gone but still appear in docs as context).
  local code_vars
  code_vars="$(grep -rhoE 'getenv\s*\(\s*"BOOP_[A-Z_][A-Z0-9_]*"' "${receiver_dir}" \
    | sed -E 's/.*"BOOP_([A-Z_][A-Z0-9_]*)".*/BOOP_\1/' \
    | sort -u)" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "env-var scan failed (grep exit ${status})" >&2
    return 2
  fi

  local ok=0
  while IFS= read -r var; do
    [ -z "${var}" ] && continue
    # The retired OIDC vars are documented context but not read by the binary.
    case "${var}" in
      BOOP_ADMIN_OIDC_ISSUER|BOOP_ADMIN_OIDC_CLIENT_ID|BOOP_ADMIN_OIDC_CLIENT_SECRET|BOOP_ADMIN_OIDC_REDIRECT_URL)
        continue
        ;;
    esac
    if ! printf '%s\n' "${code_vars}" | grep -qxF "${var}"; then
      # Find the line in the docs for the annotation.
      local src
      src="$(grep -rnE '\$?'"${var}"'|BOOP_' "${docs_dir}" | head -1)" || true
      if [ -n "${src}" ]; then
        file="${src%%:*}"
        linenum="${src#*:}"
        linenum="${linenum%%:*}"
      else
        file="docs"
        linenum=1
      fi
      annotate "${file}" "${linenum}" "${var}"
      ok=1
    fi
  done <<< "${doc_vars}"

  return "${ok}"
}

# ---------------------------------------------------------------------------
# Scan 3: Artifact field names in docs vs openapi.yaml components
# ---------------------------------------------------------------------------

scan_artifact_fields() {
  local openapi="${REPO_ROOT}/apps/api/openapi.yaml"
  local docs_dir="${REPO_ROOT}/docs"
  local hits status

  if ! dir_is_readable "${docs_dir}"; then
    echo "artifact-field scan failed (docs dir is not readable)" >&2
    return 2
  fi

  # Documented artifact fields: quoted "fieldName" strings found in docs
  # that look like OpenAPI schema field names (camelCase or snake_case).
  local doc_fields
  doc_fields="$(grep -rhoE '"[a-z][a-z0-9_]*"' "${docs_dir}" \
    | tr -d '"' \
    | sort -u)" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "artifact-field scan failed (grep exit ${status})" >&2
    return 2
  fi

  if [ -z "${doc_fields}" ]; then
    # No fields documented — nothing to check.
    return 0
  fi

  # Fields are documented; openapi.yaml must exist to verify them.
  if ! file_is_readable "${openapi}"; then
    echo "artifact-field scan failed (openapi.yaml is not readable)" >&2
    return 2
  fi

  # Fields declared in openapi.yaml's components/schemas.
  # Schema name lines have 4 spaces of indentation ("    SchemaName:");
  # property lines have 8+ spaces ("        fieldName:").
  local schema_fields
  schema_fields="$(awk '
    /^components:/ { in_components = 1; next }
    in_components && /^  schemas:/ { in_schemas = 1; next }
    # Schema name line (4-space indent)
    in_schemas && /^    [a-zA-Z]/ && /:$/ {
      prev_schema = $0
      sub(/:$/, "", prev_schema)
      next
    }
    # Property line (8-space indent or more inside a schema)
    in_schemas && prev_schema != "" && /^        [a-zA-Z]/ && /:/ {
      sub(/:$/, "", $0)
      sub(/^[[:space:]]+/, "", $0)
      print $0
    }
  ' "${openapi}" \
    | sort -u)" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "artifact-field scan failed (awk exit ${status})" >&2
    return 2
  fi

  local ok=0
  while IFS= read -r field; do
    [ -z "${field}" ] && continue
    if ! printf '%s\n' "${schema_fields}" | grep -qxF "${field}"; then
      local src
      src="$(grep -rn '"'"${field}"'"' "${docs_dir}" | head -1)" || true
      if [ -n "${src}" ]; then
        file="${src%%:*}"
        linenum="${src#*:}"
        linenum="${linenum%%:*}"
      else
        file="docs"
        linenum=1
      fi
      annotate "${file}" "${linenum}" "${field}"
      ok=1
    fi
  done <<< "${doc_fields}"

  return "${ok}"
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

main() {
  local overall=0 rc hits

  rc=0; hits="$(scan_routes 2>&1)" || rc=$?
  if [ "${rc}" -eq 1 ]; then
    printf '%s\n' "${hits}"
    overall=1
  elif [ "${rc}" -ne 0 ]; then
    echo "::error::the route-path scan could not run (exit ${rc}); the guard cannot vouch for the docs"
    [ "${overall}" -eq 0 ] && overall=2
  fi

  rc=0; hits="$(scan_env_vars 2>&1)" || rc=$?
  if [ "${rc}" -eq 1 ]; then
    printf '%s\n' "${hits}"
    overall=1
  elif [ "${rc}" -ne 0 ]; then
    echo "::error::the env-var scan could not run (exit ${rc}); the guard cannot vouch for the docs"
    [ "${overall}" -eq 0 ] && overall=2
  fi

  rc=0; hits="$(scan_artifact_fields 2>&1)" || rc=$?
  if [ "${rc}" -eq 1 ]; then
    printf '%s\n' "${hits}"
    overall=1
  elif [ "${rc}" -ne 0 ]; then
    echo "::error::the artifact-field scan could not run (exit ${rc}); the guard cannot vouch for the docs"
    [ "${overall}" -eq 0 ] && overall=2
  fi

  if [ "${overall}" -eq 0 ]; then
    echo "All documented claims verified against code."
  fi
  exit "${overall}"
}

if [ "${BASH_SOURCE[0]}" = "${0}" ]; then
  main "$@"
fi

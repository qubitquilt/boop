#!/usr/bin/env bash
# BOOP-432 / #727: verify machine-checkable claims in docs match code.
#
# Three claim types are checked:
#   1. Route paths — a docs line pairing a verb (GET, POST, …) with a path in
#      a receiver namespace (/api/, /auth/, /webhook/, /health, /metrics) is
#      a claim about a receiver route, verified against the receiver's route
#      registrations: the `mux.HandleFunc("VERB /path", …)` literals plus the
#      `XxxPath = "/path"` constants those calls reference.  Table cells and
#      brace-shorthand count: `GET/POST | /api/x`, `{pause,resume}`, and
#      `[/series]` optional brackets are all read as claims.  A claim
#      matches a registered route when the segment structures agree and a
#      `<param>`/`{param}` segment matches any single segment, so docs
#      naming a concrete instance of a parameterized route (…/secrets/
#      openrouter for …/secrets/{kind}) verify.  The verb is the claim
#      anchor, not part of the comparison.  GitHub REST URLs (/orgs, /repos,
#      /user) are not receiver claims and are excluded by the namespace
#      anchor; the receiver's web proxy rewrite (/dashboard) has no mux
#      registration and is likewise out of scope.  Historical docs (plans/,
#      adrs/, design/) do not make claims.  The public Mintlify pages under
#      public-docs/ (*.mdx) make the same route and env-var claims and are
#      scanned when that directory exists.
#   2. Env var names — a docs mention of `BOOP_*` (uppercase) outside
#      plans/, adrs/, design/ claims that the codebase consumes that var.
#      Verified against any occurrence of the name in receiver/CLI Go,
#      runner TypeScript, or the web apps, plus the runner's flag-key
#      registry (flags.ts holds the bare keys).  Prefix-shaped mentions
#      (BOOP_AGENT_*) are not names.  Vars documented as gone (the retired
#      OIDC keys, the removed no-status-comment flag) and manifest keys
#      injected under different env names (RustFS public endpoint and
#      bucket retention) are excluded — see the lists.
#   3. Artifact field names — `docs/artifacts.md` is the designated registry
#      for claims about openapi schema fields: a quoted `"field"` there
#      claims the field exists in components/schemas.  The file is absent
#      today, so this scan skips until such a registry exists; a quoted word
#      anywhere else in docs is prose, not a claim (the finding-bundle
#      example in runner.md is a runner-internal shape, not an openapi one).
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
# The runner image ships: grep, sed, awk, cut, sort, uniq, tr (no make, no
# python).  The scans use only the tools that are there, and each grep's
# status is captured on its own, so fail-closed does not lean on an
# inherited pipefail.

# repo_root defaults to the repository root, two levels above this script
# (.github/scripts/..).  The default is resolved without reference to any
# positional argument: when this file is sourced, $1 belongs to the caller.
# An explicit root from the command line is applied in the execute block
# below.  The contract test pins both this no-argument default and the
# CLI override.
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

dir_is_readable() {
  [ -d "$1" ] && [ -r "$1" ]
}

file_is_readable() {
  [ -f "$1" ] && [ -r "$1" ]
}

# Emit a GitHub annotation for an unmatched claim.
annotate() {
  local file="$1"
  local line="$2"
  local claim="$3"
  echo "::error file=${file},line=${line}::docs claim \"${claim}\" but the code does not have it"
}

# Normalize a route path for comparison: strip a query string, then turn
# {param} and <param> placeholders into <P>.
normalise_route() {
  sed -E 's/\?.*$//; s/\{[^/}]*\}/<P>/g; s/<[^\/>]*>/<P>/g'
}

# Strip an unbalanced bracket fragment: `/api/x[/series` (a bracket whose
# close was swallowed by a table cell) claims only `/api/x`.
strip_unbalanced_bracket() {
  local p
  while IFS= read -r p; do
    case "${p}" in
      *']'*) printf '%s\n' "${p}" ;;
      *'['*) printf '%s\n' "${p%%\[*}" ;;
      *) printf '%s\n' "${p}" ;;
    esac
  done
}

# Emit the variants of a route path that uses optional-bracket notation:
# X[/Y] claims both X and X/Y; X[-Y] claims both X and X-Y (a suffix, not a
# segment).
route_variants() {
  local p base inner
  while IFS= read -r p; do
    case "${p}" in
      *'['*']'*)
        base="${p%%\[*}"
        inner="${p#*\[}"
        inner="${inner%\]*}"
        printf '%s\n' "${base}"
        case "${inner}" in
          /*) printf '%s/%s\n' "${base}" "${inner#\/}" ;;
          *)  printf '%s%s\n'   "${base}" "${inner}" ;;
        esac
        ;;
      *) printf '%s\n' "${p}" ;;
    esac
  done
}

# A route claim pairs a verb with a receiver-namespace path.  The separator
# between them may be table syntax: `GET/POST | \`/api/x\``.
ROUTE_VERB='(GET|POST|PUT|PATCH|DELETE|OPTIONS)'
ROUTE_NS='/(api|auth|webhook)/[^[:space:]`"()]*|/(health|metrics)[^[:space:]`"()]*'
ROUTE_PAIR="${ROUTE_VERB}[[:space:]|/\`]*${ROUTE_NS}"

# match_path CLAIMED REGISTERED — succeed when the two normalized paths have
# the same segment count and every segment pair is equal, with <P> on either
# side matching any single segment.
match_path() {
  local claimed="$1" registered="$2"
  local -a ca ra
  local oldIFS="${IFS}"
  IFS='/'
  read -ra ca <<< "${claimed#/}"
  read -ra ra <<< "${registered#/}"
  IFS="${oldIFS}"
  [ "${#ca[@]}" -eq "${#ra[@]}" ] || return 1
  local i
  for i in "${!ca[@]}"; do
    [ "${ca[i]}" = "${ra[i]}" ] && continue
    [ "${ca[i]}" = '<P>' ] || [ "${ra[i]}" = '<P>' ] || return 1
  done
  return 0
}

# claim_matches_route CLAIMED REGISTERED — exact/placeholder shape, or a
# prefix-family claim (`/auth/*`, `/api/internal/`) matching any registered
# route under that prefix.
claim_matches_route() {
  local claimed="$1" registered="$2"
  case "${claimed}" in
    *'/*')
      local prefix="${claimed%/\*}/"
      [ "${#prefix}" -gt 1 ] || return 1
      case "${registered}" in
        "${prefix}"*) return 0 ;;
      esac
      return 1
      ;;
    */)
      [ "${#claimed}" -gt 1 ] || return 1
      case "${registered}" in
        "${claimed}"*) return 0 ;;
      esac
      return 1
      ;;
  esac
  match_path "${claimed}" "${registered}"
}

# ---------------------------------------------------------------------------
# Scan 1: Route paths in docs vs receiver mux registrations
# ---------------------------------------------------------------------------

scan_routes() {
  local root="${1:-${REPO_ROOT}}"
  local docs_dir="${root}/docs"
  local receiver_dir="${root}/apps/receiver"
  local records status

  if ! dir_is_readable "${docs_dir}"; then
    echo "route scan failed (docs dir is not readable)" >&2
    return 2
  fi

  # Collect claim lines with file:line in one pass, so each annotation names
  # the actual claim site.  Historical docs do not make claims.  The public
  # Mintlify pages under public-docs/ (*.mdx) make the same claims and are
  # scanned when that directory exists (fixture roots omit it).
  records="$(grep -rnI --include='*.md' -E "${ROUTE_PAIR}" "${docs_dir}" 2>/dev/null \
    | grep -vE '/(plans|adrs|design)/')" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "route scan failed (grep exit ${status})" >&2
    return 2
  fi
  local public_dir="${root}/public-docs"
  if dir_is_readable "${public_dir}"; then
    local pub_records
    status=0
    pub_records="$(grep -rnI --include='*.md' --include='*.mdx' -E "${ROUTE_PAIR}" "${public_dir}" 2>/dev/null)" || status=$?
    if [ "${status:-0}" -gt 1 ]; then
      echo "route scan failed (public-docs grep exit ${status})" >&2
      return 2
    fi
    records="$(printf '%s\n%s\n' "${records}" "${pub_records}")"
  fi

  # Claim index: one line per claimed route variant,
  # `<normalized-path>\t<file>\t<line>\t<raw-path>`, first site wins.
  local index
  index="$(printf '%s\n' "${records}" \
    | while IFS= read -r rec; do
        local file line content paths p norm
        file="${rec%%:*}"
        rec="${rec#*:}"
        line="${rec%%:*}"
        content="${rec#*:}"
        paths="$(printf '%s\n' "${content}" | grep -oE "${ROUTE_NS}" 2>/dev/null)" || true
        [ -n "${paths}" ] || continue
        while IFS= read -r p; do
          p="${p%%\?*}"
          p="$(printf '%s\n' "${p}" | sed -E 's/[.,;:)]+$//')"
          norm="$(printf '%s\n' "${p}" \
            | strip_unbalanced_bracket | route_variants | normalise_route)"
          printf '%s\n' "${norm}" | while IFS= read -r v; do
            [ -n "${v}" ] && printf '%s\t%s\t%s\t%s\n' "${v}" "${file}" "${line}" "${p}"
          done
        done <<< "${paths}"
      done \
    | awk -F'\t' '!seen[$1]++')" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "route scan failed (sed exit ${status})" >&2
    return 2
  fi

  # Nothing claimed → nothing to check.
  local claimed_paths
  claimed_paths="$(printf '%s\n' "${index}" | cut -f1)"
  if [ -z "${claimed_paths}" ]; then
    return 0
  fi

  if ! dir_is_readable "${receiver_dir}"; then
    echo "route scan failed (receiver dir is not readable)" >&2
    return 2
  fi

  # Read shipped Go source separately from parsing so read failures cannot
  # disappear behind a successful pipeline. Test fixtures are not live routes.
  local source paths module=""
  if [ -f "${receiver_dir}/go.mod" ]; then
    module="$(sed -nE 's/^module[[:space:]]+([^[:space:]]+).*$/\1/p' "${receiver_dir}/go.mod")" || return 2
    [ -n "${module}" ] || return 2
  fi
  status=0
  source="$(grep -rH '^' "${receiver_dir}" --include='*.go' --exclude='*_test.go' 2>/dev/null)" || status=$?
  if [ "${status}" -gt 1 ]; then
    echo "route scan failed (grep exit ${status})" >&2
    return 2
  fi

  # Recognise Handle/HandleFunc first arguments on dotted identifier receivers:
  # "VERB /path" and "VERB "+pkg.XxxPath (or a local XxxPath).
  # Join definitions by source directory and references by file-local imports,
  # never by a mention in a redirect, handler argument, comment or raw string.
  # This is a source-shape scan, not a Go evaluator; unsupported expressions
  # do not add routes. Preserve quoted paths while stripping Go comments.
  paths="$(awk -v root="${receiver_dir}/" -v module="${module}" '
    BEGIN { rune = sprintf("%c", 39) }
    {
      file = substr($0, 1, index($0, ":") - 1)
      $0 = substr($0, index($0, ":") + 1)
      if (file != previous) {
        block = raw = inimport = open_call = 0; pending = ""
        previous = file
      }
      dir = file; sub(/\/[^\/]*$/, "", dir)
      rel = substr(dir, length(root) + 1)
      identity = module
      if (rel != "") identity = identity "/" rel
      code = ""; quoted = 0
      for (i = 1; i <= length($0); i++) {
        c = substr($0, i, 1); pair = substr($0, i, 2)
        if (block) {
          if (pair == "*/") { block = 0; i++; code = code " " }
        } else if (raw) {
          if (c == "`") raw = 0
        } else if (quoted) {
          code = code c
          if (c == "\\") { code = code substr($0, ++i, 1) }
          else if (c == quoted) quoted = 0
        } else if (pair == "//") { break
        } else if (pair == "/*") { block = 1; i++
        } else if (c == "`") { raw = 1; code = code " "
        } else {
          code = code c
          if (c == "\"" || c == rune) quoted = c
        }
      }
      if (code ~ /^[[:space:]]*package[[:space:]]+/) {
        pkg = code; sub(/^[[:space:]]*package[[:space:]]+/, "", pkg)
        sub(/[[:space:];].*$/, "", pkg)
        packages[identity] = pkg
      }
      entry = code
      if (entry ~ /^[[:space:]]*import[[:space:]]*\(/) { inimport = 1; next }
      if (inimport && entry ~ /^[[:space:]]*\)/) { inimport = 0; next }
      if (inimport || entry ~ /^[[:space:]]*import[[:space:]]+/) {
        sub(/^[[:space:]]*import[[:space:]]+/, "", entry)
        if (entry ~ /^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*[[:space:]]+)?"[^"]+"[[:space:]]*$/) {
          target = entry; sub(/^[^"]*"/, "", target); sub(/".*$/, "", target)
          alias = entry; sub(/".*$/, "", alias); gsub(/[[:space:]]/, "", alias)
          imports[file SUBSEP target] = alias
        }
      }
      if (code ~ /^[[:space:]]*(const[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*Path[[:space:]]*=[[:space:]]*"\/[^\"]*"[[:space:]]*;?[[:space:]]*$/) {
        name = code; sub(/^[[:space:]]*(const[[:space:]]+)?/, "", name)
        sub(/[[:space:]]*=.*/, "", name)
        path = code; sub(/^[^"]*"/, "", path); sub(/".*$/, "", path)
        constants[identity SUBSEP name] = path
      }
      if (code ~ /^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*([[:space:]]*\.[[:space:]]*[A-Za-z_][A-Za-z0-9_]*)*[[:space:]]*\.[[:space:]]*Handle(Func)?[[:space:]]*\(/) {
        # net/http package calls and DefaultServeMux methods register on the
        # unserved default mux. This name-based exclusion does not resolve Go
        # lexical scopes: a local mux shadowing the import alias is unsupported
        # and remains excluded (fail closed). Use a distinct mux identifier.
        receiver = code; sub(/\.[[:space:]]*Handle(Func)?[[:space:]]*\(.*/, "", receiver)
        gsub(/[[:space:]]/, "", receiver)
        httpkey = file SUBSEP "net/http"
        if (httpkey in imports) {
          httpalias = imports[httpkey]
          if (httpalias == "") httpalias = "http"
          if (receiver == httpalias || receiver == httpalias ".DefaultServeMux") {
            open_call = 0; pending = ""; next
          }
        }
        open_call = 1
        pending = code; sub(/^[^(]*\([[:space:]]*/, "", pending)
      } else if (open_call) { pending = pending " " code }
      if (!open_call || pending !~ /,/) next
      arg = pending; sub(/,.*/, "", arg); pending = ""; open_call = 0
      sub(/^[[:space:]]*/, "", arg); sub(/[[:space:]]*$/, "", arg)
      if (arg ~ /^"(GET|POST|PUT|PATCH|DELETE|OPTIONS)[[:space:]]+\/[^\"]+"$/) {
        sub(/^"[^[:space:]]+[[:space:]]+/, "", arg); sub(/"$/, "", arg)
        print arg
      } else if (arg ~ /^"(GET|POST|PUT|PATCH|DELETE|OPTIONS)[[:space:]]+"[[:space:]]*\+[[:space:]]*([A-Za-z_][A-Za-z0-9_]*\.)?[A-Za-z_][A-Za-z0-9_]*Path$/) {
        sub(/^[^+]*\+[[:space:]]*/, "", arg)
        if (arg !~ /\./) localrefs[identity SUBSEP arg] = 1
        else references[file SUBSEP arg] = 1
      }
    }
    END {
      for (ref in localrefs) if (ref in constants) print constants[ref]
      for (ref in references) {
        split(ref, parts, SUBSEP); split(parts[2], symbol, ".")
        for (imp in imports) {
          split(imp, binding, SUBSEP)
          if (binding[1] != parts[1]) continue
          alias = imports[imp]
          if (alias == "") alias = packages[binding[2]]
          key = binding[2] SUBSEP symbol[2]
          if (alias == symbol[1] && key in constants) print constants[key]
        }
      }
    }
  ' <<< "${source}")" || {
    echo "route scan failed (awk could not extract registrations)" >&2
    return 2
  }

  local registered
  registered="$(printf '%s\n' "${paths}" \
    | strip_unbalanced_bracket | route_variants | normalise_route | sort -u)" || {
    echo "route scan failed (route normalization failed)" >&2
    return 2
  }

  local ok=0 route matched reg site
  while IFS= read -r route; do
    [ -z "${route}" ] && continue
    matched=0
    while IFS= read -r reg; do
      [ -z "${reg}" ] && continue
      if claim_matches_route "${route}" "${reg}"; then
        matched=1
        break
      fi
    done <<< "${registered}"
    if [ "${matched}" -eq 0 ]; then
      site="$(printf '%s\n' "${index}" | awk -F'\t' -v r="${route}" '$1 == r {print $2 "\t" $3; exit}')"
      if [ -n "${site}" ]; then
        annotate "${site%%$'\t'*}" "${site##*$'\t'}" "${route}"
      else
        annotate "docs" "1" "${route}"
      fi
      ok=1
    fi
  done <<< "${claimed_paths}"

  return "${ok}"
}

# ---------------------------------------------------------------------------
# Scan 2: Env var names in docs vs code that consumes them
# ---------------------------------------------------------------------------

# Vars documented as gone: the docs name them as context, the code must not
# read them.  docs/webhook-contract.md and docs/secrets.md say so.
RETIRED_VARS='
BOOP_ADMIN_OIDC_ISSUER
BOOP_ADMIN_OIDC_CLIENT_ID
BOOP_ADMIN_OIDC_CLIENT_SECRET
BOOP_ADMIN_OIDC_REDIRECT_URL
BOOP_NO_STATUS_COMMENT
'

# k8s injects these keys under unprefixed env names in
# apps/k8s/base/deployment.yaml. The public endpoint is an ExternalSecret
# key; retention is a rustfs-config ConfigMap key, consumed as
# RUSTFS_BUCKET_RETENTION_DAYS by the receiver (and RETENTION_DAYS by
# the bootstrap Job). These BOOP_ names are not code-read env vars.
REINJECT_VARS='
BOOP_RUSTFS_PUBLIC_ENDPOINT
BOOP_RUSTFS_BUCKET_RETENTION_DAYS
'

scan_env_vars() {
  local root="${1:-${REPO_ROOT}}"
  local docs_dir="${root}/docs"
  local flags_ts="${root}/apps/runner/src/lib/flags.ts"
  local records status

  if ! dir_is_readable "${docs_dir}"; then
    echo "env-var scan failed (docs dir is not readable)" >&2
    return 2
  fi

  # Collect BOOP_ mentions with file:line in one pass.  Historical docs do
  # not make claims.  Public Mintlify pages (*.mdx under public-docs/) are
  # scanned too when that directory exists.
  records="$(grep -rnI --include='*.md' -oE '\$?BOOP_[A-Z][A-Z0-9_]*' "${docs_dir}" 2>/dev/null)" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "env-var scan failed (grep exit ${status})" >&2
    return 2
  fi
  local public_dir="${root}/public-docs"
  if dir_is_readable "${public_dir}"; then
    local pub_records
    status=0
    pub_records="$(grep -rnI --include='*.md' --include='*.mdx' -oE '\$?BOOP_[A-Z][A-Z0-9_]*' "${public_dir}" 2>/dev/null)" || status=$?
    if [ "${status:-0}" -gt 1 ]; then
      echo "env-var scan failed (public-docs grep exit ${status})" >&2
      return 2
    fi
    records="$(printf '%s\n%s\n' "${records}" "${pub_records}")"
  fi
  records="$(printf '%s\n' "${records}" | grep -vE '/(plans|adrs|design)/')" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "env-var scan failed (grep exit ${status})" >&2
    return 2
  fi

  # Claim index: `<var>\t<file>\t<line>`, first site wins.  Strip $, drop
  # prefix-shaped mentions (BOOP_AGENT_*), which are not names.
  local index claimed_vars
  index="$(printf '%s\n' "${records}" \
    | awk -F: '{ var = $NF; sub(/^\$/, "", var); if (var !~ /_$/ && var != "BOOP_") print var "\t" $1 "\t" $2 }' \
    | awk -F'\t' '!seen[$1]++')" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "env-var scan failed (awk exit ${status})" >&2
    return 2
  fi
  claimed_vars="$(printf '%s\n' "${index}" | cut -f1)"

  # Nothing claimed → nothing to check.
  if [ -z "${claimed_vars}" ]; then
    return 0
  fi

  # Code-registered vars: the name appearing anywhere in shipped source
  # (receiver/CLI Go, runner TypeScript, web apps), plus the runner's
  # flag-key registry.  Claims exist, so the primary code tree must be
  # present to verify them; optional trees are searched only when they
  # exist.  One grep over all trees so its status is capturable.
  if ! dir_is_readable "${root}/apps/receiver"; then
    echo "env-var scan failed (receiver dir is not readable)" >&2
    return 2
  fi
  local search_dirs="" d
  for d in "${root}/apps/receiver" "${root}/apps/runner/src" \
           "${root}/apps/web-admin" "${root}/apps/web-tenant" "${root}/apps/web-site"; do
    [ -d "${d}" ] && search_dirs="${search_dirs} ${d}"
  done
  local code_vars
  code_vars="$(grep -rhoE 'BOOP_[A-Z][A-Z0-9_]*' ${search_dirs} \
    --include='*.go' --include='*.ts' --include='*.mjs' --include='*.mts' \
    --exclude-dir=node_modules 2>/dev/null | sort -u)" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "env-var scan failed (grep exit ${status})" >&2
    return 2
  fi
  if file_is_readable "${flags_ts}"; then
    local key_vars
    key_vars="$(printf '%s\n' "${claimed_vars}" \
      | sed -E 's/^BOOP_(.*)$/\1/' | tr 'A-Z_' 'a-z_' | sort -u \
      | while IFS= read -r key; do
          # Fixed string, quote-delimited.  Defense in depth rather than a
          # live hazard: keys are BOOP_ claims lowercased, so they hold only
          # letters, digits, and underscores, and the surrounding quotes
          # keep a key from matching a longer entry that contains it.
          if grep -qF "\"${key}\"" "${flags_ts}" 2>/dev/null; then
            printf 'BOOP_%s\n' "$(printf '%s' "${key}" | tr 'a-z_' 'A-Z_')"
          fi
        done)" || status=$?
    if [ "${status:-0}" -gt 1 ]; then
      echo "env-var scan failed (grep exit ${status})" >&2
      return 2
    fi
    code_vars="$(printf '%s\n%s\n' "${code_vars}" "${key_vars}" | sort -u)"
  fi

  local ok=0 var site
  while IFS= read -r var; do
    [ -z "${var}" ] && continue
    # Exact-entry comparisons: a substring test would exempt a claim like
    # BOOP_ADMIN_OIDC because a longer retired name contains it. Both
    # membership tests below are `case` over newline-wrapped lists rather
    # than a pipe into `grep -q`: grep exits on its first match, and a
    # match early in a list that printf emits in stdio-sized chunks kills
    # the writer with SIGPIPE — under pipefail the pipeline then reads as
    # failed, and a var the code HAS was reported as missing (the PR #738
    # guard run: BOOP_CHUNK_MAX_FILES). A case has no pipe to break, and
    # the newline boundaries keep the exact-entry semantics.
    case "
${RETIRED_VARS}${REINJECT_VARS}
" in
      *"
${var}
"*) continue ;;
    esac
    case "
${code_vars}
" in
      *"
${var}
"*) ;;
      *)
        site="$(printf '%s\n' "${index}" | awk -F'\t' -v v="${var}" '$1 == v {print $2 "\t" $3; exit}')"
        if [ -n "${site}" ]; then
          annotate "${site%%$'\t'*}" "${site##*$'\t'}" "${var}"
        else
          annotate "docs" "1" "${var}"
        fi
        ok=1
        ;;
    esac
  done <<< "${claimed_vars}"

  return "${ok}"
}

# ---------------------------------------------------------------------------
# Scan 3: Artifact field names in docs/artifacts.md vs openapi components
# ---------------------------------------------------------------------------

scan_artifact_fields() {
  local root="${1:-${REPO_ROOT}}"
  local openapi="${root}/apps/api/openapi.yaml"
  local registry="${root}/docs/artifacts.md"
  local status

  # docs/artifacts.md is the designated registry for artifact-field claims.
  # Absent → nothing to check.  (A quoted word anywhere else in docs is
  # prose, not a claim.)
  if ! file_is_readable "${registry}"; then
    return 0
  fi

  if ! file_is_readable "${openapi}"; then
    echo "artifact-field scan failed (openapi.yaml is not readable)" >&2
    return 2
  fi

  # Documented fields: quoted "fieldName" tokens, with file:line.  -H keeps
# the filename in the output even though the grep runs on a single file.
  local records
  records="$(grep -HrnI -oE '"[a-zA-Z][a-zA-Z0-9_]*"' "${registry}" 2>/dev/null)" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "artifact-field scan failed (grep exit ${status})" >&2
    return 2
  fi

  # Claim index: `<field>\t<file>\t<line>`, first site wins.
  local index claimed_fields
  index="$(printf '%s\n' "${records}" \
    | awk -F: '{ field = $NF; gsub(/"/, "", field); print field "\t" $1 "\t" $2 }' \
    | awk -F'\t' '!seen[$1]++')" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "artifact-field scan failed (awk exit ${status})" >&2
    return 2
  fi
  claimed_fields="$(printf '%s\n' "${index}" | cut -f1)"

  if [ -z "${claimed_fields}" ]; then
    return 0
  fi

  # Fields declared in openapi.yaml's components/schemas: the direct property
  # keys under each schema's properties block.  The real file uses two-space
  # list indents and inline `key: { … }` property values.
  local schema_fields
  schema_fields="$(awk '
    /^components:/ { inc = 1; next }
    inc && /^ +schemas:/ { ins = 1; next }
    ins && /^ +properties:$/ {
      indent = 0; c = $0
      while (substr(c, 1, 1) == " ") { indent++; c = substr(c, 2) }
      pindent = indent; inprops = 1; next
    }
    inprops {
      indent = 0; line = $0
      while (substr(line, 1, 1) == " ") { indent++; line = substr(line, 2) }
      if (line == "") next
      if (indent <= pindent) { inprops = 0; next }
      if (indent == pindent + 2 && line ~ /^[A-Za-z][A-Za-z0-9_]*:/) {
        sub(/:.*/, "", line)
        print line
      }
    }
  ' "${openapi}" 2>/dev/null | sort -u)" || status=$?
  if [ "${status:-0}" -gt 1 ]; then
    echo "artifact-field scan failed (awk exit ${status})" >&2
    return 2
  fi

  local ok=0 field site
  while IFS= read -r field; do
    [ -z "${field}" ] && continue
    # Same membership idiom as the env-var scan: a `case` over the
    # newline-wrapped list, not a pipe into `grep -q` (see the note
    # above — SIGPIPE under pipefail misread a match as a miss).
    case "
${schema_fields}
" in
      *"
${field}
"*) ;;
      *)
        site="$(printf '%s\n' "${index}" | awk -F'\t' -v f="${field}" '$1 == f {print $2 "\t" $3; exit}')"
        if [ -n "${site}" ]; then
          annotate "${site%%$'\t'*}" "${site##*$'\t'}" "${field}"
        else
          annotate "docs/artifacts.md" "1" "${field}"
        fi
        ok=1
        ;;
    esac
  done <<< "${claimed_fields}"

  return "${ok}"
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

main() {
  local violations=0 errors=0 rc hits
  local entry fn label

  for entry in scan_routes:route-path scan_env_vars:env-var scan_artifact_fields:artifact-field; do
    fn="${entry%%:*}"
    label="${entry#*:}"
    rc=0; hits="$("${fn}" 2>&1)" || rc=$?
    if [ "${rc}" -eq 1 ]; then
      printf '%s\n' "${hits}"
      violations=1
    elif [ "${rc}" -ne 0 ]; then
      echo "::error::the ${label} scan could not run (exit ${rc}); the guard cannot vouch for the docs"
      errors=1
    fi
  done

  # A scan that could not run outranks a violation: the guard cannot vouch
  # for the tree, so the run must read as broken, not merely red.
  if [ "${errors}" -eq 1 ]; then
    exit 2
  elif [ "${violations}" -eq 1 ]; then
    exit 1
  fi
  echo "All documented claims verified against code."
}

if [ "${BASH_SOURCE[0]}" = "${0}" ]; then
  # The scans are sourceable; the errexit/nounset/pipefail set belongs to the
  # executed run only, so a consumer that sources this file inherits nothing.
  set -euo pipefail
  # An explicit root is a CLI concern only: the file-scope default ignores
  # positional arguments so a sourced consumer's $1 can never become the root.
  if [ "$#" -gt 0 ]; then
    if [ -z "$1" ]; then
      echo "usage: ci-docs-claims-guard.sh [repo-root] (an empty repo-root argument is an error)" >&2
      exit 2
    fi
    REPO_ROOT="$1"
  fi
  main
fi
#!/usr/bin/env bash
# Contract test for ci-docs-claims-guard.sh.
#
# Tests the three claim types:
#   1. claim present in docs → passes when code has it
#   2. claim present in docs → fails with claim name when code is missing it
#   3. claim absent from docs → scan skips (clean)
#
# Plus regression cases (PR #738, review B1) for the membership path on
# lists larger than the pipe buffer: a claimed var/field that sorts early
# in a big code list must verify, not be reported missing. With the old
# piped `grep -q` check this shape was a SIGPIPE race under pipefail (a
# match killed the writer mid-list, reading as a miss); the case idiom
# cannot fail this way, and the fixture size makes the old failure
# deterministic rather than probabilistic.
#
# Each scan's fail-closed path (exit 2) is exercised individually by
# sourcing the script and calling each scan function directly.
set -euo pipefail
GUARD=".github/scripts/ci-docs-claims-guard.sh"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "FAIL: $1"
  exit 1
}

# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

# A minimal receiver main.go with a mux registration.
make_main_go() {
  local dir="$1"
  mkdir -p "${dir}/apps/receiver/cmd/receiver"
  cat > "${dir}/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
import ("net/http")
func main() {
  mux := http.NewServeMux()
  mux.HandleFunc("GET /api/tenants/{id}", handler)
  mux.HandleFunc("POST /api/tenants/{id}/runs", handler)
  mux.HandleFunc("GET /api/skills", handler)
}
GO
}

# A minimal openapi.yaml with a schema.
make_openapi() {
  local dir="$1"
  mkdir -p "${dir}/apps/api"
  cat > "${dir}/apps/api/openapi.yaml" <<'YAML'
openapi: "3.1.0"
info:
  title: test
  version: "1.0.0"
paths: {}
components:
  schemas:
    Run:
      type: object
      properties:
        id:
          type: string
        status:
          type: string
        created_at:
          type: string
    Artifact:
      type: object
      properties:
        kind:
          type: string
        url:
          type: string
YAML
}

# A minimal receiver dir with getenv calls.
make_receiver() {
  local dir="$1"
  mkdir -p "${dir}/apps/receiver/internal/webhook"
  cat > "${dir}/apps/receiver/internal/webhook/handler.go" <<'GO'
package webhook
func init() {
  _ = getenv("BOOP_SESSION_JWT_SECRET")
  _ = getenv("BOOP_JOB_TOKEN_SECRET")
  _ = getenv("BOOP_OPENROUTER_API_KEY")
  _ = getenv("PORT")
}
GO
}

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

run_guard() {
  bash "${GUARD}" "$1" 2>&1
}

# ---------------------------------------------------------------------------
# Scan 1 — Route paths
# ---------------------------------------------------------------------------

# 1a. Clean: documented route exists in main.go
mkdir -p "${work}/routes-clean/docs"
make_main_go "${work}/routes-clean"
cat > "${work}/routes-clean/docs/api.md" <<'MD'
The GET /api/tenants/{id} endpoint returns the tenant.
MD
rc=0; out="$(run_guard "${work}/routes-clean")" || rc=$?
[ "${rc}" -eq 0 ] || fail "routes-clean should pass, got ${rc}: ${out}"
echo "ok: routes-clean passes"

# 1b. Violation: documented route does NOT exist in main.go
mkdir -p "${work}/routes-missing/docs"
make_main_go "${work}/routes-missing"
cat > "${work}/routes-missing/docs/api.md" <<'MD'
The GET /api/nonexistent/path endpoint returns 404.
MD
rc=0; out="$(run_guard "${work}/routes-missing")" || rc=$?
[ "${rc}" -eq 1 ] || fail "routes-missing should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "/api/nonexistent/path" \
  || fail "the missing route was not named: ${out}"
echo "ok: routes-missing is caught and named"

# 1c. Skip: no routes documented
mkdir -p "${work}/routes-empty/docs"
make_main_go "${work}/routes-empty"
cat > "${work}/routes-empty/docs/intro.md" <<'MD'
# Introduction
MD
rc=0; out="$(run_guard "${work}/routes-empty")" || rc=$?
[ "${rc}" -eq 0 ] || fail "routes-empty should pass (skip), got ${rc}: ${out}"
echo "ok: routes-empty skips cleanly"

# ---------------------------------------------------------------------------
# Scan 2 — Env vars
# ---------------------------------------------------------------------------

# 2a. Clean: documented env var exists in receiver
mkdir -p "${work}/env-clean/docs"
make_receiver "${work}/env-clean"
cat > "${work}/env-clean/docs/config.md" <<'MD'
Set BOOP_SESSION_JWT_SECRET to sign session tokens.
MD
rc=0; out="$(run_guard "${work}/env-clean")" || rc=$?
[ "${rc}" -eq 0 ] || fail "env-clean should pass, got ${rc}: ${out}"
echo "ok: env-clean passes"

# 2b. Violation: documented env var does NOT exist in receiver
mkdir -p "${work}/env-missing/docs"
make_receiver "${work}/env-missing"
cat > "${work}/env-missing/docs/config.md" <<'MD'
Set BOOP_NOT_A_REAL env to enable the feature.
MD
rc=0; out="$(run_guard "${work}/env-missing")" || rc=$?
[ "${rc}" -eq 1 ] || fail "env-missing should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "BOOP_NOT_A_REAL" \
  || fail "the missing env var was not named: ${out}"
echo "ok: env-missing is caught and named"

# 2c. Skip: no env vars documented
mkdir -p "${work}/env-empty/docs"
make_receiver "${work}/env-empty"
cat > "${work}/env-empty/docs/intro.md" <<'MD'
# Introduction
MD
rc=0; out="$(run_guard "${work}/env-empty")" || rc=$?
[ "${rc}" -eq 0 ] || fail "env-empty should pass (skip), got ${rc}: ${out}"
echo "ok: env-empty skips cleanly"

# 2d. Regression (PR #738, review B1): the claimed var matches EARLY in a
# code-var list far larger than TWO pipe buffers. The old piped `grep -q`
# membership was a SIGPIPE race under pipefail: grep exits on its match,
# and if the writer still has more than one buffer's worth left to write,
# it cannot finish before the reader closes — the write fails, and a
# matched var read as missing. Sizing the list past 2× the 64 KB pipe
# buffer makes that failure DETERMINISTIC, so this test pins the fix
# rather than winning a race. The claim sorts before every generated
# name, so grep matches on its first read.
mkdir -p "${work}/env-big-list/docs" "${work}/env-big-list/apps/runner/src/lib"
make_receiver "${work}/env-big-list"
{
  printf 'export const BOOP_TEST_AAAA = 1;\n'
  for i in $(seq 1 13000); do printf 'export const BOOP_TEST_B%05d = 1;\n' "${i}"; done
} > "${work}/env-big-list/apps/runner/src/lib/big.ts"
cat > "${work}/env-big-list/docs/config.md" <<'MD'
Set BOOP_TEST_AAAA to enable the feature.
MD
rc=0; out="$(run_guard "${work}/env-big-list")" || rc=$?
[ "${rc}" -eq 0 ] || fail "env-big-list should pass, got ${rc}: ${out}"
if echo "${out}" | grep -q "BOOP_TEST_AAAA"; then
  fail "a matched env var early in a large list was reported missing: ${out}"
fi
echo "ok: a matched env var early in a large list is not reported missing"

# ---------------------------------------------------------------------------
# Scan 3 — Artifact fields
# ---------------------------------------------------------------------------

# 3a. Clean: documented field exists in openapi.yaml
mkdir -p "${work}/field-clean/docs"
make_openapi "${work}/field-clean"
cat > "${work}/field-clean/docs/artifacts.md" <<'MD'
The artifact has a "kind" field and a "url" field.
MD
rc=0; out="$(run_guard "${work}/field-clean")" || rc=$?
[ "${rc}" -eq 0 ] || fail "field-clean should pass, got ${rc}: ${out}"
echo "ok: field-clean passes"

# 3b. Violation: documented field does NOT exist in openapi.yaml
mkdir -p "${work}/field-missing/docs"
make_openapi "${work}/field-missing"
cat > "${work}/field-missing/docs/artifacts.md" <<'MD'
The artifact has a "nonexistent_field" field.
MD
rc=0; out="$(run_guard "${work}/field-missing")" || rc=$?
[ "${rc}" -eq 1 ] || fail "field-missing should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "nonexistent_field" \
  || fail "the missing field was not named: ${out}"
echo "${out}" | grep -q "file=.*docs/artifacts.md,line=1" \
  || fail "the field annotation did not name the claim site: ${out}"
echo "ok: field-missing is caught and named"

# 3c. Skip: no fields documented
mkdir -p "${work}/field-empty/docs"
make_openapi "${work}/field-empty"
cat > "${work}/field-empty/docs/intro.md" <<'MD'
# Introduction
MD
rc=0; out="$(run_guard "${work}/field-empty")" || rc=$?
[ "${rc}" -eq 0 ] || fail "field-empty should pass (skip), got ${rc}: ${out}"
echo "ok: field-empty skips cleanly"

# 3d. Regression (PR #738, review B1): the same large-list shape for the
# artifact-field scan — the claimed field sorts before ~20000 generated
# properties, a list past TWO pipe buffers, so with the old piped
# `grep -q` membership the writer was guaranteed to block again after
# grep's one read and die on the closed pipe. The scan must verify the
# field, not report it missing.
mkdir -p "${work}/field-big-list/apps/api" "${work}/field-big-list/docs"
{
  cat <<'YAML'
openapi: "3.1.0"
info:
  title: test
  version: "1.0.0"
paths: {}
components:
  schemas:
    Run:
      type: object
      properties:
        field_aaaa:
          type: string
YAML
  for i in $(seq 1 20000); do printf '        field_b%05d:\n          type: string\n' "${i}"; done
} > "${work}/field-big-list/apps/api/openapi.yaml"
cat > "${work}/field-big-list/docs/artifacts.md" <<'MD'
The artifact has a "field_aaaa" field.
MD
rc=0; out="$(run_guard "${work}/field-big-list")" || rc=$?
[ "${rc}" -eq 0 ] || fail "field-big-list should pass, got ${rc}: ${out}"
if echo "${out}" | grep -q "field_aaaa"; then
  fail "a matched field early in a large list was reported missing: ${out}"
fi
echo "ok: a matched field early in a large list is not reported missing"

# ---------------------------------------------------------------------------
# Fail-closed: scan that cannot run
# ---------------------------------------------------------------------------

rc=0; out="$(run_guard "${work}/no-such-repo" 2>&1)" || rc=$?
[ "${rc}" -eq 2 ] || fail "missing repo root should exit 2, got ${rc}: ${out}"
echo "${out}" | grep -q "could not run" \
  || fail "the broken scan was not reported: ${out}"
echo "ok: a missing repo root is reported, not passed"

# One violation plus one scan that cannot run: the run reads as broken (2),
# not merely red (1), and both messages reach the output.
mkdir -p "${work}/mixed/docs" "${work}/mixed/apps/receiver/cmd/receiver"
cat > "${work}/mixed/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
func main() {
  mux.HandleFunc("GET /api/tenants/{id}", h)
}
GO
cat > "${work}/mixed/docs/api.md" <<'MD'
The GET /api/nonexistent/path endpoint returns 404.
MD
cat > "${work}/mixed/docs/artifacts.md" <<'MD'
The artifact has a "kind" field.
MD
rc=0; out="$(run_guard "${work}/mixed")" || rc=$?
[ "${rc}" -eq 2 ] || fail "mixed should exit 2 (errors outrank violations), got ${rc}: ${out}"
echo "${out}" | grep -q "nonexistent/path" \
  || fail "the violation line was not printed alongside the error: ${out}"
echo "${out}" | grep -q "the artifact-field scan could not run" \
  || fail "the scan-error line was not printed alongside the violation: ${out}"
echo "ok: a scan error outranks a violation and both messages print"

# An empty repo-root argument is an error, not a silent scan of the cwd.
rc=0; out="$(run_guard "" 2>&1)" || rc=$?
[ "${rc}" -eq 2 ] || fail "an empty repo-root argument should exit 2, got ${rc}: ${out}"
echo "${out}" | grep -q "usage" \
  || fail "the empty-argument run did not print usage: ${out}"
echo "ok: an empty repo-root argument errors with usage"

# ---------------------------------------------------------------------------
# The no-argument default resolves to the script's repo root
# ---------------------------------------------------------------------------

# This is the shape CI runs: `bash .github/scripts/ci-docs-claims-guard.sh`
# with no argument.  The default must resolve two levels above the script
# (.github/scripts/..), not one.  Run it from an unrelated cwd to prove the
# resolution does not depend on where the caller stands.

# Clean fixture → pass.
mkdir -p "${work}/default-clean/.github/scripts" "${work}/default-clean/docs"
make_main_go "${work}/default-clean"
make_receiver "${work}/default-clean"
make_openapi "${work}/default-clean"
cp "${GUARD}" "${work}/default-clean/.github/scripts/"
rc=0; out="$(bash "${work}/default-clean/.github/scripts/ci-docs-claims-guard.sh" 2>&1)" || rc=$?
[ "${rc}" -eq 0 ] || fail "default-clean should pass with no argument, got ${rc}: ${out}"
echo "ok: no-argument default scans the script's repo root (clean)"

# Dirty fixture → violation, named.
mkdir -p "${work}/default-dirty/.github/scripts" "${work}/default-dirty/docs"
make_main_go "${work}/default-dirty"
cp "${GUARD}" "${work}/default-dirty/.github/scripts/"
cat > "${work}/default-dirty/docs/api.md" <<'MD'
The GET /api/nonexistent/path endpoint returns 404.
MD
rc=0; out="$(bash "${work}/default-dirty/.github/scripts/ci-docs-claims-guard.sh" 2>&1)" || rc=$?
[ "${rc}" -eq 1 ] || fail "default-dirty should exit 1 with no argument, got ${rc}: ${out}"
echo "${out}" | grep -q "/api/nonexistent/path" \
  || fail "the no-argument run did not name the claim: ${out}"
echo "ok: no-argument default catches a violation"

# ---------------------------------------------------------------------------
# Each scan fails closed on its own (sourced)
# ---------------------------------------------------------------------------

# shellcheck source=.github/scripts/ci-docs-claims-guard.sh
source "${GUARD}"
for scan in scan_routes scan_env_vars; do
  rc=0
  "${scan}" "${work}/no-such-repo" >/dev/null 2>&1 || rc=$?
  [ "${rc}" -eq 2 ] || fail "${scan} should exit 2 on missing dir, got ${rc}"
done
echo "ok: each scan fails closed on its own"

# The field scan skips when its registry doc is absent, whatever the root.
rc=0
scan_artifact_fields "${work}/no-such-repo" >/dev/null 2>&1 || rc=$?
[ "${rc}" -eq 0 ] || fail "scan_artifact_fields should skip with no registry doc, got ${rc}"
echo "ok: artifact-field scan skips without its registry doc"

# ... but fails closed when the registry exists and openapi.yaml is gone.
mkdir -p "${work}/field-broken/docs"
printf 'The artifact has a "kind" field.\n' > "${work}/field-broken/docs/artifacts.md"
rc=0
scan_artifact_fields "${work}/field-broken" >/dev/null 2>&1 || rc=$?
[ "${rc}" -eq 2 ] || fail "scan_artifact_fields should exit 2 with registry but no openapi, got ${rc}"
echo "ok: artifact-field scan fails closed with a registry and no openapi"

# ---------------------------------------------------------------------------
# Precision rules — the claim shapes the scans recognise
# ---------------------------------------------------------------------------

# Route claims in table-cell form (`GET/POST | `/api/x``) count.
mkdir -p "${work}/routes-table/docs"
make_main_go "${work}/routes-table"
cat > "${work}/routes-table/docs/api.md" <<'MD'
| Runs | GET/POST | `/api/tenants/{id}/runs` | listed in a table |
MD
rc=0; out="$(run_guard "${work}/routes-table")" || rc=$?
[ "${rc}" -eq 0 ] || fail "routes-table should pass, got ${rc}: ${out}"
echo "ok: a table-cell route claim verifies"

# ... and a table-cell claim with no registered route is caught.
mkdir -p "${work}/routes-table-missing/docs" "${work}/routes-table-missing/apps/receiver/cmd/receiver"
cat > "${work}/routes-table-missing/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
func main() {
  mux.HandleFunc("GET /api/tenants/{id}/prs", h)
}
GO
cat > "${work}/routes-table-missing/docs/api.md" <<'MD'
| Runs | GET/POST | `/api/tenants/{id}/runs` | listed in a table |
MD
rc=0; out="$(run_guard "${work}/routes-table-missing")" || rc=$?
[ "${rc}" -eq 1 ] || fail "routes-table-missing should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "/api/tenants/<P>/runs" \
  || fail "the missing table claim was not named: ${out}"
echo "${out}" | grep -q "file=.*docs/api.md,line=1" \
  || fail "the route annotation did not name the claim site: ${out}"
echo "ok: a table-cell claim with no route is caught"

# A concrete instance of a parameterized route is a claim about the route.
mkdir -p "${work}/routes-instance/docs" "${work}/routes-instance/apps/receiver/cmd/receiver"
cat > "${work}/routes-instance/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
func main() {
  mux.HandleFunc("PUT /api/tenants/{id}/secrets/{kind}", h)
}
GO
cat > "${work}/routes-instance/docs/secrets.md" <<'MD'
Store it with PUT /api/tenants/{id}/secrets/openrouter.
MD
rc=0; out="$(run_guard "${work}/routes-instance")" || rc=$?
[ "${rc}" -eq 0 ] || fail "routes-instance should pass, got ${rc}: ${out}"
echo "ok: a concrete instance of a parameterized route verifies"

# ... and an instance whose parameterized route is gone is caught.
mkdir -p "${work}/routes-instance-missing/docs" "${work}/routes-instance-missing/apps/receiver/cmd/receiver"
cat > "${work}/routes-instance-missing/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
func main() {}
GO
cat > "${work}/routes-instance-missing/docs/secrets.md" <<'MD'
Store it with PUT /api/tenants/{id}/secrets/openrouter.
MD
rc=0; out="$(run_guard "${work}/routes-instance-missing")" || rc=$?
[ "${rc}" -eq 1 ] || fail "routes-instance-missing should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "/api/tenants/<P>/secrets/openrouter" \
  || fail "the missing instance claim was not named: ${out}"
echo "ok: an instance of a removed parameterized route is caught"

# Optional-bracket notation claims both variants.
mkdir -p "${work}/routes-optional/docs" "${work}/routes-optional/apps/receiver/cmd/receiver"
cat > "${work}/routes-optional/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
func main() {
  mux.HandleFunc("GET /api/skills", h)
  mux.HandleFunc("GET /api/skills/{name}", h)
}
GO
cat > "${work}/routes-optional/docs/skills.md" <<'MD'
Skills live at GET /api/skills[/{name}].
MD
rc=0; out="$(run_guard "${work}/routes-optional")" || rc=$?
[ "${rc}" -eq 0 ] || fail "routes-optional should pass, got ${rc}: ${out}"
echo "ok: an optional-bracket route claim verifies"

# ... and omitting one registered variant is caught: the doc claims both
# variants, the code keeps only one.
mkdir -p "${work}/routes-optional-missing/docs" "${work}/routes-optional-missing/apps/receiver/cmd/receiver"
cat > "${work}/routes-optional-missing/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
func main() {
  mux.HandleFunc("GET /api/skills", h)
}
GO
cat > "${work}/routes-optional-missing/docs/skills.md" <<'MD'
Skills live at GET /api/skills[/{name}].
MD
rc=0; out="$(run_guard "${work}/routes-optional-missing")" || rc=$?
[ "${rc}" -eq 1 ] || fail "routes-optional-missing should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "/api/skills/<P>" \
  || fail "the missing optional variant was not named: ${out}"
echo "ok: an optional variant removed from the code is caught"

# A prefix-family claim (`/auth/*`) verifies against any route under it.
mkdir -p "${work}/routes-prefix/docs" "${work}/routes-prefix/apps/receiver/cmd/receiver"
cat > "${work}/routes-prefix/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
func main() {
  mux.HandleFunc("POST /auth/logout", h)
}
GO
cat > "${work}/routes-prefix/docs/auth.md" <<'MD'
The GET /auth/* routes handle sessions.
MD
rc=0; out="$(run_guard "${work}/routes-prefix")" || rc=$?
[ "${rc}" -eq 0 ] || fail "routes-prefix should pass, got ${rc}: ${out}"
echo "ok: a prefix-family route claim verifies"

# ... and a prefix family with no routes under it is caught.
mkdir -p "${work}/routes-prefix-missing/docs" "${work}/routes-prefix-missing/apps/receiver/cmd/receiver"
cat > "${work}/routes-prefix-missing/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
func main() {}
GO
cat > "${work}/routes-prefix-missing/docs/auth.md" <<'MD'
The GET /auth/* routes handle sessions.
MD
rc=0; out="$(run_guard "${work}/routes-prefix-missing")" || rc=$?
[ "${rc}" -eq 1 ] || fail "routes-prefix-missing should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "/auth/\*" \
  || fail "the empty prefix family was not named: ${out}"
echo "ok: a prefix family with no routes is caught"

# GitHub REST URLs are not receiver claims.
mkdir -p "${work}/routes-github/docs"
make_main_go "${work}/routes-github"
cat > "${work}/routes-github/docs/gh.md" <<'MD'
The bot comments via POST /repos/{owner}/{repo}/issues/{n}/comments.
MD
rc=0; out="$(run_guard "${work}/routes-github")" || rc=$?
[ "${rc}" -eq 0 ] || fail "routes-github should pass (GitHub URLs are not claims), got ${rc}: ${out}"
echo "ok: GitHub REST URLs are not claims"

# Historical docs do not make claims.
mkdir -p "${work}/routes-plans/docs/plans"
make_main_go "${work}/routes-plans"
cat > "${work}/routes-plans/docs/plans/old.md" <<'MD'
We will build GET /api/nonexistent/thing later.
MD
rc=0; out="$(run_guard "${work}/routes-plans")" || rc=$?
[ "${rc}" -eq 0 ] || fail "routes-plans should pass (plans do not claim), got ${rc}: ${out}"
echo "ok: docs under plans/ do not make claims"

# A route registered through a `…Path` constant verifies.
mkdir -p "${work}/routes-constant/docs" "${work}/routes-constant/apps/receiver/cmd/receiver" "${work}/routes-constant/apps/receiver/internal/auth"
printf 'module example.test/receiver\n' > "${work}/routes-constant/apps/receiver/go.mod"
cat > "${work}/routes-constant/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
import "example.test/receiver/internal/auth"
func main() {
  mux.HandleFunc("GET "+auth.AdminLoginPath, h)
}
GO
cat > "${work}/routes-constant/apps/receiver/internal/auth/admin.go" <<'GO'
package auth
const AdminLoginPath = "/auth/admin/login"
GO
cat > "${work}/routes-constant/docs/auth.md" <<'MD'
Start at GET /auth/admin/login.
MD
rc=0; out="$(run_guard "${work}/routes-constant")" || rc=$?
[ "${rc}" -eq 0 ] || fail "routes-constant should pass, got ${rc}: ${out}"
echo "ok: a constant-registered route verifies"

# Removing the registration must fail even when redirects still use the
# constant. Neither comments nor handler arguments register the path.
for use in redirect line-comment block-comment handler-argument string; do
  fixture="${work}/routes-constant-unregistered-${use}"
  mkdir -p "${fixture}/docs" "${fixture}/apps/receiver/cmd/receiver" "${fixture}/apps/receiver/internal/auth"
  cp "${work}/routes-constant/apps/receiver/internal/auth/admin.go" "${fixture}/apps/receiver/internal/auth/admin.go"
  cp "${work}/routes-constant/docs/auth.md" "${fixture}/docs/auth.md"
  cp "${work}/routes-constant/apps/receiver/go.mod" "${fixture}/apps/receiver/go.mod"
  {
    printf 'package main\nimport "example.test/receiver/internal/auth"\nfunc main() {\n'
    case "${use}" in
      redirect) printf '  http.Redirect(w, r, auth.AdminLoginPath, http.StatusFound)\n' ;;
      line-comment) printf '  // mux.HandleFunc("GET "+auth.AdminLoginPath, h)\n' ;;
      block-comment) printf '  /*\n  mux.HandleFunc("GET "+auth.AdminLoginPath, h)\n  */\n' ;;
      handler-argument) printf '  mux.HandleFunc("GET /health", redirect(auth.AdminLoginPath))\n' ;;
      string)
        # Literal Go raw string, not shell command substitution.
        # shellcheck disable=SC2016
        printf '  example := `\n  mux.HandleFunc("GET "+auth.AdminLoginPath, h)\n  `\n'
        ;;
    esac
    printf '}\n'
  } > "${fixture}/apps/receiver/cmd/receiver/main.go"
  rc=0; out="$(run_guard "${fixture}")" || rc=$?
  [ "${rc}" -eq 1 ] || fail "unregistered constant (${use}) should exit 1, got ${rc}: ${out}"
  echo "${out}" | grep -q 'file=.*docs/auth.md,line=1.*"/auth/admin/login"' \
    || fail "the unregistered constant claim (${use}) was not named at its site: ${out}"
  echo "ok: an unregistered constant used in ${use} is caught and named"
done

# Positive coverage for import aliases, local/grouped constants, continuation
# arguments and receivers whose names are not exactly mux.
for form in alias local grouped multiline-handle multiline-literal dotted trailing-comment open-call-comment; do
  fixture="${work}/routes-form-${form}"
  cp -R "${work}/routes-constant" "${fixture}"
  case "${form}" in
    alias) registration='router.HandleFunc("GET "+login.AdminLoginPath, h)' ;;
    local|grouped) registration='router.HandleFunc("GET "+AdminLoginPath, h)' ;;
    multiline-handle) registration=$'router.Handle(\n "GET "+auth.AdminLoginPath, h)' ;;
    multiline-literal) registration=$'router.HandleFunc(\n "GET /auth/admin/login", h)' ;;
    dotted) registration='s.mux.HandleFunc("GET "+auth.AdminLoginPath, h)' ;;
    trailing-comment) registration=$'router.HandleFunc( // ignored first-argument text\n "GET "+auth.AdminLoginPath, h)' ;;
    # Unlike trailing-comment, open_call is already set on the comment line.
    open-call-comment) registration=$'router.HandleFunc(\n // ignored text inside an open call\n "GET "+auth.AdminLoginPath, h)' ;;
  esac
  {
    printf 'package main\n'
    if [ "${form}" = alias ]; then
      printf 'import login "example.test/receiver/internal/auth"\n'
    else
      printf 'import "example.test/receiver/internal/auth"\n'
    fi
    case "${form}" in
      local) printf 'const AdminLoginPath = "/auth/admin/login"\n' ;;
      grouped) printf 'const (\n AdminLoginPath = "/auth/admin/login"\n)\n' ;;
    esac
    printf 'func main() {\n %s\n}\n' "${registration}"
  } > "${fixture}/apps/receiver/cmd/receiver/main.go"
  rc=0; out="$(run_guard "${fixture}")" || rc=$?
  [ "${rc}" -eq 0 ] || fail "registration form ${form} should pass, got ${rc}: ${out}"
  echo "ok: registration form ${form} verifies"
done

# Compose the live receiver shape: an import block, default and aliased
# bindings, and grouped path constants in an imported directory.
fixture="${work}/routes-import-block"
cp -R "${work}/routes-constant" "${fixture}"
cat > "${fixture}/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
import (
  "example.test/receiver/internal/auth"
  login "example.test/receiver/internal/login"
)
func main() {
  mux.HandleFunc("GET "+auth.AdminLoginPath, h)
  mux.HandleFunc("GET "+login.AdminCallbackPath, h)
}
GO
cat > "${fixture}/apps/receiver/internal/auth/admin.go" <<'GO'
package auth
const (
  AdminLoginPath = "/auth/admin/login"
  AdminCallbackPath = "/auth/admin/callback"
)
GO
# Use separate packages for the alias, as in the real receiver import block.
mkdir -p "${fixture}/apps/receiver/internal/login"
cp "${fixture}/apps/receiver/internal/auth/admin.go" "${fixture}/apps/receiver/internal/login/admin.go"
printf 'Start at GET /auth/admin/login or GET /auth/admin/callback.\n' > "${fixture}/docs/auth.md"
rc=0; out="$(run_guard "${fixture}")" || rc=$?
[ "${rc}" -eq 0 ] || fail "import-block composition should pass, got ${rc}: ${out}"
echo "ok: import block joins default and aliased grouped constants"
sed '/mux.HandleFunc/d' "${fixture}/apps/receiver/cmd/receiver/main.go" > "${fixture}/removed.go"
mv "${fixture}/removed.go" "${fixture}/apps/receiver/cmd/receiver/main.go"
rc=0; out="$(run_guard "${fixture}")" || rc=$?
[ "${rc}" -eq 1 ] || fail "import block without registrations should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q '"/auth/admin/login"' || fail "removed import-block route not named: ${out}"
echo "ok: import block alone cannot register grouped constants"

# A present but invalid module file is a scan failure, not a missing route.
for content in '// comment-only module file' 'module '; do
  fixture="${work}/routes-bad-module"
  mkdir -p "${fixture}/docs"
  make_main_go "${fixture}"
  printf '%s\n' "${content}" > "${fixture}/apps/receiver/go.mod"
  printf 'Read GET /api/tenants/{id}.\n' > "${fixture}/docs/api.md"
  rc=0; out="$(run_guard "${fixture}")" || rc=$?
  [ "${rc}" -eq 2 ] || fail "invalid go.mod should exit 2, got ${rc}: ${out}"
  echo "${out}" | grep -q 'the route-path scan could not run' || fail "invalid module scan error not named: ${out}"
done
echo "ok: absent and empty module declarations fail closed through main"

# The default mux is not served by the receiver. Neither its literal nor
# constant registration (including a net/http alias) may verify a claim.
for binding in http web; do
  fixture="${work}/routes-default-mux-${binding}"
  cp -R "${work}/routes-constant" "${fixture}"
  {
    printf 'package main\nimport "example.test/receiver/internal/auth"\n'
    if [ "${binding}" = http ]; then
      printf 'import "net/http"\n'
    else
      printf 'import web "net/http"\n'
    fi
    printf 'func main() {\n %s.HandleFunc("GET "+auth.AdminLoginPath, h)\n %s.HandleFunc("GET /api/stale", h)\n}\n' "${binding}" "${binding}"
  } > "${fixture}/apps/receiver/cmd/receiver/main.go"
  printf 'Read GET /auth/admin/login and GET /api/stale.\n' > "${fixture}/docs/auth.md"
  rc=0; out="$(run_guard "${fixture}")" || rc=$?
  [ "${rc}" -eq 1 ] || fail "default mux ${binding} should exit 1, got ${rc}: ${out}"
  for path in /auth/admin/login /api/stale; do
    echo "${out}" | grep -q "\"${path}\"" || fail "default mux claim ${path} not named: ${out}"
  done
  echo "ok: default mux ${binding} registrations cannot verify claims"

  # Direct DefaultServeMux methods are the same unserved mux. Exercise both
  # method names and both literal/constant paths through each import binding.
  printf 'package main\nimport "example.test/receiver/internal/auth"\nimport %s "net/http"\nfunc main() {\n %s.DefaultServeMux.Handle("GET "+auth.AdminLoginPath, h)\n %s.DefaultServeMux.HandleFunc("GET /api/stale", h)\n}\n' \
    "${binding}" "${binding}" "${binding}" > "${fixture}/apps/receiver/cmd/receiver/main.go"
  rc=0; out="$(run_guard "${fixture}")" || rc=$?
  [ "${rc}" -eq 1 ] || fail "explicit DefaultServeMux ${binding} should exit 1, got ${rc}: ${out}"
  for path in /auth/admin/login /api/stale; do
    echo "${out}" | grep -q "\"${path}\"" || fail "explicit default mux claim ${path} not named: ${out}"
  done
  echo "ok: explicit DefaultServeMux ${binding} registrations cannot verify claims"

  # Scope resolution is outside this source-shape scanner. A local variable
  # shadowing the import alias is deliberately excluded rather than guessed.
  printf 'package main\nimport %s "net/http"\nfunc main() {\n %s := %s.NewServeMux()\n %s.HandleFunc("GET /api/stale", h)\n}\n' \
    "${binding}" "${binding}" "${binding}" "${binding}" > "${fixture}/apps/receiver/cmd/receiver/main.go"
  printf 'Read GET /api/stale.\n' > "${fixture}/docs/auth.md"
  rc=0; out="$(run_guard "${fixture}")" || rc=$?
  [ "${rc}" -eq 1 ] || fail "unsupported alias shadow ${binding} should fail closed, got ${rc}: ${out}"
  echo "${out}" | grep -q '"/api/stale"' || fail "unsupported shadow claim not named: ${out}"
  echo "ok: unsupported import-alias shadow ${binding} fails closed"
done

# An unrelated directory with the same declared package/name cannot supply a
# path for the imported package, regardless of source traversal order.
for location in aaa zzz; do
  fixture="${work}/routes-collision-${location}"
  cp -R "${work}/routes-constant" "${fixture}"
  mkdir -p "${fixture}/apps/receiver/${location}"
  cp "${fixture}/apps/receiver/internal/auth/admin.go" "${fixture}/apps/receiver/${location}/admin.go"
  printf 'package auth\nconst AdminLoginPath = "/auth/current"\n' > "${fixture}/apps/receiver/internal/auth/admin.go"
  rc=0; out="$(run_guard "${fixture}")" || rc=$?
  [ "${rc}" -eq 1 ] || fail "package collision ${location} should fail, got ${rc}: ${out}"
  echo "${out}" | grep -q '"/auth/admin/login"' || fail "collision claim not named: ${out}"
  echo "ok: unrelated same-named package ${location} cannot satisfy a claim"
done

# Unsupported constant expressions must not register a truncated prefix.
fixture="${work}/routes-concatenated"
cp -R "${work}/routes-constant" "${fixture}"
printf 'package auth\nconst AdminLoginPath = "/auth/admin/login" + "/new"\n' > "${fixture}/apps/receiver/internal/auth/admin.go"
rc=0; out="$(run_guard "${fixture}")" || rc=$?
[ "${rc}" -eq 1 ] || fail "concatenated constant should reject stale prefix, got ${rc}: ${out}"
echo "${out}" | grep -q '"/auth/admin/login"' || fail "concatenated prefix not named: ${out}"
echo "ok: concatenated constants cannot verify their first literal"

# ... and a constant the receiver never defines is caught.
mkdir -p "${work}/routes-constant-missing/docs" "${work}/routes-constant-missing/apps/receiver/cmd/receiver"
cat > "${work}/routes-constant-missing/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
func main() {
  mux.HandleFunc("GET "+auth.AdminLoginPath, h)
}
GO
cat > "${work}/routes-constant-missing/docs/auth.md" <<'MD'
Start at GET /auth/admin/login.
MD
rc=0; out="$(run_guard "${work}/routes-constant-missing")" || rc=$?
[ "${rc}" -eq 1 ] || fail "routes-constant-missing should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "/auth/admin/login" \
  || fail "the unresolved constant claim was not named: ${out}"
echo "ok: a route whose constant is undefined is caught"

# A runner-read env var verifies.
mkdir -p "${work}/env-runner/docs" "${work}/env-runner/apps/runner/src" "${work}/env-runner/apps/receiver"
cat > "${work}/env-runner/apps/runner/src/lib.ts" <<'TS'
export const x = process.env.BOOP_RUNNER_FLAG;
TS
cat > "${work}/env-runner/docs/config.md" <<'MD'
Set BOOP_RUNNER_FLAG to route the runner.
MD
rc=0; out="$(run_guard "${work}/env-runner")" || rc=$?
[ "${rc}" -eq 0 ] || fail "env-runner should pass, got ${rc}: ${out}"
echo "ok: a runner-read env var verifies"

# ... and a runner env var nothing reads is caught.
mkdir -p "${work}/env-runner-missing/docs" "${work}/env-runner-missing/apps/runner/src" "${work}/env-runner-missing/apps/receiver"
cat > "${work}/env-runner-missing/apps/runner/src/lib.ts" <<'TS'
export const x = process.env.BOOP_OTHER_FLAG;
TS
cat > "${work}/env-runner-missing/docs/config.md" <<'MD'
Set BOOP_RUNNER_FLAG to route the runner.
MD
rc=0; out="$(run_guard "${work}/env-runner-missing")" || rc=$?
[ "${rc}" -eq 1 ] || fail "env-runner-missing should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "BOOP_RUNNER_FLAG" \
  || fail "the unread runner var was not named: ${out}"
echo "ok: a runner env var nothing reads is caught"

# The runner flag-key registry verifies a claim no source file reads, and
# does not hand that verification to a longer entry containing the key.
mkdir -p "${work}/env-flags/docs" "${work}/env-flags/apps/runner/src/lib" "${work}/env-flags/apps/receiver"
cat > "${work}/env-flags/apps/runner/src/lib/flags.ts" <<'TS'
export const FLAG_A = "runner_flag";
export const FLAG_B = "runner_flag_extra";
TS
cat > "${work}/env-flags/apps/receiver/main.go" <<'GO'
package main
func main() {}
GO
cat > "${work}/env-flags/docs/flags.md" <<'MD'
Set BOOP_RUNNER_FLAG to route the runner.
MD
rc=0; out="$(run_guard "${work}/env-flags")" || rc=$?
[ "${rc}" -eq 0 ] || fail "env-flags should pass (registry key), got ${rc}: ${out}"
echo "ok: a registry-only env var verifies"

# ... and a var the registry does not list is caught.
cat > "${work}/env-flags/docs/flags-miss.md" <<'MD'
Set BOOP_RUNNER_ABSENT to route the runner.
MD
rc=0; out="$(run_guard "${work}/env-flags")" || rc=$?
[ "${rc}" -eq 1 ] || fail "env-flags miss should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q '"BOOP_RUNNER_ABSENT"' \
  || fail "the registry-miss var was not named: ${out}"
echo "ok: a registry miss is caught"

# The key runner_flag is a substring of the listed runner_flag_extra, but
# without the bare entry the claim must not verify: the lookup is
# quote-delimited, so a longer entry cannot rescue it.
mkdir -p "${work}/env-flags-sub/docs" "${work}/env-flags-sub/apps/runner/src/lib" "${work}/env-flags-sub/apps/receiver"
cat > "${work}/env-flags-sub/apps/runner/src/lib/flags.ts" <<'TS'
export const FLAG_B = "runner_flag_extra";
TS
cat > "${work}/env-flags-sub/apps/receiver/main.go" <<'GO'
package main
func main() {}
GO
cat > "${work}/env-flags-sub/docs/flags.md" <<'MD'
Set BOOP_RUNNER_FLAG to route the runner.
MD
rc=0; out="$(run_guard "${work}/env-flags-sub")" || rc=$?
[ "${rc}" -eq 1 ] || fail "env-flags-sub should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q '"BOOP_RUNNER_FLAG"' \
  || fail "the substring-rescued var was not named: ${out}"
echo "ok: a longer registry entry does not rescue a substring key"

# A claim that is a prefix of a listed exemption is not exempted: the
# retired list contains BOOP_ADMIN_OIDC_ISSUER, not BOOP_ADMIN_OIDC.
mkdir -p "${work}/env-prefix-claim/docs" "${work}/env-prefix-claim/apps/receiver"
cat > "${work}/env-prefix-claim/apps/receiver/main.go" <<'GO'
package main
func main() {}
GO
cat > "${work}/env-prefix-claim/docs/oidc.md" <<'MD'
Legacy installs still set BOOP_ADMIN_OIDC.
MD
rc=0; out="$(run_guard "${work}/env-prefix-claim")" || rc=$?
[ "${rc}" -eq 1 ] || fail "env-prefix-claim should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q '"BOOP_ADMIN_OIDC"' \
  || fail "the BOOP_ADMIN_OIDC claim was not named: ${out}"
echo "ok: a prefix of a retired var is not exempted"

# Same rule for the reinjected list: BOOP_RUSTFS_PUBLIC is a substring of
# the excluded BOOP_RUSTFS_PUBLIC_ENDPOINT but is its own claim.
mkdir -p "${work}/env-prefix-inject/docs" "${work}/env-prefix-inject/apps/receiver"
cat > "${work}/env-prefix-inject/apps/receiver/main.go" <<'GO'
package main
func main() {}
GO
cat > "${work}/env-prefix-inject/docs/rustfs.md" <<'MD'
Point uploads at BOOP_RUSTFS_PUBLIC.
MD
rc=0; out="$(run_guard "${work}/env-prefix-inject")" || rc=$?
[ "${rc}" -eq 1 ] || fail "env-prefix-inject should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q '"BOOP_RUSTFS_PUBLIC"' \
  || fail "the BOOP_RUSTFS_PUBLIC claim was not named: ${out}"
echo "ok: a prefix of a reinjected var is not exempted"

# BOOP-399: retention is a ConfigMap key injected under another env name.
mkdir -p "${work}/env-retention-inject/docs" "${work}/env-retention-inject/apps/receiver"
cat > "${work}/env-retention-inject/docs/rustfs.md" <<'MD'
Set BOOP_RUSTFS_BUCKET_RETENTION_DAYS in rustfs-config.
MD
rc=0; out="$(run_guard "${work}/env-retention-inject")" || rc=$?
[ "${rc}" -eq 0 ] || fail "env-retention-inject should pass, got ${rc}: ${out}"
echo "ok: the reinjected retention ConfigMap key passes"

# The exception is exact, not a blanket exemption for RustFS config names.
for claim in BOOP_RUSTFS_BUCKET_RETENTION BOOP_RUSTFS_BUCKET_RETENTION_DAYS_TYPO; do
  printf 'Set %s in rustfs-config.\n' "${claim}" > "${work}/env-retention-inject/docs/rustfs.md"
  rc=0; out="$(run_guard "${work}/env-retention-inject")" || rc=$?
  [ "${rc}" -eq 1 ] || fail "${claim} should exit 1, got ${rc}: ${out}"
  echo "${out}" | grep -qF "\"${claim}\"" \
    || fail "the ${claim} claim was not named: ${out}"
done
echo "ok: retention key prefixes and misspellings remain claims"

# Prefix-shaped mentions are not names.
mkdir -p "${work}/env-glob/docs" "${work}/env-glob/apps/receiver"
cat > "${work}/env-glob/docs/config.md" <<'MD'
All BOOP_DECISION_* vars tune the decision stage.
MD
rc=0; out="$(run_guard "${work}/env-glob")" || rc=$?
[ "${rc}" -eq 0 ] || fail "env-glob should pass (BOOP_DECISION_* is not a name), got ${rc}: ${out}"
echo "ok: a prefix-shaped env mention is not a claim"

# A var documented as gone is not a claim.
mkdir -p "${work}/env-retired/docs" "${work}/env-retired/apps/receiver"
cat > "${work}/env-retired/docs/webhook.md" <<'MD'
BOOP_NO_STATUS_COMMENT / terminal-reaction mode is gone.
MD
rc=0; out="$(run_guard "${work}/env-retired")" || rc=$?
[ "${rc}" -eq 0 ] || fail "env-retired should pass (documented as gone), got ${rc}: ${out}"
echo "ok: a documented-as-gone env var is not a claim"

# The env annotation names the claiming file and line, not a fallback.
mkdir -p "${work}/env-site/docs" "${work}/env-site/apps/receiver"
cat > "${work}/env-site/apps/receiver/main.go" <<'GO'
package main
func main() {}
GO
cat > "${work}/env-site/docs/config.md" <<'MD'
# Config

Set BOOP_MISSING_VAR here.
MD
rc=0; out="$(run_guard "${work}/env-site")" || rc=$?
[ "${rc}" -eq 1 ] || fail "env-site should exit 1, got ${rc}: ${out}"
echo "${out}" | grep -q "file=.*docs/config.md,line=3" \
  || fail "the env annotation did not name the claim site: ${out}"
echo "ok: the env annotation names the claim site"

# A quoted word outside the registry doc is prose, not an artifact-field
# claim — the field scan skips with no docs/artifacts.md even when openapi
# is absent.
mkdir -p "${work}/field-prose/docs"
cat > "${work}/field-prose/docs/runner.md" <<'MD'
The bundle looks like {"kind": "non-issue"}.
MD
rc=0; out="$(run_guard "${work}/field-prose")" || rc=$?
[ "${rc}" -eq 0 ] || fail "field-prose should pass (no registry doc), got ${rc}: ${out}"
echo "ok: a quoted word outside the registry is not a claim"

# The registry doc is verified against openapi's inline property style.
mkdir -p "${work}/field-inline/docs" "${work}/field-inline/apps/api"
cat > "${work}/field-inline/apps/api/openapi.yaml" <<'YAML'
components:
  schemas:
    Artifact:
      type: object
      properties:
        kind: { $ref: "#/components/schemas/ArtifactKind" }
        url: { type: string }
YAML
cat > "${work}/field-inline/docs/artifacts.md" <<'MD'
The artifact carries a "kind" and a "url".
MD
rc=0; out="$(run_guard "${work}/field-inline")" || rc=$?
[ "${rc}" -eq 0 ] || fail "field-inline should pass, got ${rc}: ${out}"
echo "ok: an inline-style openapi property verifies"

# Sourcing the guard must not adopt the caller's first argument as the
# repo root: with $1 set before the source, the script-relative default
# must still win.
expected_root="$(cd "$(dirname "${GUARD}")/../.." && pwd)"
got_root="$(bash -c "set -- /not-a-root; source '${GUARD}'; printf '%s' \"\${REPO_ROOT}\"")" \
  || fail "sourcing the guard failed"
[ "${got_root}" = "${expected_root}" ] \
  || fail "sourcing adopted the caller's \$1 as the root: got ${got_root}, want ${expected_root}"
echo "ok: sourcing ignores the caller's first argument"

echo "all ci-docs-claims-guard tests passed"

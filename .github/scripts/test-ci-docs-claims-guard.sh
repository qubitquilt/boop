#!/usr/bin/env bash
# Contract test for ci-docs-claims-guard.sh.
#
# Tests the three claim types:
#   1. claim present in docs → passes when code has it
#   2. claim present in docs → fails with claim name when code is missing it
#   3. claim absent from docs → scan skips (clean)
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

# ---------------------------------------------------------------------------
# Fail-closed: scan that cannot run
# ---------------------------------------------------------------------------

rc=0; out="$(run_guard "${work}/no-such-repo" 2>&1)" || rc=$?
[ "${rc}" -eq 2 ] || fail "missing repo root should exit 2, got ${rc}: ${out}"
echo "${out}" | grep -q "could not run" \
  || fail "the broken scan was not reported: ${out}"
echo "ok: a missing repo root is reported, not passed"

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

# A prefix-family claim (`/auth/*`) verifies against any route under it.
mkdir -p "${work}/routes-prefix/docs" "${work}/routes-prefix/apps/receiver/cmd/receiver"
cat > "${work}/routes-prefix/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
func main() {
  mux.HandleFunc("POST /auth/logout", h)
}
GO
cat > "${work}/routes-prefix/docs/auth.md" <<'MD'
The /auth/* routes handle sessions.
MD
rc=0; out="$(run_guard "${work}/routes-prefix")" || rc=$?
[ "${rc}" -eq 0 ] || fail "routes-prefix should pass, got ${rc}: ${out}"
echo "ok: a prefix-family route claim verifies"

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
cat > "${work}/routes-constant/apps/receiver/cmd/receiver/main.go" <<'GO'
package main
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

echo "all ci-docs-claims-guard tests passed"

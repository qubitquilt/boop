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
# Each scan fails closed on its own (sourced)
# ---------------------------------------------------------------------------

# shellcheck source=.github/scripts/ci-docs-claims-guard.sh
source "${GUARD}"
for scan in scan_routes scan_env_vars scan_artifact_fields; do
  rc=0
  "${scan}" "${work}/no-such-repo" >/dev/null 2>&1 || rc=$?
  [ "${rc}" -eq 2 ] || fail "${scan} should exit 2 on missing dir, got ${rc}"
done
echo "ok: each scan fails closed on its own"

echo "all ci-docs-claims-guard tests passed"

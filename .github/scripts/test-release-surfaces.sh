#!/usr/bin/env bash
# Contract test for release-surfaces.sh: the six-surface owned-paths
# map, exact entries, and unknown-surface failure.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=.github/scripts/release-surfaces.sh disable=SC1091
source "${SCRIPT_DIR}/release-surfaces.sh"

fail() {
  echo "FAIL: $1"
  exit 1
}

# Six surfaces, all listed ones known to surface_paths.
count="$(release_surface_list | wc -l | tr -d ' ')"
[ "${count}" = "6" ] || fail "expected 6 surfaces, got ${count}"
surface_list="$(release_surface_list)"
for s in receiver runner cli web-admin web-tenant web-site; do
  grep -qx "${s}" <<< "${surface_list}" || fail "surface list missing ${s}"
  [ -n "$(surface_paths "${s}")" ] || fail "surface_paths ${s} printed nothing"
done

# Exact receiver map.
want_receiver="$(cat <<'EOF'
apps/receiver/**
apps/api/**
apps/k8s/base/runner-config/skills/**
skills/**
.github/workflows/build-receiver.yaml
EOF
)"
got_receiver="$(surface_paths receiver)"
[ "${got_receiver}" = "${want_receiver}" ] || fail "receiver paths mismatch:
${got_receiver}"

# Exact web surface map (own dir + workflow, shared workspace files).
want_web_admin="$(cat <<'EOF'
apps/web-admin/**
packages/**
apps/api/**
turbo.json
eslint.config.mjs
pnpm-lock.yaml
pnpm-workspace.yaml
package.json
tsconfig.base.json
.github/workflows/build-web-admin.yaml
EOF
)"
got_web_admin="$(surface_paths web-admin)"
[ "${got_web_admin}" = "${want_web_admin}" ] || fail "web-admin paths mismatch:
${got_web_admin}"

# Runner and CLI own their workflow files.
grep -qx '.github/workflows/build-runner.yaml' <<< "$(surface_paths runner)" \
  || fail "runner paths missing build-runner.yaml"
grep -qx '.github/workflows/build-cli.yaml' <<< "$(surface_paths cli)" \
  || fail "cli paths missing build-cli.yaml"
grep -qx 'apps/api/\*\*' <<< "$(surface_paths cli)" \
  || fail "cli paths missing apps/api/**"

# Unknown surface fails non-zero.
rc=0
surface_paths nope > /dev/null 2>&1 || rc=$?
[ "${rc}" -ne 0 ] || fail "unknown surface exited 0"

# Direct execution prints the same map.
got_direct="$(bash "${SCRIPT_DIR}/release-surfaces.sh" runner)"
[ "${got_direct}" = "$(surface_paths runner)" ] || fail "direct execution mismatch"

echo "PASS: release-surfaces.sh contract tests passed"

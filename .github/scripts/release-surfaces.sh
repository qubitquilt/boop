#!/usr/bin/env bash
# Path-ownership map for per-surface releases. Single source of truth
# for release-plan.sh and release-notes.sh: which paths a surface owns
# decides whether it changed since its last tag and which commits land
# in its release notes.
#
# Usage (sourced):
#
#   source .github/scripts/release-surfaces.sh
#   surface_paths receiver
#
# Or executed directly: release-surfaces.sh <surface> prints the same.
#
# Unknown surface exits non-zero. Paths are git pathspecs as written
# (`dir/**` glob form); consumers that pass them to git may strip a
# trailing `/**` to get a recursive directory pathspec.

# All releasable surfaces, in plan output order.
RELEASE_SURFACES="receiver runner cli web-admin web-tenant web-site"

surface_paths() {
  local surface="$1"
  case "${surface}" in
    receiver)
      printf '%s\n' \
        'apps/receiver/**' \
        'apps/api/**' \
        'apps/k8s/base/runner-config/skills/**' \
        'skills/**' \
        '.github/workflows/build-receiver.yaml'
      ;;
    runner)
      printf '%s\n' \
        'apps/runner/**' \
        'apps/k8s/base/runner-config/skills/**' \
        'skills/**' \
        '.github/workflows/build-runner.yaml'
      ;;
    cli)
      printf '%s\n' \
        'apps/cli/**' \
        'apps/api/**' \
        '.github/workflows/build-cli.yaml'
      ;;
    web-admin | web-tenant | web-site)
      printf '%s\n' \
        "apps/${surface}/**" \
        'packages/**' \
        'apps/api/**' \
        'turbo.json' \
        'eslint.config.mjs' \
        'pnpm-lock.yaml' \
        'pnpm-workspace.yaml' \
        'package.json' \
        'tsconfig.base.json' \
        ".github/workflows/build-${surface}.yaml"
      ;;
    *)
      echo "surface_paths: unknown surface '${surface}'" >&2
      return 1
      ;;
  esac
}

# Echo the RELEASE_SURFACES list. Fails if any listed surface is unknown
# to surface_paths (guards the two lists drifting apart).
release_surface_list() {
  local s
  for s in ${RELEASE_SURFACES}; do
    surface_paths "${s}" > /dev/null || return 1
    printf '%s\n' "${s}"
  done
}

if [ "${BASH_SOURCE[0]:-}" = "${0:-}" ]; then
  surface_paths "${1:-}"
fi

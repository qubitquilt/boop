#!/usr/bin/env bash
# Fail before the scan when the Sonar destination is missing. The
# value is a repository secret; this reads it only to test emptiness
# and never prints it.
set -euo pipefail

if [ -z "${SONAR_HOST_URL:-}" ]; then
  echo "::error::SONAR_HOST_URL is empty. Set the repository secret to the SonarQube server URL (use https://sonarcloud.io for SonarCloud)."
  exit 1
fi

#!/usr/bin/env bash
# Install the tools the Sonar scanner action needs on a self-hosted
# runner. The scanner bundles its own JRE; this covers the download and
# signature-verification tools only. Nothing is installed when the
# runner image already carries them.
set -euo pipefail

missing=()
for tool in curl jq unzip gpg dirmngr; do
  command -v "$tool" >/dev/null 2>&1 || missing+=("$tool")
done

if [ ${#missing[@]} -eq 0 ]; then
  echo "All Sonar scanner prerequisites are present."
  exit 0
fi

echo "Installing missing prerequisites: ${missing[*]}"
if [ "$(id -u)" -eq 0 ]; then
  apt-get update
  apt-get install -y --no-install-recommends "${missing[@]}"
else
  sudo apt-get update
  sudo apt-get install -y --no-install-recommends "${missing[@]}"
fi

#!/usr/bin/env bash
# Contract test for sonarqube-prereqs.sh.
#
# The install branch runs apt-get, so the test drives it with a fake
# PATH: one case where every tool exists (no install), and one install
# case per tool that must be pinned (dirmngr for the scanner action,
# jq for the gate report), each checking that sudo installs exactly
# that package. All fakes use an absolute bash shebang because PATH is
# narrowed.
set -euo pipefail
SCRIPT=".github/scripts/sonarqube-prereqs.sh"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "FAIL: $1"
  exit 1
}

make_tool() {
  local path="$1"
  cat > "${path}" <<'SH'
#!/bin/bash
exit 0
SH
  chmod +x "${path}"
}

# --- 1. Every tool present: no install --------------------------------
present="${work}/present"
mkdir -p "${present}"
for tool in curl jq unzip gpg dirmngr; do
  make_tool "${present}/${tool}"
done
out="$(PATH="${present}" /bin/bash "$SCRIPT" 2>&1)" || fail "present tools should pass: ${out}"
echo "${out}" | grep -q "All Sonar scanner prerequisites are present" \
  || fail "the present path was not reported: ${out}"
echo "ok: a complete runner installs nothing"

# --- 2. One tool missing: install exactly it through sudo ------------
missing="${work}/missing"
mkdir -p "${missing}"
for tool in curl jq unzip gpg; do
  make_tool "${missing}/${tool}"
done
cat > "${missing}/id" <<'SH'
#!/bin/bash
echo 1000
SH
chmod +x "${missing}/id"
cat > "${missing}/sudo" <<'SH'
#!/bin/bash
printf '%s\n' "$*" >> "${SUDO_LOG:?}"
exit 0
SH
chmod +x "${missing}/sudo"
export SUDO_LOG="${work}/sudo.log"
out="$(PATH="${missing}" /bin/bash "$SCRIPT" 2>&1)" || fail "the install path should pass with a fake sudo: ${out}"
echo "${out}" | grep -q "Installing missing prerequisites: dirmngr" \
  || fail "dirmngr was not named as missing: ${out}"
mapfile -t sudo_calls < "${SUDO_LOG}"
[ "${#sudo_calls[@]}" -eq 2 ] \
  || fail "expected exactly two sudo calls: $(cat "${SUDO_LOG}")"
[ "${sudo_calls[0]}" = "apt-get update" ] \
  || fail "the package lists were not updated first: $(cat "${SUDO_LOG}")"
[ "${sudo_calls[1]}" = "apt-get install -y --no-install-recommends dirmngr" ] \
  || fail "dirmngr was not installed after the update: $(cat "${SUDO_LOG}")"
echo "ok: a missing tool updates the package lists, then installs it through sudo"

# --- 3. jq missing: install exactly jq through sudo -------------------
# Case 2 stubs every tool except dirmngr, so dropping jq from the
# install loop would still pass it. Omitting jq here pins the gate
# report's dependency on the prereqs script.
missing_jq="${work}/missing-jq"
mkdir -p "${missing_jq}"
for tool in curl unzip gpg dirmngr; do
  make_tool "${missing_jq}/${tool}"
done
cp "${missing}/id" "${missing_jq}/id"
cp "${missing}/sudo" "${missing_jq}/sudo"
export SUDO_LOG="${work}/sudo-jq.log"
out="$(PATH="${missing_jq}" /bin/bash "$SCRIPT" 2>&1)" || fail "the install path should pass with a fake sudo: ${out}"
echo "${out}" | grep -q "Installing missing prerequisites: jq" \
  || fail "jq was not named as missing: ${out}"
mapfile -t sudo_calls < "${SUDO_LOG}"
[ "${#sudo_calls[@]}" -eq 2 ] \
  || fail "expected exactly two sudo calls: $(cat "${SUDO_LOG}")"
[ "${sudo_calls[0]}" = "apt-get update" ] \
  || fail "the package lists were not updated first: $(cat "${SUDO_LOG}")"
[ "${sudo_calls[1]}" = "apt-get install -y --no-install-recommends jq" ] \
  || fail "jq was not installed after the update: $(cat "${SUDO_LOG}")"
echo "ok: a missing jq updates the package lists, then installs it through sudo"

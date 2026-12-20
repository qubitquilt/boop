#!/usr/bin/env bash
# Contract test for commit-digest-sync.sh.
#
# Uses a fake `gh` on PATH to record calls and capture the GraphQL
# payload sent via `--input`, verifying branch ref creation, payload
# shape, base64 encoding, and GraphQL error surfacing without calling
# GitHub.
set -euo pipefail

SCRIPT=".github/scripts/commit-digest-sync.sh"
REPO="qubitquilt/boop"
BRANCH="chore/sync-image-digests-123"
HEAD_OID="1111111111111111111111111111111111111111"
COMMIT_OID="2222222222222222222222222222222222222222"
HEADLINE="chore(deps): update image digests"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

fakebin="${work}/bin"
mkdir -p "${fakebin}"
calls="${work}/calls"
captured="${work}/payload.json"

file_a="${work}/a.yaml"
file_b="${work}/b.yaml"
printf 'image: foo@sha256:aaa\n' > "${file_a}"
printf 'image: bar@sha256:bbb\n' > "${file_b}"

cat > "${fakebin}/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${GH_CALLS}"
if [ "${1:-}" = "api" ] && [ "${2:-}" = "graphql" ]; then
  shift 2
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "--input" ]; then
      cp "$2" "${GH_PAYLOAD}"
      shift 2
    else
      shift
    fi
  done
  case "${CASE}" in
    create-ok | update-ok)
      printf '{"data":{"createCommitOnBranch":{"commit":{"oid":"%s","url":"https://github.com/example/commit/%s"}}}}\n' "${COMMIT_OID}" "${COMMIT_OID}"
      exit 0
      ;;
    graphql-error)
      printf '{"data":{"createCommitOnBranch":null},"errors":[{"message":"Branch expected head OID mismatch"}]}\n'
      exit 0
      ;;
    missing-oid)
      printf '{"data":{"createCommitOnBranch":{"commit":{"oid":null}}}}\n'
      exit 0
      ;;
    *)
      printf 'unexpected fixture %s\n' "${CASE}" >&2
      exit 99
      ;;
  esac
fi
if [ "${1:-}" = "api" ] && [ "${2:-}" = "-X" ] && [ "${3:-}" = "POST" ]; then
  printf '{"ref":"refs/heads/created"}\n'
  exit 0
fi
printf 'unexpected gh call: %s\n' "$*" >&2
exit 98
EOF
chmod 0755 "${fakebin}/gh"

fail() {
  echo "FAIL: $1"
  exit 1
}

run_case() {
  local case_name="$1" is_update="$2" expected_rc="$3" want="$4"
  : > "${calls}"
  : > "${captured}"
  local rc=0 out
  out="$(
    PATH="${fakebin}:${PATH}" CASE="${case_name}" GH_CALLS="${calls}" GH_PAYLOAD="${captured}" \
      COMMIT_OID="${COMMIT_OID}" \
      bash "${SCRIPT}" "${REPO}" "${BRANCH}" "${HEAD_OID}" "${is_update}" "${HEADLINE}" "${file_a}" "${file_b}" 2>&1
  )" || rc=$?

  if [ "${rc}" -ne "${expected_rc}" ]; then
    fail "${case_name}: expected exit ${expected_rc}, got ${rc} (output: ${out})"
  fi
  if [[ "${out}" != *"${want}"* ]]; then
    fail "${case_name}: expected output containing '${want}', got: ${out}"
  fi
}

# 1. Create path: creates ref, sends valid GraphQL payload with literal $input.
run_case create-ok false 0 "Created signed commit ${COMMIT_OID} on ${BRANCH}."
grep -q "POST repos/${REPO}/git/refs" "${calls}" || fail "create-ok: did not create remote ref"
grep -q "sha=${HEAD_OID}" "${calls}" || fail "create-ok: ref creation did not pass HEAD_OID"
jq -e --arg repo "${REPO}" --arg branch "${BRANCH}" --arg oid "${HEAD_OID}" --arg hl "${HEADLINE}" \
  '
  (.query | contains("mutation($input: CreateCommitOnBranchInput!)")) and
  .variables.input.branch.repositoryNameWithOwner == $repo and
  .variables.input.branch.branchName == $branch and
  .variables.input.expectedHeadOid == $oid and
  .variables.input.message.headline == $hl and
  (.variables.input.fileChanges.additions | length) == 2
  ' "${captured}" > /dev/null || fail "create-ok: malformed GraphQL payload: $(cat "${captured}")"

want_b64_a="$(base64 < "${file_a}" | tr -d '\n')"
got_b64_a="$(jq -r '.variables.input.fileChanges.additions[0].contents' "${captured}")"
if [ "${got_b64_a}" != "${want_b64_a}" ]; then
  fail "create-ok: base64 mismatch for ${file_a}"
fi

# 2. Update path: skips ref creation.
run_case update-ok true 0 "Created signed commit ${COMMIT_OID} on ${BRANCH}."
if grep -q "POST repos/" "${calls}"; then
  fail "update-ok: must not recreate branch ref on update"
fi

# 3. GraphQL HTTP 200 error array surfaces .errors[0].message.
run_case graphql-error true 1 "Branch expected head OID mismatch"

# 4. Missing/null commit OID fails loudly.
run_case missing-oid true 1 "did not return a commit OID"

# 5. Missing args exits 2.
rc=0
bash "${SCRIPT}" > /dev/null 2>&1 || rc=$?
if [ "${rc}" -ne 2 ]; then
  fail "usage: expected exit 2, got ${rc}"
fi

echo "PASS: all commit-digest-sync.sh contract tests passed"

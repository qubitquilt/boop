#!/bin/sh
# BOOP-398: copy every legacy RustFS object to the erasure-coded pool.
#
# Mounted into the manual copy Job (copy-legacy-to-ec-job.yaml) from a
# ConfigMap the operator creates from this file; see the BOOP-398
# runbook in docs/operations.md. The Job is intentionally NOT in the
# sibling kustomization.yaml: ArgoCD must never create, recreate, or
# retry this one-shot copy on its own.
#
# Environment:
#   DEST_ENDPOINT      EC pool endpoint, e.g.
#                      http://rustfs-ec.rustfs.svc.cluster.local:9000
#   SOURCE_ENDPOINTS   Space-separated legacy pod endpoints, one per
#                      legacy pod (currently three), e.g.
#                      "http://10.0.0.1:9000 http://10.0.0.2:9000 ..."
#                      Source indices in diagnostics are 0-based, in
#                      the same order.
#   BUCKET_NAME        From the rustfs-config ConfigMap.
#   RUSTFS_ACCESS_KEY / RUSTFS_SECRET_KEY
#                      From the rustfs-admin secret (envFrom).
#
# Exit contract (also documented in the runbook):
#   0  every source listing completed with no per-object failures
#   1  per-object or per-source failures; the FAIL lines on stderr
#      are the work list for the rerun
#   2  preflight configuration error (unset/placeholder endpoint,
#      DEST_ENDPOINT equal to a source endpoint, unset bucket or
#      credentials, missing jq/sha256sum); no S3 call was made and
#      nothing was copied
#
# Stdout carries ONLY one `key|sha256|size` line per copied object —
# the same field order and delimiter as the artifacts dump the
# runbook diffs it against. SKIP/FAIL diagnostics go to stderr.
# A FAIL line's first token names its subject: `FAIL key=<key> ...`
# for an object, `FAIL source=<label> ...` for a whole source
# listing. Any failure makes the Job exit nonzero.
#
# Size-only skipping cannot distinguish two different objects with
# the same key and size on different legacy pods. The runbook's
# sha256 reconciliation against the artifacts table is the gate
# that catches that case; do not flip the live selector until it
# is clean.
set -u
# Maximum object size the scratch space can hold, in bytes: 2 GiB minus
# 64 MiB of headroom below the scratch emptyDir's 2 GiB sizeLimit (the
# volume is shared with the listing page and entries files). An object
# at or above this size would fill the scratch dir and trigger pod
# eviction before the download completes, leaving no FAIL line in the
# rerun work list. Must be a positive integer number of bytes.
MAX_OBJECT_SIZE=${MAX_OBJECT_SIZE:-2080374784}
failures=0
tmp_object=""
failure_list=$(mktemp /tmp/rustfs-migration-failures.XXXXXX)
err_file=$(mktemp /tmp/rustfs-migration-error.XXXXXX)

cleanup_tmp() {
  if [ -n "$tmp_object" ]; then
    rm -f "$tmp_object"
    tmp_object=""
  fi
}
trap 'cleanup_tmp; exit 143' TERM
trap 'cleanup_tmp; exit 130' INT
trap cleanup_tmp EXIT

# record_failure <key|source> <subject> <message>
record_failure() {
  failures=$((failures + 1))
  printf 'FAIL %s=%s %s\n' "$1" "$2" "$3" >> "$failure_list"
  printf 'FAIL %s=%s: %s\n' "$1" "$2" "$3" >&2
}

check_endpoint() {
  case "$2" in
    ''|*REPLACE_WITH_*)
      echo "endpoint $1 is unset or still a placeholder; fill it in before applying this Job" >&2
      exit 2
      ;;
  esac
}
check_endpoint DEST_ENDPOINT "${DEST_ENDPOINT:-}"
if [ -z "${SOURCE_ENDPOINTS:-}" ]; then
  echo "SOURCE_ENDPOINTS is unset; list one legacy pod endpoint per pod, space-separated" >&2
  exit 2
fi
# SOURCE_ENDPOINTS is a space-separated list by contract; the
# unquoted expansions below are the splitting, not a bug.
# shellcheck disable=SC2086
for source_endpoint in $SOURCE_ENDPOINTS; do
  check_endpoint SOURCE_ENDPOINTS "$source_endpoint"
done
# A DEST_ENDPOINT equal to a source would SKIP every key and exit 0,
# reading exactly like a completed migration. Compare with any
# trailing slash trimmed.
dest_cmp=${DEST_ENDPOINT%/}
# shellcheck disable=SC2086
for source_endpoint in $SOURCE_ENDPOINTS; do
  if [ "${source_endpoint%/}" = "$dest_cmp" ]; then
    echo "DEST_ENDPOINT ($DEST_ENDPOINT) must differ from every SOURCE_ENDPOINTS entry; got a source endpoint" >&2
    exit 2
  fi
done
if [ -z "${BUCKET_NAME:-}" ]; then
  echo "BUCKET_NAME is unset" >&2
  exit 2
fi
if [ -z "${RUSTFS_ACCESS_KEY:-}" ] || [ -z "${RUSTFS_SECRET_KEY:-}" ]; then
  echo "rustfs-admin credentials are not populated" >&2
  exit 2
fi
if ! command -v jq >/dev/null 2>&1; then
  echo "jq is required but missing from this image" >&2
  exit 2
fi
if ! command -v sha256sum >/dev/null 2>&1; then
  echo "sha256sum is required but missing from this image" >&2
  exit 2
fi
case "$MAX_OBJECT_SIZE" in
  ''|*[!0-9]*)
    echo "MAX_OBJECT_SIZE must be a positive integer number of bytes" >&2
    exit 2
    ;;
esac
if [ "$MAX_OBJECT_SIZE" -le 0 ]; then
  echo "MAX_OBJECT_SIZE must be a positive integer number of bytes" >&2
  exit 2
fi

export AWS_ACCESS_KEY_ID="$RUSTFS_ACCESS_KEY"
export AWS_SECRET_ACCESS_KEY="$RUSTFS_SECRET_KEY"
export AWS_DEFAULT_REGION=us-east-1
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null

# fetch_page <endpoint> <continuation-token-or-empty> <outfile>
# Returns the aws status; the caller records the failure so the
# message can name the source. --no-paginate is load-bearing: the
# aws-cli default auto-paginates and merges every page into one
# JSON body with no IsTruncated or NextContinuationToken, which
# would silently bypass the manual token guards below. One page
# per call keeps IsTruncated explicit (true or false) per page.
fetch_page() {
  if [ -n "$2" ]; then
    aws --no-cli-pager --no-paginate --endpoint-url "$1" s3api list-objects-v2 \
      --bucket "$BUCKET_NAME" --continuation-token "$2" > "$3"
  else
    aws --no-cli-pager --no-paginate --endpoint-url "$1" s3api list-objects-v2 \
      --bucket "$BUCKET_NAME" > "$3"
  fi
}

# copy_object <key> <listing-size> <source-endpoint> <source-label>
# SKIP/recopy/copy one object. Returns nonzero only when a failure
# was recorded; a skip is handled (0) and emits nothing on stdout.
copy_object() {
  co_key=$1
  co_source_size=$2
  co_source_endpoint=$3
  co_source_label=$4

  head_status=0
  dest_head=$(aws --no-cli-pager --endpoint-url "$DEST_ENDPOINT" s3api head-object --bucket "$BUCKET_NAME" --key "$co_key" </dev/null 2>"$err_file") || head_status=$?
  if [ "$head_status" -eq 0 ]; then
    dest_size=$(printf '%s' "$dest_head" | jq -r '.ContentLength // empty' 2>/dev/null || true)
    if [ -n "$dest_size" ] && [ "$dest_size" = "$co_source_size" ]; then
      printf 'SKIP %s %s (already on EC with matching size)\n' "$co_key" "$co_source_size" >&2
      return 0
    fi
    printf 'RECOPY %s dest size %s != source size %s\n' "$co_key" "${dest_size:-unreadable}" "$co_source_size" >&2
  else
    head_error=$(cat "$err_file")
    case "$head_error" in
      *"An error occurred (404) when calling the HeadObject operation"*|*"An error occurred (NotFound)"*|*"NoSuchKey"*)
        ;;
      *)
        record_failure key "$co_key" "head-object on EC failed for a non-404 reason; not copied"
        return 1
        ;;
    esac
  fi

  # Reject an object too large for the scratch space before downloading
  # it, so the pod is never evicted mid-copy and the FAIL line is in the
  # rerun work list.
  if [ "$co_source_size" -ge "$MAX_OBJECT_SIZE" ]; then
    record_failure key "$co_key" "object size $co_source_size reaches or exceeds scratch limit; not copied"
    return 1
  fi

  tmp_object=$(mktemp /tmp/rustfs-migration-object.XXXXXX)
  if ! aws --no-cli-pager --endpoint-url "$co_source_endpoint" s3api get-object --bucket "$BUCKET_NAME" --key "$co_key" "$tmp_object" >/dev/null </dev/null; then
    record_failure key "$co_key" "get-object from $co_source_label failed"
    cleanup_tmp
    return 1
  fi
  actual_size=$(wc -c < "$tmp_object" | tr -d ' ')
  if [ "$actual_size" != "$co_source_size" ]; then
    record_failure key "$co_key" "downloaded size $actual_size != listing size $co_source_size"
    cleanup_tmp
    return 1
  fi
  object_sha=$(sha256sum "$tmp_object" | awk '{print $1}')
  if ! aws --no-cli-pager --endpoint-url "$DEST_ENDPOINT" s3api put-object --bucket "$BUCKET_NAME" --key "$co_key" --body "$tmp_object" >/dev/null </dev/null; then
    record_failure key "$co_key" "put-object to EC failed"
    cleanup_tmp
    return 1
  fi
  verify_status=0
  verify_head=$(aws --no-cli-pager --endpoint-url "$DEST_ENDPOINT" s3api head-object --bucket "$BUCKET_NAME" --key "$co_key" </dev/null 2>"$err_file") || verify_status=$?
  if [ "$verify_status" -ne 0 ]; then
    record_failure key "$co_key" "head-verify after put failed"
    cleanup_tmp
    return 1
  fi
  dest_size_after=$(printf '%s' "$verify_head" | jq -r '.ContentLength // empty' 2>/dev/null || true)
  if [ "$dest_size_after" != "$actual_size" ]; then
    record_failure key "$co_key" "head-verify size ${dest_size_after:-unreadable} != copied size $actual_size"
    cleanup_tmp
    return 1
  fi
  printf '%s|%s|%s\n' "$co_key" "$object_sha" "$actual_size"
  cleanup_tmp
  return 0
}

source_index=-1
# shellcheck disable=SC2086
for source_endpoint in $SOURCE_ENDPOINTS; do
  source_index=$((source_index + 1))
  source_label="source-$source_index ($source_endpoint)"
  continuation_token=""
  previous_token=""
  page_file=$(mktemp /tmp/rustfs-migration-page.XXXXXX)
  entries_file=$(mktemp /tmp/rustfs-migration-entries.XXXXXX)
  while :; do
    if ! fetch_page "$source_endpoint" "$continuation_token" "$page_file"; then
      record_failure source "$source_label" "list-objects-v2 failed; this source listing is incomplete"
      break
    fi
    if ! jq -e 'type == "object"' "$page_file" >/dev/null 2>&1; then
      record_failure source "$source_label" "list-objects-v2 did not return a JSON object; this source listing is incomplete"
      break
    fi
    if ! jq -r '(.Contents // [])[] | "\(.Key)\t\(.Size)"' "$page_file" > "$entries_file"; then
      record_failure source "$source_label" "could not parse list-objects-v2 Contents; this source listing is incomplete"
      break
    fi
    # Only an explicit false ends a listing cleanly. A missing or
    # non-boolean IsTruncated must not read as "last page": the keys
    # beyond it would be skipped silently with exit 0.
    is_truncated=$(jq -r 'if .IsTruncated == null then "missing" elif .IsTruncated then "true" else "false" end' "$page_file")
    next_token=$(jq -r '.NextContinuationToken // ""' "$page_file")

    while IFS="$(printf '\t')" read -r key source_size; do
      case "$source_size" in
        ''|*[!0-9]*)
          record_failure key "$key" "listing size is not numeric: $source_size"
          continue
          ;;
      esac
      copy_object "$key" "$source_size" "$source_endpoint" "$source_label" || true
    done < "$entries_file"

    if [ "$is_truncated" = "false" ]; then
      break
    fi
    if [ "$is_truncated" != "true" ]; then
      record_failure source "$source_label" "list-objects-v2 IsTruncated is $is_truncated, not an explicit true/false; this source listing is incomplete"
      break
    fi
    if [ -z "$next_token" ]; then
      record_failure source "$source_label" "IsTruncated is true but NextContinuationToken is empty"
      break
    fi
    if [ "$next_token" = "$continuation_token" ] || [ "$next_token" = "$previous_token" ]; then
      record_failure source "$source_label" "NextContinuationToken did not advance"
      break
    fi
    previous_token="$continuation_token"
    continuation_token="$next_token"
  done
  rm -f "$page_file" "$entries_file"
done

if [ "$failures" -gt 0 ]; then
  printf 'migration failed: %s object(s) failed\n' "$failures" >&2
  printf 'failures:\n' >&2
  cat "$failure_list" >&2
  rm -f "$failure_list" "$err_file"
  exit 1
fi
printf 'migration complete: no failures\n' >&2
rm -f "$failure_list" "$err_file"

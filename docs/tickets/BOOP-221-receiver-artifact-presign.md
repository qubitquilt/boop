# BOOP-221: receiver — artifact upload + presign endpoints

## Goal

The receiver serves three endpoints for the artifact pipeline:

- `POST /api/runs/<jobName>/artifacts/presign` — mint a short-
  lived presigned PUT URL with the Object Lock retention header
  attached.
- `POST /api/runs/<jobName>/artifacts/index` — record the
  uploaded artifact's metadata so the dashboard can list
  "artifacts for run X."
- `GET /api/runs/<jobName>/artifacts/presign-get` — mint a
  short-lived presigned GET URL for the run detail page
  (BOOP-281d).

## Sub-tickets

- 221a: add `apps/receiver/internal/artifacts/client.go`.
  Wraps `minio-go` (RustFS is S3-compatible). Reads
  `RUSTFS_ENDPOINT`, `RUSTFS_ACCESS_KEY`, `RUSTFS_SECRET_KEY`
  from the env. The client is process-wide, lazily initialized
  on first use.
- 221b: add `PresignPutUpload(ctx, key, ttl, retention)` and
  `PresignGetDownload(ctx, key, ttl)` in
  `apps/receiver/internal/artifacts/presign.go`. PUT URLs
  carry the Object Lock headers (BOOP-220c). GET URLs have a
  5-minute TTL by default; PUT URLs default to 15 minutes.
- 221c: add `apps/receiver/internal/webhook/artifacts.go`
  with the three handlers. All gate on `checkJobToken`
  (BOOP-213). Key naming convention:
  `<tenantID>/<owner>-<name>/<jobName>/<artifactKind>/<filename>`.
- 221d: add the `artifacts` table to the store: `run_id`,
  `kind` (`prompt`, `response`, `diff`, `tool_invocation`,
  `telemetry`), `s3_key`, `size_bytes`, `sha256`,
  `created_at`, `uploaded_at` (nullable until PUT completes).
  Index on `(run_id, kind)`.
- 221e: helpers in
  `apps/receiver/internal/store/artifacts.go`:
  `RecordArtifact`, `MarkArtifactUploaded`, `ListArtifacts`,
  `GetArtifact`.

## Files

- `apps/receiver/internal/artifacts/client.go` (new)
- `apps/receiver/internal/artifacts/presign.go` (new)
- `apps/receiver/internal/artifacts/presign_test.go` (new)
- `apps/receiver/internal/webhook/artifacts.go` (new)
- `apps/receiver/internal/store/migrations.go` (artifacts
  table)
- `apps/receiver/internal/store/artifacts.go` (new helpers)
- `apps/receiver/cmd/receiver/main.go` (route registration)

## Exit criterion

A test runner POSTs to
`/api/runs/<jobName>/artifacts/presign` with
`{kind: "prompt"}`; receives a presigned URL; PUTs a 1 KB JSON
body to it; then POSTs to
`/api/runs/<jobName>/artifacts/index` with the key + sha256.
The row lands in the artifacts table.
`mc stat local/boop-artifacts/<tenant>/<repo>/<jobName>/prompt.json`
shows the object exists and has a retention date 90 days out.
The presign-get endpoint returns a working URL that downloads
the same bytes.

## Depends on

- BOOP-220

## Stack slot

13.
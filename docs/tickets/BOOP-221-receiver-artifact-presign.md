# BOOP-221: receiver — artifact upload + presign endpoints ✓ landed

## Status

Landed as `b46a4cf` (squashed into PR #231, BOOP-220..231).
Files: `apps/receiver/internal/artifacts/{client,presign,
presign_test}.go`, `apps/receiver/internal/webhook/artifacts.go`,
`apps/receiver/internal/store/artifacts.go`,
`apps/receiver/internal/store/migrations.go` (v9 adds the
`artifacts` table). One review-flagged change landed in this
batch: the key-safe regex (objectKeyRe) + `..` block in
`safeObjectKey` — the previous shape was permissive and
allowed path-traversal in the object key.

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
  on first use. Endpoint URL strips any trailing slash and
  forces HTTPS-or-bare-HTTP per the env value; the receiver
  does not negotiate TLS termination (Traefik handles that
  upstream).
- 221b: add `PresignPutUpload(ctx, key, ttl, retention)` and
  `PresignGetDownload(ctx, key, ttl)` in
  `apps/receiver/internal/artifacts/presign.go`. PUT URLs
  carry the Object Lock headers (`x-amz-object-lock-mode:
  COMPLIANCE` and
  `x-amz-object-lock-retain-until-date: <RFC3339>`) so each
  uploaded artifact gets its own retention window, not the
  bucket's default. GET URLs have a 5-minute TTL by default;
  PUT URLs default to 15 minutes. The `retention` argument
  defaults to the BOOP-220 bucket's default retention
  (read from the same ConfigMap, surfaced as
  `RUSTFS_BUCKET_RETENTION_DAYS` at receiver startup) but a
  per-artifact override is allowed (the run detail page
  can pin a longer retention for compliance audits).
- 221c: add `apps/receiver/internal/webhook/artifacts.go`
  with the three handlers. All gate on `checkJobToken`
  (BOOP-213). Key naming convention:
  `<tenantID>/<owner>-<name>/<jobName>/<artifactKind>/<filename>`.
  The `<tenantID>` segment is the BOOP-210 tenant slug;
  `<artifactKind>` is one of `prompt`, `response`, `diff`,
  `tool_invocation`, `telemetry`.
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
- `apps/receiver/cmd/receiver/main.go` (route registration
  + read `RUSTFS_BUCKET_RETENTION_DAYS` from the same
  ConfigMap BOOP-220 writes)

## Exit criterion

A test runner POSTs to
`/api/runs/<jobName>/artifacts/presign` with
`{kind: "prompt"}`; receives a presigned URL; PUTs a 1 KB JSON
body to it; then POSTs to
`/api/runs/<jobName>/artifacts/index` with the key + sha256.
The row lands in the artifacts table.
`mc stat local/boop-artifacts/<tenant>/<repo>/<jobName>/prompt.json`
shows the object exists and has a retention date matching the
bucket's default (or the per-artifact override when supplied).
The presign-get endpoint returns a working URL that downloads
the same bytes.

## Depends on

- BOOP-220

## Stack slot

13.

## Note

Object Lock retention is per-artifact, not just per-bucket.
The receiver reads the bucket default from the BOOP-220
ConfigMap (`RUSTFS_BUCKET_RETENTION_DAYS`) at startup and
applies it to every presigned PUT URL. A per-artifact override
is allowed (the run detail page may pin a longer retention
for compliance audits); the override must be a multiple of
24 hours (Compliance mode rejects non-multiple-day
retentions). This is the same shape as BOOP-213's per-Job
HMAC tokens — bucket-level default, per-call override,
server-side enforcement.

Key naming uses the BOOP-210 tenant slug (not the GitHub
`installation_id`) because the dashboard groups artifacts by
tenant. A tenant's slug is stable across installs and
matches what the tenant UI shows.
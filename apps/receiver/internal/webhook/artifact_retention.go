package webhook

// #1007: the frozen-input retention policy and the blob lifecycle.
//
// The bucket is created with Object Lock in Compliance mode and a
// default retention (BOOP-17/BOOP-399). That default is a floor: a
// blob cannot be deleted before its retain-until date. #1007 turns the
// default into an explicit policy for review inputs and makes the
// other half real — after the lock passes, the receiver deletes the
// object and keeps a tombstone that says what was removed.
//
// Policy, in one place:
//
//   - the effective window is the bucket default (90 days unless the
//     deployment configures otherwise);
//   - a tenant's `retention.artifact_days` may extend it, never shorten
//     it, and is capped at the bucket bootstrap's 1..3650 range;
//   - a runner's per-artifact `retention_days` may extend the
//     tenant/bucket value for that object, with the same cap.
//
// "May extend" is deliberate. Shortening a Compliance window is not
// possible after the PUT, so accepting a shorter request would only
// misreport what the object's lock actually is.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

const (
	// defaultBlobRetentionDays matches the BOOP-17 ConfigMap default
	// when the deployment leaves RUSTFS_BUCKET_RETENTION_DAYS empty.
	defaultBlobRetentionDays = 90
	// maxBlobRetentionDays matches the bootstrap-bucket Job's accepted
	// range (1..3650). The receiver caps here even though the ConfigMap
	// itself is unvalidated, so a bad startup value cannot ask RustFS
	// for a lock the Job would have refused.
	maxBlobRetentionDays = 3650
	// blobSweepBatch bounds one retention tick. The next tick continues
	// with the oldest remaining rows.
	blobSweepBatch = 200
	// tenantPurgeBatch bounds the immediate offboard delete. Anything
	// left is still covered by the global sweep at expiry.
	tenantPurgeBatch = 500
)

// effectiveBlobRetentionDays resolves the window the receiver applies to
// one object. Every input is a candidate extension; the largest wins,
// clamped to the bootstrap Job's range.
func effectiveBlobRetentionDays(bucketDefault, tenantDays, requestDays int) int {
	days := bucketDefault
	if days <= 0 {
		days = defaultBlobRetentionDays
	}
	days = clampBlobRetentionDays(days)
	for _, candidate := range []int{tenantDays, requestDays} {
		if candidate <= 0 {
			continue
		}
		if extended := clampBlobRetentionDays(candidate); extended > days {
			days = extended
		}
	}
	return days
}

func clampBlobRetentionDays(days int) int {
	if days <= 0 {
		return defaultBlobRetentionDays
	}
	if days > maxBlobRetentionDays {
		return maxBlobRetentionDays
	}
	return days
}

// tenantBlobRetentionDays reads `retention.artifact_days` from the
// tenant_config JSON. A missing document, an empty object, or a
// malformed value means "no tenant extension", never a zero-day policy.
func tenantBlobRetentionDays(raw json.RawMessage) int {
	if len(raw) == 0 {
		return 0
	}
	var doc struct {
		ArtifactDays int `json:"artifact_days"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return 0
	}
	if doc.ArtifactDays < 0 {
		return 0
	}
	return doc.ArtifactDays
}

// artifactKeyPrefix is the tenant/run prefix every artifact key for a
// run must carry. The index and presign-get routes use it to refuse a
// key that belongs to another run or another tenant; without the check
// a job token could name any key in the bucket.
func artifactKeyPrefix(tenantID, owner, name, jobName string) string {
	if tenantID == "" {
		// Legacy single-tenant shape: artifactKey promotes
		// "<owner>-<name>" into the tenant segment.
		tenantID = owner + "-" + name
	}
	return tenantID + "/" + owner + "-" + name + "/" + jobName + "/"
}

// resolveBlobRetention applies the policy to one run and request. A
// missing tenant_config row is not a failure — it means the tenant has
// no override. A store error is different: falling back to the bucket
// default would mint a shorter lock than the tenant asked for, so the
// caller must fail the request instead of silently shortening it.
func (h *Handler) resolveBlobRetention(ctx context.Context, run store.Run, requestDays int) (int, error) {
	tenantDays := 0
	if run.TenantID != "" {
		cfg, err := h.store.GetTenantConfig(ctx, run.TenantID)
		switch {
		case err == nil:
			tenantDays = tenantBlobRetentionDays(cfg.Retention)
		case errors.Is(err, store.ErrUnknownTenantConfig):
			// No row: no tenant extension.
		default:
			return 0, fmt.Errorf("read tenant retention: %w", err)
		}
	}
	return effectiveBlobRetentionDays(h.cfg.RustFSBucketRetention, tenantDays, requestDays), nil
}

// sweepExpiredBlobs deletes the objects whose retain-until has passed
// and turns their ledger rows into tombstones. A delete failure (the
// lock is still in force, or RustFS is unreachable) leaves the row live
// and retries next tick; it never marks an existing object deleted.
func (h *Handler) sweepExpiredBlobs(ctx context.Context, now time.Time) (deleted, failed int) {
	if h.store == nil || h.artifactsClient == nil || !h.artifactsClient.Configured() {
		return 0, 0
	}
	due, err := h.store.ListDueBlobDeletions(ctx, now, blobSweepBatch)
	if err != nil {
		h.logger.Warn("blob retention sweep: list", "err", err)
		return 0, 1
	}
	for _, blob := range due {
		if err := h.artifactsClient.DeleteObject(ctx, blob.S3Key); err != nil {
			h.logger.Warn("blob retention sweep: delete", "key", blob.S3Key, "tenant", blob.TenantID, "err", err)
			// Move the row behind unattempted ones so a permanent
			// failure cannot starve the rest of the due queue.
			if ferr := h.store.MarkBlobDeleteAttemptFailed(ctx, blob.S3Key, now); ferr != nil {
				h.logger.Warn("blob retention sweep: record failed attempt", "key", blob.S3Key, "err", ferr)
			}
			failed++
			continue
		}
		if err := h.store.MarkBlobTombstoned(ctx, blob.S3Key, now); err != nil {
			h.logger.Warn("blob retention sweep: tombstone", "key", blob.S3Key, "err", err)
			failed++
			continue
		}
		deleted++
	}
	return deleted, failed
}

// purgeTenantBlobs is the offboard-side purge. Compliance decides what
// can leave now; anything still locked stays tracked and the sweep
// deletes it at expiry. The returned pending count is what a tombstone
// will cover later, so the audit row never implies a clean purge when a
// lock is still holding bytes.
func (h *Handler) purgeTenantBlobs(ctx context.Context, tenantID string, now time.Time) (deleted int64, pending int64, errs []string) {
	if h.store == nil || tenantID == "" {
		return 0, 0, nil
	}
	locked, err := h.store.CountLockedTenantBlobs(ctx, tenantID, now)
	if err != nil {
		return 0, 0, []string{fmt.Sprintf("blob count: %v", err)}
	}
	pending = locked
	if !h.artifactsClient.Configured() {
		if locked > 0 {
			return 0, locked, []string{"artifacts store not configured; blobs left for the retention sweep"}
		}
		return 0, 0, nil
	}
	due, err := h.store.ListDueTenantBlobDeletions(ctx, tenantID, now, tenantPurgeBatch)
	if err != nil {
		return 0, locked, []string{fmt.Sprintf("blob listing: %v", err)}
	}
	for _, blob := range due {
		if err := h.artifactsClient.DeleteObject(ctx, blob.S3Key); err != nil {
			errs = append(errs, fmt.Sprintf("blob %s: %v", blob.S3Key, err))
			if ferr := h.store.MarkBlobDeleteAttemptFailed(ctx, blob.S3Key, now); ferr != nil {
				errs = append(errs, fmt.Sprintf("blob %s attempt record: %v", blob.S3Key, ferr))
			}
			continue
		}
		if err := h.store.MarkBlobTombstoned(ctx, blob.S3Key, now); err != nil {
			errs = append(errs, fmt.Sprintf("blob %s tombstone: %v", blob.S3Key, err))
			continue
		}
		deleted++
	}
	return deleted, pending, errs
}

// blobRetentionSummary renders the policy for logs and operator output.
func blobRetentionSummary(days int) string {
	return fmt.Sprintf("%d days (Compliance floor; a blob cannot be deleted earlier)", days)
}

// artifactKeyBelongsToRun reports whether key is the run's key or sits
// under its prefix. The trailing slash makes the check segment-exact:
// run "job1" must not match "job10".
func artifactKeyBelongsToRun(key string, run store.Run, jobName string) bool {
	prefix := artifactKeyPrefix(run.TenantID, run.Owner, run.Repo, jobName)
	return key == strings.TrimSuffix(prefix, "/") || strings.HasPrefix(key, prefix)
}

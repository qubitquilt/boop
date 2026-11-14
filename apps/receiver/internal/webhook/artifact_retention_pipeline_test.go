package webhook

// #1007: the retention pipeline as a composition. These tests drive the
// real handlers and store against a stub S3 endpoint: presign resolves
// the tenant window, index records it, the sweep deletes the stored
// versions, and a failed delete leaves the row retryable.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/artifacts"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

type s3Stub struct {
	mu      sync.Mutex
	deleted []string
	failed  []string
	locked  func(key string) bool
}

func (s *s3Stub) deletedKeys() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.deleted...)
}

func newS3Stub(t *testing.T, locked func(string) bool) *httptest.Server {
	t.Helper()
	stub := &s3Stub{locked: locked}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.URL.Query().Get("prefix")
		if r.Method == http.MethodGet && r.URL.Query().Has("versions") {
			if key == "" {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`<ListVersionsResult><IsTruncated>false</IsTruncated></ListVersionsResult>`))
				return
			}
			var b strings.Builder
			b.WriteString(`<ListVersionsResult><Name>boop-artifacts</Name><Prefix>` + key + `</Prefix><IsTruncated>false</IsTruncated>`)
			fmt.Fprintf(&b, "<Version><Key>%s</Key><VersionId>v1</VersionId><IsLatest>true</IsLatest><LastModified>2026-11-14T00:00:00Z</LastModified><Size>3</Size><StorageClass>STANDARD</StorageClass></Version>", key)
			b.WriteString("</ListVersionsResult>")
			w.Header().Set("Content-Type", "application/xml")
			_, _ = w.Write([]byte(b.String()))
			return
		}
		if r.Method == http.MethodDelete {
			deleteKey := strings.TrimPrefix(r.URL.Path, "/boop-artifacts/")
			if stub.locked != nil && stub.locked(deleteKey) {
				stub.mu.Lock()
				stub.failed = append(stub.failed, deleteKey)
				stub.mu.Unlock()
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`<Error><Code>AccessDenied</Code><Message>object lock</Message></Error>`))
				return
			}
			stub.mu.Lock()
			stub.deleted = append(stub.deleted, deleteKey)
			stub.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`<Error><Code>NoSuchKey</Code></Error>`))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func pipelineHandler(t *testing.T, st *store.Store, srv *httptest.Server) *Handler {
	t.Helper()
	return &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		artifactsClient: artifacts.NewFromConfig(artifacts.Config{
			Endpoint:  srv.URL,
			AccessKey: "test-key",
			SecretKey: "test-secret",
			Bucket:    "boop-artifacts",
			Region:    "us-east-1",
		}),
	}
}

func seedPipelineRun(t *testing.T, st *store.Store, tenantID, runID string, now time.Time) {
	t.Helper()
	if tenantID != "" {
		if _, err := st.UpsertTenant(context.Background(), store.Tenant{
			ID: tenantID, DisplayName: tenantID, Plan: store.PlanSolo, StorageQuotaGB: 5,
		}); err != nil {
			t.Fatalf("seed tenant %s: %v", tenantID, err)
		}
	}
	if _, err := st.UpsertRun(context.Background(), store.Run{
		ID: runID, Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "abc1234", TenantID: tenantID, Status: store.StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run %s: %v", runID, err)
	}
}

// Presign resolves the tenant's artifact_days; index records the same
// retain-until in the ledger. No object-store call is needed for the
// presign itself.
func TestBOOP1007_PresignToIndexRecordsTheTenantWindow(t *testing.T) {
	st := storetest.Open(t)
	now := time.Now().UTC()
	const (
		tenant = "acme"
		runID  = "boop-acme-boop-7-abc1234"
	)
	seedPipelineRun(t, st, tenant, runID, now)
	if _, err := st.PatchTenantConfigField(context.Background(), tenant,
		store.FieldRetention, json.RawMessage(`{"artifact_days":180}`), "test", "127.0.0.1"); err != nil {
		t.Fatalf("patch retention: %v", err)
	}

	h := pipelineHandler(t, st, newS3Stub(t, nil))

	presignBody, _ := json.Marshal(map[string]any{"kind": "diff"})
	r := httptest.NewRequest(http.MethodPost, "/api/runs/"+runID+"/artifacts/presign", bytes.NewReader(presignBody))
	r.SetPathValue("id", runID)
	r.Header.Set("X-BOOP-Runner-Token", boop374Token(t, runID))
	w := httptest.NewRecorder()
	h.PresignUpload(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("presign status = %d: %s", w.Code, w.Body.String())
	}
	var presign artifactsPresignResponse
	if err := json.Unmarshal(w.Body.Bytes(), &presign); err != nil {
		t.Fatalf("decode presign: %v", err)
	}
	if presign.RetentionDays != 180 {
		t.Fatalf("presign retention = %d, want the tenant's 180", presign.RetentionDays)
	}

	indexBody, _ := json.Marshal(map[string]any{
		"kind": "diff", "key": presign.Key, "size_bytes": 1, "sha256": "abc",
		"retention_days": presign.RetentionDays,
	})
	r = httptest.NewRequest(http.MethodPost, "/api/runs/"+runID+"/artifacts/index", bytes.NewReader(indexBody))
	r.SetPathValue("id", runID)
	r.Header.Set("X-BOOP-Runner-Token", boop374Token(t, runID))
	w = httptest.NewRecorder()
	h.IndexArtifact(w, r)
	if w.Code != http.StatusNoContent {
		t.Fatalf("index status = %d: %s", w.Code, w.Body.String())
	}

	row, err := st.GetBlobRetention(context.Background(), presign.Key)
	if err != nil {
		t.Fatalf("read ledger: %v", err)
	}
	if row.TenantID != tenant || row.State != store.BlobStateLive {
		t.Fatalf("ledger row = %+v", row)
	}
	gotDays := int(row.RetainUntil.Sub(now).Hours() / 24)
	if gotDays < 179 || gotDays > 181 {
		t.Fatalf("recorded retain-until is %d days out, want 180", gotDays)
	}
}

// The sweep deletes the stored version of an expired blob, tombstones
// its row, and leaves a locked object live with a recorded attempt so
// the next tick can move past it.
func TestBOOP1007_SweepTombstonesExpiredAndRetriesLocked(t *testing.T) {
	st := storetest.Open(t)
	now := time.Now().UTC()
	const (
		tenant = "acme"
		runID  = "boop-acme-boop-7-abc1234"
	)
	seedPipelineRun(t, st, tenant, runID, now)

	expired := "acme/acme-boop/" + runID + "/diff/expired.txt"
	future := "acme/acme-boop/" + runID + "/diff/future.txt"
	locked := "acme/acme-boop/" + runID + "/diff/locked.txt"
	for _, tc := range []struct {
		key    string
		retain time.Time
	}{
		{expired, now.Add(-time.Hour)},
		{future, now.AddDate(0, 0, 30)},
		{locked, now.Add(-time.Minute)},
	} {
		if err := st.RecordArtifact(context.Background(), store.Artifact{
			RunID: runID, Kind: "diff", S3Key: tc.key,
			TenantID: tenant, RetainUntil: tc.retain, Uploaded: true,
		}); err != nil {
			t.Fatalf("record %s: %v", tc.key, err)
		}
	}

	srv := newS3Stub(t, func(key string) bool { return key == locked })
	h := pipelineHandler(t, st, srv)
	deleted, failed := h.sweepExpiredBlobs(context.Background(), now)
	if deleted != 1 || failed != 1 {
		t.Fatalf("sweep deleted=%d failed=%d, want 1/1", deleted, failed)
	}

	expiredRow, err := st.GetBlobRetention(context.Background(), expired)
	if err != nil {
		t.Fatalf("read expired: %v", err)
	}
	if expiredRow.State != store.BlobStateTombstoned || expiredRow.DeletedAt == nil {
		t.Fatalf("expired row = %+v, want a tombstone", expiredRow)
	}
	futureRow, err := st.GetBlobRetention(context.Background(), future)
	if err != nil {
		t.Fatalf("read future: %v", err)
	}
	if futureRow.State != store.BlobStateLive || futureRow.DeletedAt != nil {
		t.Fatalf("future row = %+v, want still live", futureRow)
	}
	lockedRow, err := st.GetBlobRetention(context.Background(), locked)
	if err != nil {
		t.Fatalf("read locked: %v", err)
	}
	if lockedRow.State != store.BlobStateLive {
		t.Fatalf("locked row = %+v, want live after a failed delete", lockedRow)
	}
	if lockedRow.DeleteAttempts != 1 || lockedRow.LastAttemptAt == nil {
		t.Fatalf("locked row attempt state = %+v", lockedRow)
	}
}

// Offboarding deletes only this tenant's expired blobs and reports the
// locked count, not the expired rows the sweep will handle next tick.
func TestBOOP1007_PurgeTenantBlobsIsTenantScopedAndCountsLockedOnly(t *testing.T) {
	st := storetest.Open(t)
	now := time.Now().UTC()
	ctx := context.Background()
	const (
		tenant = "acme"
		other  = "beta"
		runID  = "boop-acme-boop-7-abc1234"
	)
	seedPipelineRun(t, st, tenant, runID, now)
	seedPipelineRun(t, st, other, "boop-beta-boop-8-def5678", now)

	expired := "acme/acme-boop/" + runID + "/diff/expired.txt"
	future := "acme/acme-boop/" + runID + "/diff/future.txt"
	otherExpired := "beta/beta-boop/boop-beta-boop-8-def5678/diff/expired.txt"
	for _, tc := range []struct {
		tenant, runID, key string
		retain             time.Time
	}{
		{tenant, runID, expired, now.Add(-time.Hour)},
		{tenant, runID, future, now.AddDate(0, 0, 10)},
		{other, "boop-beta-boop-8-def5678", otherExpired, now.Add(-time.Hour)},
	} {
		if err := st.RecordArtifact(ctx, store.Artifact{
			RunID: tc.runID, Kind: "diff", S3Key: tc.key,
			TenantID: tc.tenant, RetainUntil: tc.retain, Uploaded: true,
		}); err != nil {
			t.Fatalf("record %s: %v", tc.key, err)
		}
	}

	h := pipelineHandler(t, st, newS3Stub(t, nil))
	deleted, pending, errs := h.purgeTenantBlobs(ctx, tenant, now)
	if len(errs) != 0 {
		t.Fatalf("purge errors = %v", errs)
	}
	if deleted != 1 || pending != 1 {
		t.Fatalf("purge deleted=%d pending=%d, want 1/1", deleted, pending)
	}

	expiredRow, err := st.GetBlobRetention(ctx, expired)
	if err != nil {
		t.Fatalf("read acme expired: %v", err)
	}
	if expiredRow.State != store.BlobStateTombstoned {
		t.Fatalf("acme expired = %+v, want tombstoned", expiredRow)
	}
	futureRow, err := st.GetBlobRetention(ctx, future)
	if err != nil {
		t.Fatalf("read acme future: %v", err)
	}
	if futureRow.State != store.BlobStateLive {
		t.Fatalf("acme future = %+v, want live", futureRow)
	}
	otherRow, err := st.GetBlobRetention(ctx, otherExpired)
	if err != nil {
		t.Fatalf("read beta expired: %v", err)
	}
	if otherRow.State != store.BlobStateLive {
		t.Fatalf("beta expired = %+v, offboarding acme must not touch it", otherRow)
	}
}

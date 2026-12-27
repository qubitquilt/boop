package webhook

// #1007: the retention pipeline as a composition. These tests drive the
// real handlers and store against a stub S3 endpoint: presign resolves
// the tenant window, index records it, the sweep deletes the stored
// versions, and a failed delete leaves the row retryable.

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sort"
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
	out := append([]string(nil), s.deleted...)
	sort.Strings(out)
	return out
}

func (s *s3Stub) failedKeys() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]string(nil), s.failed...)
	sort.Strings(out)
	return out
}

type multiDeleteRequest struct {
	Objects []struct {
		Key       string `xml:"Key"`
		VersionID string `xml:"VersionId"`
	} `xml:"Object"`
}

func newS3Stub(t *testing.T, locked func(string) bool) (*httptest.Server, *s3Stub) {
	t.Helper()
	stub := &s3Stub{locked: locked}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Index verification HEADs the just-PUT object; the stub
		// holds every key, so the verify sees it.
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Length", "1")
			w.Header().Set("ETag", `"stub"`)
			w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
			w.WriteHeader(http.StatusOK)
			return
		}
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
		if r.Method == http.MethodPost && r.URL.Query().Has("delete") {
			var req multiDeleteRequest
			if err := xml.NewDecoder(r.Body).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var b strings.Builder
			b.WriteString(`<DeleteResult>`)
			for _, obj := range req.Objects {
				if stub.locked != nil && stub.locked(obj.Key) {
					stub.mu.Lock()
					stub.failed = append(stub.failed, obj.Key)
					stub.mu.Unlock()
					fmt.Fprintf(&b, "<Error><Key>%s</Key><VersionId>%s</VersionId><Code>AccessDenied</Code><Message>object lock</Message></Error>", obj.Key, obj.VersionID)
					continue
				}
				stub.mu.Lock()
				stub.deleted = append(stub.deleted, obj.Key+"@"+obj.VersionID)
				stub.mu.Unlock()
				fmt.Fprintf(&b, "<Deleted><Key>%s</Key><VersionId>%s</VersionId></Deleted>", obj.Key, obj.VersionID)
			}
			b.WriteString(`</DeleteResult>`)
			w.Header().Set("Content-Type", "application/xml")
			_, _ = w.Write([]byte(b.String()))
			return
		}
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`<Error><Code>NoSuchKey</Code></Error>`))
	}))
	t.Cleanup(srv.Close)
	return srv, stub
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
			ID: tenantID, DisplayName: tenantID, Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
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

	srv, _ := newS3Stub(t, nil)
	h := pipelineHandler(t, st, srv)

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

	srv, stub := newS3Stub(t, func(key string) bool { return key == locked })
	h := pipelineHandler(t, st, srv)
	deleted, failed := h.sweepExpiredBlobs(context.Background(), now)
	if deleted != 1 || failed != 1 {
		t.Fatalf("sweep deleted=%d failed=%d, want 1/1", deleted, failed)
	}

	// The row must not be tombstoned by a no-op delete: the stub has to
	// have seen the expired key's stored version removed, and only that
	// key.
	if got := stub.deletedKeys(); len(got) != 1 || got[0] != expired+"@v1" {
		t.Fatalf("stub deletions = %v, want %s@v1", got, expired)
	}
	if got := stub.failedKeys(); len(got) != 1 || got[0] != locked {
		t.Fatalf("stub failures = %v, want %s", got, locked)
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

	srv, stub := newS3Stub(t, nil)
	h := pipelineHandler(t, st, srv)
	deleted, pending, errs := h.purgeTenantBlobs(ctx, tenant, now)
	if len(errs) != 0 {
		t.Fatalf("purge errors = %v", errs)
	}
	if deleted != 1 || pending != 1 {
		t.Fatalf("purge deleted=%d pending=%d, want 1/1", deleted, pending)
	}
	if got := stub.deletedKeys(); len(got) != 1 || got[0] != expired+"@v1" {
		t.Fatalf("stub deletions = %v, want only acme's expired %s@v1", got, expired)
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

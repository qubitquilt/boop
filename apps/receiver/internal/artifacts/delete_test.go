package artifacts

// #1007: Object Lock requires versioning. A plain DELETE in a versioned
// bucket only adds a delete marker, so the sweep must remove the stored
// versions themselves. These tests pin the version-aware delete and its
// failure direction (a still-locked version keeps the ledger row live).

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
)

type deleteRecorder struct {
	mu        sync.Mutex
	versionID []string
	plain     int
}

func (d *deleteRecorder) record(version string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if version == "" {
		d.plain++
		return
	}
	d.versionID = append(d.versionID, version)
}

func (d *deleteRecorder) snapshot() ([]string, int) {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := append([]string(nil), d.versionID...)
	sort.Strings(out)
	return out, d.plain
}

func newVersionedStore(t *testing.T, key string, versions []string, deleteStatus int) (*Client, *deleteRecorder) {
	t.Helper()
	rec := &deleteRecorder{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Query().Has("versions") {
			var b strings.Builder
			b.WriteString(`<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult>`)
			b.WriteString("<Name>boop-artifacts</Name><Prefix>" + key + "</Prefix>")
			b.WriteString("<IsTruncated>false</IsTruncated>")
			for i, v := range versions {
				tag := "Version"
				if strings.HasPrefix(v, "dm-") {
					tag = "DeleteMarker"
				}
				isLatest := "false"
				if i == 0 {
					isLatest = "true"
				}
				fmt.Fprintf(&b, "<%s><Key>%s</Key><VersionId>%s</VersionId><IsLatest>%s</IsLatest><LastModified>2026-11-14T00:00:00Z</LastModified><Size>3</Size><StorageClass>STANDARD</StorageClass></%s>", tag, key, v, isLatest, tag)
			}
			b.WriteString("</ListVersionsResult>")
			w.Header().Set("Content-Type", "application/xml")
			_, _ = w.Write([]byte(b.String()))
			return
		}
		if r.Method == http.MethodDelete {
			if deleteStatus != 0 && deleteStatus != http.StatusNoContent {
				w.Header().Set("Content-Type", "application/xml")
				w.WriteHeader(deleteStatus)
				_, _ = w.Write([]byte(`<Error><Code>AccessDenied</Code><Message>object lock</Message></Error>`))
				return
			}
			rec.record(r.URL.Query().Get("versionId"))
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`<Error><Code>NoSuchKey</Code></Error>`))
	}))
	t.Cleanup(srv.Close)

	return NewFromConfig(Config{
		Endpoint:  srv.URL,
		AccessKey: "test-key",
		SecretKey: "test-secret",
		Bucket:    "boop-artifacts",
		Region:    "us-east-1",
	}), rec
}

func TestDeleteObjectRemovesEveryVersion(t *testing.T) {
	const key = "acme/acme-repo/job/diff/diff.txt"
	c, rec := newVersionedStore(t, key, []string{"v1", "dm-1"}, http.StatusNoContent)
	if err := c.DeleteObject(t.Context(), key); err != nil {
		t.Fatalf("delete: %v", err)
	}
	versions, plain := rec.snapshot()
	if plain != 0 {
		t.Fatalf("a plain delete was issued %d time(s); it would only add a delete marker", plain)
	}
	if strings.Join(versions, ",") != "dm-1,v1" {
		t.Fatalf("deleted versions = %v, want every version and delete marker", versions)
	}
}

func TestDeleteObjectLockedVersionFailsTheCall(t *testing.T) {
	const key = "acme/acme-repo/job/diff/diff.txt"
	c, _ := newVersionedStore(t, key, []string{"v1"}, http.StatusForbidden)
	if err := c.DeleteObject(t.Context(), key); err == nil {
		t.Fatal("delete succeeded while a version was still locked")
	}
}

func TestDeleteObjectNoVersionsIsAlreadyGone(t *testing.T) {
	const key = "acme/acme-repo/job/diff/diff.txt"
	c, rec := newVersionedStore(t, key, nil, http.StatusNoContent)
	if err := c.DeleteObject(t.Context(), key); err != nil {
		t.Fatalf("delete: %v", err)
	}
	versions, plain := rec.snapshot()
	if len(versions) != 0 || plain != 0 {
		t.Fatalf("versions = %v plain = %d, want no delete (a plain DELETE would only add a marker)", versions, plain)
	}
}

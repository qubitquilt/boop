package artifacts

// #1007: Object Lock requires versioning. A plain DELETE in a versioned
// bucket only adds a delete marker, so the sweep must remove the stored
// versions themselves. These tests pin the version-aware delete and its
// failure direction (a still-locked version keeps the ledger row live).

import (
	"encoding/xml"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
)

type deleteRecorder struct {
	mu           sync.Mutex
	removed      []string
	plainDeletes int
}

func (d *deleteRecorder) record(version string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.removed = append(d.removed, version)
}

func (d *deleteRecorder) recordPlainDelete() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.plainDeletes++
}

func (d *deleteRecorder) snapshot() ([]string, int) {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := append([]string(nil), d.removed...)
	sort.Strings(out)
	return out, d.plainDeletes
}

type deleteScenario int

const (
	deleteSucceeds deleteScenario = iota
	deleteBlockedByObjectLock
)

type multiDeleteRequest struct {
	Objects []struct {
		Key       string `xml:"Key"`
		VersionID string `xml:"VersionId"`
	} `xml:"Object"`
}

func newVersionedStore(t *testing.T, key string, versions []string, scenario deleteScenario) (*Client, *deleteRecorder) {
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
		rawDelete := r.Method == http.MethodDelete
		if rawDelete {
			rec.recordPlainDelete()
			w.Header().Set("Content-Type", "application/xml")
			w.WriteHeader(http.StatusNoContent)
			_, _ = w.Write([]byte(`<DeleteResult/>`))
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
				if scenario == deleteBlockedByObjectLock {
					fmt.Fprintf(&b, "<Error><Key>%s</Key><VersionId>%s</VersionId><Code>AccessDenied</Code><Message>object lock</Message></Error>", obj.Key, obj.VersionID)
					continue
				}
				rec.record(obj.VersionID)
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
	c, rec := newVersionedStore(t, key, []string{"v1", "dm-1"}, deleteSucceeds)
	if err := c.DeleteObject(t.Context(), key); err != nil {
		t.Fatalf("delete: %v", err)
	}
	versions, plainDeletes := rec.snapshot()
	if plainDeletes != 0 {
		t.Fatalf("plain DELETE requests = %d, want 0", plainDeletes)
	}
	if got := strings.Join(versions, ","); got != "dm-1,v1" {
		t.Fatalf("deleted versions = %q, want every version and delete marker", got)
	}
}

func TestDeleteObjectLockedVersionFailsTheCall(t *testing.T) {
	const key = "acme/acme-repo/job/diff/diff.txt"
	c, rec := newVersionedStore(t, key, []string{"v1"}, deleteBlockedByObjectLock)
	if err := c.DeleteObject(t.Context(), key); err == nil {
		t.Fatal("delete succeeded while a version was still locked")
	}
	versions, plainDeletes := rec.snapshot()
	if len(versions) != 0 {
		t.Fatalf("locked version recorded as removed: %v", versions)
	}
	if plainDeletes != 0 {
		t.Fatalf("plain DELETE requests = %d, want 0", plainDeletes)
	}
}

func TestDeleteObjectReportsBoundedVersionFailures(t *testing.T) {
	const key = "acme/acme-repo/job/diff/diff.txt"
	versions := make([]string, 10)
	for i := range versions {
		versions[i] = fmt.Sprintf("v%d", i+1)
	}
	c, _ := newVersionedStore(t, key, versions, deleteBlockedByObjectLock)
	err := c.DeleteObject(t.Context(), key)
	if err == nil {
		t.Fatal("delete succeeded while every version was locked")
	}
	msg := err.Error()
	for _, want := range []string{
		"10 version(s) failed",
		"2 more not shown",
		`version "v1"`,
		`version "v8"`,
	} {
		if !strings.Contains(msg, want) {
			t.Fatalf("error %q does not contain %q", msg, want)
		}
	}
	if strings.Contains(msg, `version "v9"`) {
		t.Fatalf("error kept more than the bounded set: %q", msg)
	}
}

func TestDeleteObjectNoVersionsIsAlreadyGone(t *testing.T) {
	const key = "acme/acme-repo/job/diff/diff.txt"
	c, rec := newVersionedStore(t, key, nil, deleteSucceeds)
	if err := c.DeleteObject(t.Context(), key); err != nil {
		t.Fatalf("delete: %v", err)
	}
	versions, plainDeletes := rec.snapshot()
	if len(versions) != 0 {
		t.Fatalf("deleted versions = %v, want none", versions)
	}
	if plainDeletes != 0 {
		t.Fatalf("plain DELETE requests = %d, want 0", plainDeletes)
	}
}

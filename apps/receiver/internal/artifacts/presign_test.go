package artifacts

// Presign signing tests. The pre-2026-10-07 signer spliced the
// object-lock retention params into the URL AFTER the S3 V4
// signature was computed — RustFS re-verified the canonical query,
// saw a signature over a different string, and rejected every PUT
// with 403 (no artifact upload ever succeeded;
// run boop-qubitquilt-boop-339-d36401e). The fix signs the params
// via minio-go's Presign(); these tests pin the rebuilt shape.

import (
	"bytes"
	"log/slog"
	"net/url"
	"strings"
	"testing"
	"time"

	minio "github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// newTestMinio returns a *minio.Client bound to an unreachable
// endpoint with static credentials. Presigning is a local signing
// operation (no network), so the unreachable endpoint is harmless:
// the tests never transfer bytes.
func newTestMinio(t *testing.T) *minio.Client {
	t.Helper()
	c, err := minio.New("unreachable.invalid:9000", &minio.Options{
		Creds:  credentials.NewStaticV4("test-key", "test-secret", ""),
		Region: "us-east-1",
		Secure: false,
	})
	if err != nil {
		t.Fatalf("minio new: %v", err)
	}
	return c
}

func TestPresignPutWithRetentionIncludesParamsInSignature(t *testing.T) {
	mc := newTestMinio(t)

	retainUntil := time.Now().UTC().AddDate(0, 0, 30).Format(time.RFC3339)
	signed, err := presignPutWithRetention(
		t.Context(), mc, "boop-artifacts", "some-job/diff.json", 10*time.Minute, retainUntil,
	)
	if err != nil {
		t.Fatalf("presign: %v", err)
	}
	u, err := url.Parse(signed)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	q := u.Query()
	if q.Get("x-amz-object-lock-mode") != "COMPLIANCE" {
		t.Errorf("object-lock-mode = %q, want COMPLIANCE", q.Get("x-amz-object-lock-mode"))
	}
	if q.Get("x-amz-object-lock-retain-until-date") != retainUntil {
		t.Errorf("retain-until = %q, want %q", q.Get("x-amz-object-lock-retain-until-date"), retainUntil)
	}
	for _, need := range []string{"X-Amz-Signature", "X-Amz-Credential", "X-Amz-Date"} {
		if q.Get(need) == "" {
			t.Errorf("presigned URL missing %s", need)
		}
	}
	if !strings.HasPrefix(u.Path, "/boop-artifacts/") {
		t.Errorf("path = %q, want the bucket-scoped object", u.Path)
	}
}

// TestPresignGetDownload_PublicEndpointSignsAgainstPublicHost exercises
// the BOOP_RUSTFS_PUBLIC_ENDPOINT path: when a public endpoint is
// configured, the returned URL is signed against the public host so
// rustfs's Host-header check accepts the browser's request. The
// signature is bound to the public host — replacing the host after
// the fact would invalidate it.
func TestPresignGetDownload_PublicEndpointSignsAgainstPublicHost(t *testing.T) {
	c := NewFromConfig(Config{
		Endpoint:       "rustfs.rustfs.svc.cluster.local:9000",
		PublicEndpoint: "https://artifacts.booppr.com",
		AccessKey:      "test-key",
		SecretKey:      "test-secret",
		Bucket:         "boop-artifacts",
		Region:         "us-east-1",
	})
	signed, err := c.PresignGetDownload(t.Context(), "tenant/repo/job/prompt/x.json", 5*time.Minute)
	if err != nil {
		t.Fatalf("presign: %v", err)
	}
	u, err := url.Parse(signed)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if u.Scheme != "https" {
		t.Errorf("scheme = %q, want https", u.Scheme)
	}
	if u.Host != "artifacts.booppr.com" {
		t.Errorf("host = %q, want artifacts.booppr.com (signed against the public endpoint)", u.Host)
	}
	// The signature must be present and bound to the public host:
	// rustfs re-derives the canonical request using the request's
	// Host header. A URL signed against the in-cluster endpoint
	// would fail the browser's GET with 403.
	for _, need := range []string{"X-Amz-Signature", "X-Amz-Credential", "X-Amz-Date"} {
		if u.Query().Get(need) == "" {
			t.Errorf("presigned URL missing %s", need)
		}
	}
}

// TestPresignGetDownload_NoPublicEndpointFallsBackToInternal covers
// the unchanged path: with PublicEndpoint empty, the presign uses
// the in-cluster client. The returned URL must still be valid —
// in-cluster callers (the run-detail page, the CLI) depend on it.
func TestPresignGetDownload_NoPublicEndpointFallsBackToInternal(t *testing.T) {
	c := NewFromConfig(Config{
		Endpoint:  "rustfs.rustfs.svc.cluster.local:9000",
		AccessKey: "test-key",
		SecretKey: "test-secret",
		Bucket:    "boop-artifacts",
		Region:    "us-east-1",
	})
	signed, err := c.PresignGetDownload(t.Context(), "tenant/repo/job/prompt/x.json", 5*time.Minute)
	if err != nil {
		t.Fatalf("presign: %v", err)
	}
	u, err := url.Parse(signed)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if u.Host != "rustfs.rustfs.svc.cluster.local:9000" {
		t.Errorf("host = %q, want rustfs.rustfs.svc.cluster.local:9000 (in-cluster fallback)", u.Host)
	}
}

// TestPresignGetDownload_UnusablePublicEndpointWarnsAndFallsBack pins
// the review finding on PR #351: when RUSTFS_PUBLIC_ENDPOINT is set
// but unusable (here: empty after the scheme strip), the helper must
// WARN via the injected logger and fall back to the in-cluster
// client — not silently mint the in-cluster URL that a browser will
// 403. The warning is the operator's only signal.
func TestPresignGetDownload_UnusablePublicEndpointWarnsAndFallsBack(t *testing.T) {
	var buf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelWarn}))
	c := NewFromConfig(Config{
		Endpoint: "rustfs.rustfs.svc.cluster.local:9000",
		// "//" trims to an empty host — the deterministic
		// unusable-public shape (minio.New does no I/O, so every
		// lazyConnectPublic failure is a config error, not a
		// transient dial).
		PublicEndpoint: "//",
		AccessKey:      "test-key",
		SecretKey:      "test-secret",
		Bucket:         "boop-artifacts",
		Region:         "us-east-1",
		Logger:         logger,
	})
	signed, err := c.PresignGetDownload(t.Context(), "tenant/repo/job/prompt/x.json", 5*time.Minute)
	if err != nil {
		t.Fatalf("presign: %v", err)
	}
	u, err := url.Parse(signed)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if u.Host != "rustfs.rustfs.svc.cluster.local:9000" {
		t.Errorf("host = %q, want the in-cluster fallback", u.Host)
	}
	if !strings.Contains(buf.String(), "public endpoint configured but unusable") {
		t.Errorf("logger output missing the fallback warning; got %q", buf.String())
	}
}

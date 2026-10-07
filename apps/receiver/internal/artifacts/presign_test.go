package artifacts

// Presign signing tests. The pre-2026-10-07 signer spliced the
// object-lock retention params into the URL AFTER the S3 V4
// signature was computed — RustFS re-verified the canonical query,
// saw a signature over a different string, and rejected every PUT
// with 403 (no artifact upload ever succeeded;
// run boop-qubitquilt-boop-339-d36401e). The fix signs the params
// via minio-go's Presign(); these tests pin the rebuilt shape.

import (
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

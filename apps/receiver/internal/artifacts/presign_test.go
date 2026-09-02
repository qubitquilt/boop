package artifacts

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
)

func TestIsNotFoundErr(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"nil", nil, false},
		{"NoSuchKey", errors.New("NoSuchKey: foo"), true},
		{"NotFound", errors.New("object NotFound"), true},
		{"no such key phrase", errors.New("no such key in bucket"), true},
		{"network error", errors.New("dial tcp: connection refused"), false},
		{"timeout error", errors.New("context deadline exceeded"), false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := isNotFoundErr(c.err)
			if got != c.want {
				t.Errorf("isNotFoundErr(%v) = %v, want %v", c.err, got, c.want)
			}
		})
	}
}

// TestIsNotFoundErr_MinioErrorResponse is the typed
// variant. The minio-go API returns an ErrorResponse
// for missing keys; the package-level helper should
// match the wrapped shape so the receiver doesn't have
// to type-assert minio internals on its hot path.
func TestIsNotFoundErr_MinioErrorResponse(t *testing.T) {
	resp := minio.ErrorResponse{
		Code: "NoSuchKey",
	}
	err := resp
	if !isNotFoundErr(err) {
		t.Error("expected minio.ErrorResponse{Code: NoSuchKey} to be recognised as not-found")
	}
}

// TestNewFromConfig_NormalisesEndpoint checks the
// url-and-ssl normalisation the constructor performs
// on the user-supplied endpoint. A trailing slash must
// be stripped (RustFS rejects '//' in path).
func TestNewFromConfig_NormalisesEndpoint(t *testing.T) {
	c := NewFromConfig(Config{
		Endpoint:  "http://rustfs.rustfs.svc.cluster.local:9000/",
		AccessKey: "x",
		SecretKey: "y",
		Bucket:    "boop-artifacts",
	})
	if c.Endpoint() != "rustfs.rustfs.svc.cluster.local:9000" {
		t.Errorf("Endpoint() = %q, want host:port without scheme or trailing slash", c.Endpoint())
	}
	if c.UseSSL() {
		t.Error("UseSSL should be false for http://")
	}
	if !c.Configured() {
		t.Error("client should be configured when all three values are set")
	}
	// https prefix forces SSL.
	c2 := NewFromConfig(Config{
		Endpoint:  "https://rustfs.example",
		AccessKey: "x",
		SecretKey: "y",
	})
	if !c2.UseSSL() {
		t.Error("UseSSL should be true for https://")
	}
}

// TestClient_NotConfigured confirms the guard paths
// return errors rather than panicking. A Client with
// no endpoint / no creds must not be able to call
// PresignPutUpload / PresignGetDownload.
func TestClient_NotConfigured(t *testing.T) {
	c := NewFromConfig(Config{Bucket: "boop-artifacts"})
	if c.Configured() {
		t.Error("Configured() should be false for empty endpoint")
	}
	if _, err := c.PresignPutUpload(context.Background(), "key", 5*time.Minute, 30); err == nil {
		t.Error("PresignPutUpload should fail on unconfigured client")
	}
	if _, err := c.PresignGetDownload(context.Background(), "key", 5*time.Minute); err == nil {
		t.Error("PresignGetDownload should fail on unconfigured client")
	}
	if _, _, err := c.Stat(context.Background(), "key"); err == nil {
		t.Error("Stat should fail on unconfigured client")
	}
}

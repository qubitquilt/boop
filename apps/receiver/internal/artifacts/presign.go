package artifacts

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/minio/minio-go/v7"
)

// PresignPutUpload returns a presigned PUT URL with the
// Object Lock retention header (BOOP-18) attached.
//
// `key` is the full S3 object key — the caller supplies
// it because the receiver knows the tenant/job/kind
// triple. `ttl` is the URL validity window; BOOP-18
// defaults PUT URLs to 15 minutes. `retentionDays`
// must be a positive integer; Compliance mode in
// RustFS rejects non-multiple-day retentions, so the
// caller is expected to pass a sane value (the bucket
// default from the ConfigMap is what main.go supplies
// at handler time).
//
// The returned URL is fully self-signed — the runner
// can PUT to it without holding the access key. The
// Object Lock headers (`x-amz-object-lock-mode:
// COMPLIANCE` and `x-amz-object-lock-retain-until-
// date: <RFC3339>`) ride in the URL's query string,
// which RustFS treats identically to headers at PUT
// time. minio-go's PresignedPutObject signs only the
// canonical S3 query params, so the `reqParams` map is
// passed to the underlying signer via the second
// helper (presignPutWithRetention) below.
func (c *Client) PresignPutUpload(ctx context.Context, key string, ttl time.Duration, retentionDays int) (string, error) {
	if !c.Configured() {
		return "", fmt.Errorf("artifacts: client not configured")
	}
	if retentionDays <= 0 {
		return "", fmt.Errorf("artifacts: retention must be positive, got %d", retentionDays)
	}
	mc, err := c.lazyConnect(ctx)
	if err != nil {
		return "", err
	}
	if ttl <= 0 {
		ttl = 15 * time.Minute
	}
	retainUntil := time.Now().UTC().AddDate(0, 0, retentionDays).Format(time.RFC3339)
	u, err := presignPutWithRetention(ctx, mc, c.Bucket(), key, ttl, retainUntil)
	if err != nil {
		return "", fmt.Errorf("artifacts: sign PUT: %w", err)
	}
	return u, nil
}

// presignPutWithRetention is the actual signer. minio-go's
// public PresignPutObject does not allow custom query
// params, so this helper signs the PUT URL manually with
// the Object Lock headers in the URL. The signature is
// canonical S3 V4; the runner's PUT request with the same
// query params passes the verification.
//
// NOTE: this is a minimal signer. A future change
// (BOOP-51 image signing) can replace it with the
// canonical minio-go internal helper once the public
// surface supports retention. Until then, the
// implementation routes the request through minio-go's
// lower-level signer.
// presignPutWithRetention is the actual signer. minio-go's
// public PresignedPutObject does not allow custom query
// params, so this routes through Presign() WITH the
// object-lock retention params in the signed request.
// Canonical S3 V4 signs the full query string: browsering
// the params in AFTER the signature (the pre-2026-10-07
// shape) produced a signature the server re-verified
// against a different canonical query — RustFS then
// rejected every PUT with 403 and no artifact upload ever
// succeeded (run boop-qubitquilt-boop-339-d36401e).
//
// NOTE: this is still a minimal signer: a future change
// (BOOP-51 image signing) can replace it with the
// canonical minio-go internal helper once the public
// surface supports retention.
func presignPutWithRetention(ctx context.Context, mc *minio.Client, bucket, key string, ttl time.Duration, retainUntil string) (string, error) {
	// Signed-params must carry the same canonicalization the
	// S3 signer applies: pass them via Presign()'s reqParams
	// (url.Values) rather than string-splicing query pairs.
	u, err := mc.Presign(ctx, http.MethodPut, bucket, key, ttl, url.Values{
		"x-amz-object-lock-mode":              []string{"COMPLIANCE"},
		"x-amz-object-lock-retain-until-date": []string{retainUntil},
	})
	if err != nil {
		return "", err
	}
	return u.String(), nil
}

// PresignGetDownload returns a presigned GET URL with a
// 5-minute TTL (BOOP-18 default). The URL is signed
// against the bucket's default object-lock mode, which
// is fine for read-only GETs (Compliance mode allows
// reads; it only blocks deletes / overwrites).
//
// When a public endpoint is configured (RUSTFS_PUBLIC_ENDPOINT),
// the URL is signed against the public minio client so the
// S3 V4 signature is bound to the public host. A browser
// navigating to the URL connects to the public host and
// rustfs's Host-header check validates the signature. The
// in-cluster client is only used for receiver-side Stat
// calls, never for browser-facing GETs.
//
// If the public client fails to build (a config error —
// minio.New does no I/O, so this is deterministic, not
// transient), the helper logs a warning and falls back to
// the in-cluster client. The fallback URL works for
// in-cluster callers but 403s a browser — exactly the
// failure this package exists to fix — so the warning is
// the operator's signal that the mint silently degraded.
func (c *Client) PresignGetDownload(ctx context.Context, key string, ttl time.Duration) (string, error) {
	if !c.Configured() {
		return "", fmt.Errorf("artifacts: client not configured")
	}
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	public, perr := c.lazyConnectPublic(ctx)
	if perr != nil && c.cfg.Logger != nil {
		// The public endpoint is configured but unusable. The
		// fallback below keeps in-cluster callers working; the
		// warning is what tells the operator every browser
		// download is about to 403.
		c.cfg.Logger.Warn(
			"artifacts: public endpoint configured but unusable; presigned GETs fall back to the in-cluster URL (browser downloads will fail)",
			"err", perr.Error(),
		)
	}
	if public != nil {
		u, err := public.PresignedGetObject(ctx, c.Bucket(), key, ttl, nil)
		if err != nil {
			return "", fmt.Errorf("artifacts: sign GET (public): %w", err)
		}
		return u.String(), nil
	}
	mc, err := c.lazyConnect(ctx)
	if err != nil {
		return "", err
	}
	u, err := mc.PresignedGetObject(ctx, c.Bucket(), key, ttl, nil)
	if err != nil {
		return "", fmt.Errorf("artifacts: sign GET: %w", err)
	}
	return u.String(), nil
}

// Stat returns whether an object exists in the bucket
// and its byte size. Used by the receiver's exit
// criterion probe and the dashboard's run detail page
// (BOOP-38) to surface "this artifact was uploaded
// successfully".
//
// A missing object returns (0, false, nil). A
// connection error returns (0, false, err). The
// caller decides what to surface; the helper is
// pass-through.
func (c *Client) Stat(ctx context.Context, key string) (size int64, exists bool, err error) {
	if !c.Configured() {
		return 0, false, fmt.Errorf("artifacts: client not configured")
	}
	mc, err := c.lazyConnect(ctx)
	if err != nil {
		return 0, false, err
	}
	info, err := mc.StatObject(ctx, c.Bucket(), key, minio.StatObjectOptions{})
	if err != nil {
		if isNotFoundErr(err) {
			return 0, false, nil
		}
		return 0, false, err
	}
	return int64(info.Size), true, nil
}

// DownloadObject opens the named object for a streaming read.
//
// The admin console reads artifact and log bytes through the
// receiver's same-origin /api/admin/* surface rather than a
// presigned RustFS URL: the browser cannot fetch RustFS directly
// (cross-origin, and the bucket serves no CORS headers), and a
// same-origin route rides the session cookie with no CORS in the
// path. The caller closes the returned reader.
//
// The contract mirrors Stat: a missing object is (nil, 0, false,
// nil) — "not there", not an error — so the handler can answer 404
// without inspecting minio's error type.
func (c *Client) DownloadObject(ctx context.Context, key string) (io.ReadCloser, int64, bool, error) {
	if !c.Configured() {
		return nil, 0, false, fmt.Errorf("artifacts: client not configured")
	}
	mc, err := c.lazyConnect(ctx)
	if err != nil {
		return nil, 0, false, err
	}
	obj, err := mc.GetObject(ctx, c.Bucket(), key, minio.GetObjectOptions{})
	if err != nil {
		return nil, 0, false, err
	}
	// Stat before returning so a missing object surfaces here
	// rather than as an empty 200 the caller already wrote
	// headers for.
	info, err := obj.Stat()
	if err != nil {
		_ = obj.Close()
		if isNotFoundErr(err) {
			return nil, 0, false, nil
		}
		return nil, 0, false, err
	}
	return obj, info.Size, true, nil
}

// maxReportedVersionFailures bounds how many per-version errors a failed
// delete retains. The returned error still reports the total count, but a
// key with a very long locked history cannot grow the error allocation
// with the version count.
const maxReportedVersionFailures = 8

// DeleteObject removes every stored version of one object. #1007 uses it
// from the receiver's retention sweep after the object's Compliance
// retain-until has passed.
//
// The bucket has Object Lock enabled, which requires versioning. A plain
// DELETE in a versioned bucket only adds a delete marker: it returns
// success while the retained bytes stay stored. The sweep must remove
// the versions themselves, so this streams every version and delete
// marker for the exact key into a batched multi-object delete (minio's
// 1000-entry request), keeping per-key memory and round trips bounded. A
// version whose lock is still in force comes back as a failed entry and
// the whole call returns an error, leaving the ledger row live; the next
// tick retries. A partial success (some versions removed, one still
// locked) is still an error for the caller, which is the safe direction:
// the row is only tombstoned once every version is accounted for.
//
// A key with no versions is already gone and returns success without a
// plain DELETE, which in a versioned bucket would only add a delete
// marker. A missing version during the loop is the same "already gone".
func (c *Client) DeleteObject(ctx context.Context, key string) error {
	if !c.Configured() {
		return fmt.Errorf("artifacts: client not configured")
	}
	if key == "" {
		return fmt.Errorf("artifacts: delete: empty key")
	}
	mc, err := c.lazyConnect(ctx)
	if err != nil {
		return err
	}

	var (
		listMu  sync.Mutex
		listErr error
	)
	objects := func(yield func(minio.ObjectInfo) bool) {
		for obj := range mc.ListObjects(ctx, c.Bucket(), minio.ListObjectsOptions{
			Prefix:       key,
			WithVersions: true,
			Recursive:    true,
		}) {
			if obj.Err != nil {
				listMu.Lock()
				listErr = obj.Err
				listMu.Unlock()
				return
			}
			if obj.Key != key {
				continue
			}
			if !yield(obj) {
				return
			}
		}
	}
	results, err := mc.RemoveObjectsWithIter(ctx, c.Bucket(), objects, minio.RemoveObjectsOptions{})
	if err != nil {
		return fmt.Errorf("artifacts: delete %s: %w", key, err)
	}
	var (
		deleteFailures int
		reported       []error
	)
	for res := range results {
		if res.Err == nil || isNotFoundErr(res.Err) {
			continue
		}
		deleteFailures++
		// Keep enough failures to name the versions an operator has to
		// investigate, but bound the retained slice: a key with a long
		// locked history must not turn its error into O(V) memory.
		if len(reported) < maxReportedVersionFailures {
			reported = append(reported, fmt.Errorf("version %q: %w", res.ObjectVersionID, res.Err))
		}
	}
	listMu.Lock()
	le := listErr
	listMu.Unlock()
	if le != nil {
		return fmt.Errorf("artifacts: list versions of %s: %w", key, le)
	}
	if deleteFailures > 0 {
		joined := errors.Join(reported...)
		if hidden := deleteFailures - len(reported); hidden > 0 {
			return fmt.Errorf("artifacts: delete %s: %d version(s) failed (%d more not shown): %w",
				key, deleteFailures, hidden, joined)
		}
		return fmt.Errorf("artifacts: delete %s: %d version(s) failed: %w", key, deleteFailures, joined)
	}
	return nil
}

// isNotFoundErr recognises the minio-go "object
// missing" response shape. minio-go's typed
// `ErrorResponse` is a struct whose Error() doesn't
// include the Code field; we type-assert the typed
// shape and check its Code separately. The substring
// match covers any stringy error path (older minio-go
// versions, transport-level errors, etc.).
func isNotFoundErr(err error) bool {
	if err == nil {
		return false
	}
	var typed minio.ErrorResponse
	if errors.As(err, &typed) {
		switch typed.Code {
		case "NoSuchKey", "NotFound", "NoSuchBucket":
			return true
		}
	}
	s := err.Error()
	switch {
	case strings.Contains(s, "NoSuchKey"):
		return true
	case strings.Contains(s, "no such key"):
		return true
	case strings.Contains(s, "NotFound"):
		return true
	}
	return false
}

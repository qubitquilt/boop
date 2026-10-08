// Package artifacts wraps RustFS (S3-compatible) for the
// receiver's artifact upload + presign endpoints.
//
// BOOP-220: durable artifact store. RustFS is a single
// tenant-scoped S3-compatible endpoint; the receiver
// mints presigned PUT / GET URLs that the runner uses to
// upload per-call artifacts (prompts, responses, diff,
// tool invocations, telemetry) without holding long-
// lived credentials in the runner pod.
//
// BOOP-221: the package exposes the client + presigners
// only. HTTP handlers and store helpers live in the
// webhook + store packages so the import graph keeps
// the receiver's existing structure (the dashboard
// package already pulls in the webhook package via the
// cross-package callback; an artifacts package added
// there would cycle).
package artifacts

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// Config is the bootstrap shape main.go constructs from
// env. Empty Endpoint/AccessKey/SecretKey values are
// preserved so a fresh deployment can be staged before
// the cluster operator populates the Secret; the
// PresignPutUpload / PresignGetDownload helpers refuse
// to issue a URL when any of the three is unset, which
// surfaces the misconfiguration as a 503 to the
// dashboard rather than a panic at handler time.
//
// PublicEndpoint is the host:port the *browser* should
// hit for the presigned URL. When empty, the receiver
// returns the in-cluster URL (same as Endpoint) — the
// presigned URL still works for in-cluster callers, but
// not for browsers. When set, the receiver uses a
// separate minio.Client signed against the public
// endpoint so the S3 V4 signature is bound to the public
// host; the browser's request then validates against
// rustfs's `Host`-header check. The internal client
// (used for receiver-side Stat calls) is unaffected.
//
// Logger is optional. When set, the client warns on the
// PresignGetDownload public→in-cluster fallback so a
// misconfigured RUSTFS_PUBLIC_ENDPOINT does not present
// as a successful mint (the URL it returns is the same
// browser-403 shape this package exists to fix).
type Config struct {
	Endpoint       string
	PublicEndpoint string
	AccessKey      string
	SecretKey      string
	Bucket         string
	UseSSL         bool
	Region         string
	Logger         *slog.Logger
}

// Client is the process-wide RustFS handle. The struct
// is intentionally minimal: minio-go's *minio.Client is
// goroutine-safe and can be shared across requests,
// so the receiver keeps one and reuses it for every
// presign + bucket-stat call.
//
// Two minio clients live here: `inner` (the in-cluster
// client) for receiver-side Stat calls, and `public`
// (the public-endpoint client, only present when
// PublicEndpoint is set) for browser-facing presigns.
// The public client is what signs the URL the browser
// receives — S3 V4 binds the signature to the host
// baked into the canonical request, so a URL signed
// against the in-cluster endpoint fails rustfs's
// Host-header check when the browser connects to a
// different public host.
//
// Lazy initialisation: NewFromConfig returns the
// configured client but does not dial the server.
// The first Presign* call dials; the dial is a TCP
// handshake + a HEAD request, both cheap. We pay this
// cost on the first artifact PUT only; subsequent
// requests reuse the connection pool.
type Client struct {
	cfg Config

	mu      sync.Mutex
	inner   *minio.Client
	public  *minio.Client
	err     error
	pubErr  error
}

// NewFromConfig returns a configured Client. The
// credentials and endpoint live on the struct so a
// future rotation (BOOP-301 signing story) can replace
// the fields without touching callers.
//
// `endpoint` is normalised: trailing slashes are
// stripped (RustFS rejects `//` in URL paths); if the
// caller's env var starts with `https://`, SSL is
// forced on. There is no TLS negotiation beyond
// `UseSSL`; Traefik terminates TLS in front of the
// Service in production.
func NewFromConfig(cfg Config) *Client {
	endpoint := strings.TrimSpace(cfg.Endpoint)
	endpoint = strings.TrimRight(endpoint, "/")
	useSSL := cfg.UseSSL
	if strings.HasPrefix(endpoint, "https://") {
		endpoint = strings.TrimPrefix(endpoint, "https://")
		useSSL = true
	}
	if strings.HasPrefix(endpoint, "http://") {
		endpoint = strings.TrimPrefix(endpoint, "http://")
	}
	cfg.Endpoint = endpoint
	cfg.UseSSL = useSSL
	return &Client{cfg: cfg}
}

// lazyConnect returns the underlying minio.Client,
// initialising on first use. Errors are sticky so a
// repeatedly-failing dial surfaces on every call
// (rather than hammering with retries).
func (c *Client) lazyConnect(ctx context.Context) (*minio.Client, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.inner != nil {
		return c.inner, nil
	}
	if c.err != nil {
		return nil, c.err
	}
	if c.cfg.Endpoint == "" || c.cfg.AccessKey == "" || c.cfg.SecretKey == "" {
		c.err = fmt.Errorf("artifacts: missing endpoint/access_key/secret_key (set RUSTFS_ENDPOINT, RUSTFS_ACCESS_KEY, RUSTFS_SECRET_KEY)")
		return nil, c.err
	}
	mc, err := minio.New(c.cfg.Endpoint, &minio.Options{
		Creds:  credentials.NewStaticV4(c.cfg.AccessKey, c.cfg.SecretKey, ""),
		Secure: c.cfg.UseSSL,
		Region: c.cfg.Region,
	})
	if err != nil {
		c.err = fmt.Errorf("artifacts: dial %s: %w", c.cfg.Endpoint, err)
		return nil, c.err
	}
	c.inner = mc
	return mc, nil
}

// lazyConnectPublic returns the public-endpoint minio.Client,
// initialised lazily. Returns nil, nil when no public endpoint
// is configured — callers fall back to the in-cluster client.
// The public client is only used for browser-facing presigns,
// not for actual data movement; failures here surface as
// signed URLs that point at the public host but verify
// against the in-cluster endpoint (which would 403 the
// browser's GET). Sticky errors let the operator notice the
// misconfiguration from a single log line.
func (c *Client) lazyConnectPublic(ctx context.Context) (*minio.Client, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.public != nil {
		return c.public, nil
	}
	if c.pubErr != nil {
		return nil, c.pubErr
	}
	if c.cfg.PublicEndpoint == "" {
		return nil, nil
	}
	endpoint := strings.TrimSpace(c.cfg.PublicEndpoint)
	// Scheme strip BEFORE the slash trim: "https://" must collapse
	// to "" (→ clean config error) rather than "https:" (→ a client
	// bound to a garbage host that mints garbage URLs).
	useSSL := false
	if strings.HasPrefix(endpoint, "https://") {
		endpoint = strings.TrimPrefix(endpoint, "https://")
		useSSL = true
	} else if strings.HasPrefix(endpoint, "http://") {
		endpoint = strings.TrimPrefix(endpoint, "http://")
	}
	endpoint = strings.TrimRight(endpoint, "/")
	if endpoint == "" {
		c.pubErr = fmt.Errorf("artifacts: RUSTFS_PUBLIC_ENDPOINT set but empty after scheme strip")
		return nil, c.pubErr
	}
	if c.cfg.AccessKey == "" || c.cfg.SecretKey == "" {
		c.pubErr = fmt.Errorf("artifacts: RUSTFS_PUBLIC_ENDPOINT requires access key + secret key (set RUSTFS_ACCESS_KEY, RUSTFS_SECRET_KEY)")
		return nil, c.pubErr
	}
	mc, err := minio.New(endpoint, &minio.Options{
		Creds:  credentials.NewStaticV4(c.cfg.AccessKey, c.cfg.SecretKey, ""),
		Secure: useSSL,
		Region: c.cfg.Region,
	})
	if err != nil {
		c.pubErr = fmt.Errorf("artifacts: dial public %s: %w", endpoint, err)
		return nil, c.pubErr
	}
	c.public = mc
	return mc, nil
}

// Configured reports whether the client has the three
// required values (endpoint + access key + secret key)
// populated. The HTTP layer uses this to short-circuit
// at startup so a freshly-deployed receiver without
// the Secret populated returns 503 instead of trying
// to mint a presigned URL against empty values.
func (c *Client) Configured() bool {
	return c != nil && c.cfg.Endpoint != "" && c.cfg.AccessKey != "" && c.cfg.SecretKey != ""
}

// Bucket returns the configured bucket name. Defaults
// to "boop-artifacts" when unset; main.go never calls
// this with an empty value, but a defensive default
// matches the BOOP-220 default-retention helper.
func (c *Client) Bucket() string {
	if c.cfg.Bucket == "" {
		return "boop-artifacts"
	}
	return c.cfg.Bucket
}

// Endpoint returns the configured RustFS endpoint URL.
// Used by the BOOP-221 presign helpers to expose the
// host portion (returned *after* NewFromConfig's
// normalisations, so callers do not have to re-parse).
func (c *Client) Endpoint() string {
	return c.cfg.Endpoint
}

// UseSSL returns whether the client is configured to
// speak HTTPS to RustFS. The Traefik ingress terminates
// TLS in production, so today the value is always
// false; the field exists so a future BOOP-301-style
// signing path can flip it without rewriting callers.
func (c *Client) UseSSL() bool {
	return c.cfg.UseSSL
}

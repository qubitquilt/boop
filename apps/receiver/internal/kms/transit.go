package kms

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

// Transit is the OpenBao/Vault Transit provider. The cluster's KEK
// lives in OpenBao; this process holds only a token allowed to call
// encrypt/decrypt on one transit key.
//
// The API is Vault-compatible:
//
//	POST /v1/transit/encrypt/<key> {"plaintext":"<b64>"}
//	POST /v1/transit/decrypt/<key> {"ciphertext":"vault:v1:..."}
//
// with `X-Vault-Token` authentication. Ciphertext is opaque and
// versioned by OpenBao; the runner's envelope adds its own marker so a
// legacy plaintext row can be told apart during the cutover.
type Transit struct {
	addr   string
	mount  string
	key    string
	token  string
	client *http.Client
}

// TransitConfig is the resolved configuration for one transit key.
type TransitConfig struct {
	Address   string
	Mount     string
	Key       string
	Token     string
	CAFile    string
	Timeout   time.Duration
	Transport http.RoundTripper
}

// NewTransit builds a Transit provider. Address, key, and token are
// required; the mount defaults to "transit".
func NewTransit(cfg TransitConfig) (*Transit, error) {
	addr := strings.TrimRight(strings.TrimSpace(cfg.Address), "/")
	if addr == "" {
		return nil, errors.New("kms openbao-transit: address is required")
	}
	key := strings.TrimSpace(cfg.Key)
	if key == "" {
		return nil, errors.New("kms openbao-transit: transit key is required")
	}
	token := strings.TrimSpace(cfg.Token)
	if token == "" {
		return nil, errors.New("kms openbao-transit: token is required")
	}
	mount := strings.Trim(strings.TrimSpace(cfg.Mount), "/")
	if mount == "" {
		mount = "transit"
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 10 * time.Second
	}

	transport := cfg.Transport
	if transport == nil {
		base, ok := http.DefaultTransport.(*http.Transport)
		if !ok {
			return nil, errors.New("kms openbao-transit: default transport is not an *http.Transport")
		}
		clone := base.Clone()
		if strings.TrimSpace(cfg.CAFile) != "" {
			pem, err := os.ReadFile(cfg.CAFile)
			if err != nil {
				return nil, fmt.Errorf("kms openbao-transit: read CA file: %w", err)
			}
			pool, err := x509.SystemCertPool()
			if err != nil || pool == nil {
				pool = x509.NewCertPool()
			}
			if !pool.AppendCertsFromPEM(pem) {
				return nil, fmt.Errorf("kms openbao-transit: CA file %q contains no certificates", cfg.CAFile)
			}
			clone.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
		}
		transport = clone
	}

	return &Transit{
		addr:  addr,
		mount: mount,
		key:   key,
		token: token,
		client: &http.Client{
			Timeout:   timeout,
			Transport: transport,
			// The token rides X-Vault-Token, which Go does not strip
			// on a cross-origin redirect the way it strips
			// Authorization, and a 307/308 replays the request body
			// (the base64 plaintext). Keep credentials and payload on
			// the configured origin and never downgrade HTTPS.
			CheckRedirect: checkRedirect,
		},
	}, nil
}

// checkRedirect allows only same-origin redirects that do not downgrade
// the scheme, and caps the chain. Transit does not redirect in normal
// operation, so anything else is treated as a misconfigured endpoint.
func checkRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 3 {
		return errors.New("kms openbao-transit: too many redirects")
	}
	first := via[0].URL
	if req.URL.Host != first.Host || req.URL.Scheme != first.Scheme {
		return fmt.Errorf("kms openbao-transit: refusing redirect to %s://%s", req.URL.Scheme, req.URL.Host)
	}
	return nil
}

func (t *Transit) Name() string { return "openbao-transit" }

// Sealing reports true: OpenBao Transit returns authenticated
// ciphertext, so every stored blob is wrapped in the envelope.
func (t *Transit) Sealing() bool { return true }

func (t *Transit) Encrypt(ctx context.Context, plaintext []byte) ([]byte, error) {
	if len(plaintext) == 0 {
		return nil, errors.New("kms openbao-transit: empty plaintext")
	}
	body := map[string]string{"plaintext": base64.StdEncoding.EncodeToString(plaintext)}
	var out struct {
		Data struct {
			Ciphertext string `json:"ciphertext"`
		} `json:"data"`
	}
	if err := t.call(ctx, "encrypt", body, &out); err != nil {
		return nil, err
	}
	if out.Data.Ciphertext == "" {
		return nil, errors.New("kms openbao-transit: encrypt response has no ciphertext")
	}
	return []byte(out.Data.Ciphertext), nil
}

func (t *Transit) Decrypt(ctx context.Context, ciphertext []byte) ([]byte, error) {
	if len(ciphertext) == 0 {
		return nil, errors.New("kms openbao-transit: empty ciphertext")
	}
	body := map[string]string{"ciphertext": string(ciphertext)}
	var out struct {
		Data struct {
			Plaintext string `json:"plaintext"`
		} `json:"data"`
	}
	if err := t.call(ctx, "decrypt", body, &out); err != nil {
		return nil, err
	}
	if out.Data.Plaintext == "" {
		return nil, errors.New("kms openbao-transit: decrypt response has no plaintext")
	}
	plain, err := base64.StdEncoding.DecodeString(out.Data.Plaintext)
	if err != nil {
		return nil, fmt.Errorf("kms openbao-transit: decode plaintext: %w", err)
	}
	return plain, nil
}

func (t *Transit) call(ctx context.Context, op string, in any, out any) error {
	payload, err := json.Marshal(in)
	if err != nil {
		return fmt.Errorf("kms openbao-transit: encode %s request: %w", op, err)
	}
	url := fmt.Sprintf("%s/v1/%s/%s/%s", t.addr, t.mount, op, t.key)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(payload))
	if err != nil {
		return fmt.Errorf("kms openbao-transit: build %s request: %w", op, err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Vault-Token", t.token)
	resp, err := t.client.Do(req)
	if err != nil {
		return fmt.Errorf("kms openbao-transit: %s: %w", op, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// Do not copy the upstream body into an error: these errors are
		// logged at Warn/Error on the webhook and BYOK paths, and an
		// unfiltered body from a proxy or a misconfigured mount has no
		// guarantee about what it contains. Op and status are enough to
		// act on.
		return fmt.Errorf("kms openbao-transit: %s: status %d", op, resp.StatusCode)
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("kms openbao-transit: decode %s response: %w", op, err)
	}
	return nil
}

func newTransitFromEnv() (*Transit, error) {
	cfg := TransitConfig{
		Address: os.Getenv("BOOP_KMS_TRANSIT_ADDR"),
		Mount:   os.Getenv("BOOP_KMS_TRANSIT_MOUNT"),
		Key:     os.Getenv("BOOP_KMS_TRANSIT_KEY"),
		Token:   os.Getenv("BOOP_KMS_TRANSIT_TOKEN"),
		CAFile:  os.Getenv("BOOP_KMS_TRANSIT_CA_FILE"),
	}
	if cfg.Token == "" {
		if path := strings.TrimSpace(os.Getenv("BOOP_KMS_TRANSIT_TOKEN_PATH")); path != "" {
			raw, err := os.ReadFile(path)
			if err != nil {
				return nil, fmt.Errorf("kms openbao-transit: read token file: %w", err)
			}
			cfg.Token = strings.TrimSpace(string(raw))
		}
	}
	return NewTransit(cfg)
}

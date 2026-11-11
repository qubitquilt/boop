package kms

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSealOpenRoundTripAndLegacyPassthrough(t *testing.T) {
	ctx := context.Background()

	// The noop provider stays an identity so dev fixtures are unchanged.
	raw, err := Seal(ctx, NewNoop(), []byte("dev-secret"))
	if err != nil || string(raw) != "dev-secret" || IsSealed(raw) {
		t.Fatalf("noop seal = %q, %v", raw, err)
	}
	if got, err := Open(ctx, NewNoop(), []byte("legacy")); err != nil || string(got) != "legacy" {
		t.Fatalf("noop legacy open = %q, %v", got, err)
	}

	// A real provider gets the versioned envelope.
	p := testProvider{}
	sealed, err := Seal(ctx, p, []byte("secret"))
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	if !IsSealed(sealed) || !strings.HasPrefix(string(sealed), EnvelopePrefix) {
		t.Fatalf("sealed blob missing envelope: %q", sealed)
	}
	got, err := Open(ctx, p, sealed)
	if err != nil || string(got) != "secret" {
		t.Fatalf("open = %q, %v", got, err)
	}

	// Under a real provider an unprefixed row must not be read as
	// plaintext; the startup backfill is responsible for sealing it.
	if _, err := Open(ctx, p, []byte("legacy-plaintext")); err == nil {
		t.Fatal("real provider opened an unsealed blob")
	}
	// A sealed row cannot be opened by the noop provider.
	if _, err := Open(ctx, NewNoop(), sealed); err == nil {
		t.Fatal("noop opened a sealed blob")
	}

	// Sealing a plaintext that happens to begin with the envelope prefix
	// must not pass it through: that shape-based check stored a
	// user-supplied secret in cleartext and made Open fail later.
	prefixed := []byte(EnvelopePrefix + "user-typed")
	sealedPrefixed, err := Seal(ctx, p, prefixed)
	if err != nil {
		t.Fatalf("seal prefixed: %v", err)
	}
	if bytes.Equal(sealedPrefixed, prefixed) {
		t.Fatalf("seal passed a prefixed plaintext through: %q", sealedPrefixed)
	}
	if !IsSealed(sealedPrefixed) {
		t.Fatalf("prefixed plaintext not enveloped: %q", sealedPrefixed)
	}
	got, err = Open(ctx, p, sealedPrefixed)
	if err != nil || string(got) != string(prefixed) {
		t.Fatalf("open prefixed = %q, %v; want %q", got, err, prefixed)
	}
	// Noop stays an identity, but never wraps or unwraps an envelope.
	if out, err := Seal(ctx, NewNoop(), prefixed); err != nil || string(out) != string(prefixed) {
		t.Fatalf("noop seal prefixed = %q, %v", out, err)
	}
	if _, err := Seal(ctx, p, nil); err == nil {
		t.Fatal("seal of empty plaintext should fail")
	}
}

func TestTransitEncryptDecrypt(t *testing.T) {
	var gotToken string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotToken = r.Header.Get("X-Vault-Token")
		var body map[string]string
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode request: %v", err)
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/encrypt/boop"):
			raw, err := base64.StdEncoding.DecodeString(body["plaintext"])
			if err != nil {
				t.Fatalf("request plaintext is not base64: %v", err)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]string{"ciphertext": "vault:v1:" + base64.StdEncoding.EncodeToString(raw)},
			})
		case strings.HasSuffix(r.URL.Path, "/decrypt/boop"):
			ct := strings.TrimPrefix(body["ciphertext"], "vault:v1:")
			raw, err := base64.StdEncoding.DecodeString(ct)
			if err != nil {
				t.Fatalf("ciphertext is not base64: %v", err)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]string{"plaintext": base64.StdEncoding.EncodeToString(raw)},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	p, err := NewTransit(TransitConfig{Address: srv.URL, Key: "boop", Token: "token"})
	if err != nil {
		t.Fatalf("new transit: %v", err)
	}
	if p.Name() != "openbao-transit" {
		t.Errorf("name = %q", p.Name())
	}
	ctx := context.Background()
	ct, err := p.Encrypt(ctx, []byte("hello"))
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	if gotToken != "token" {
		t.Errorf("X-Vault-Token = %q", gotToken)
	}
	pt, err := p.Decrypt(ctx, ct)
	if err != nil || string(pt) != "hello" {
		t.Fatalf("decrypt = %q, %v", pt, err)
	}
}

func TestTransitRejectsErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, `{"errors":["permission denied"]}`, http.StatusForbidden)
	}))
	defer srv.Close()
	p, err := NewTransit(TransitConfig{Address: srv.URL, Key: "boop", Token: "t"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = p.Encrypt(context.Background(), []byte("x"))
	if err == nil || !strings.Contains(err.Error(), "status 403") {
		t.Fatalf("encrypt error = %v", err)
	}
	if strings.Contains(err.Error(), "permission denied") {
		t.Errorf("error copied the upstream body: %v", err)
	}
	if _, err := p.Decrypt(context.Background(), []byte("vault:v1:x")); err == nil {
		t.Fatal("decrypt of a rejected request should fail")
	}
}

func TestTransitRefusesCrossOriginRedirect(t *testing.T) {
	var leaked bool
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Vault-Token") != "" {
			leaked = true
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/v1/transit/encrypt/boop", http.StatusTemporaryRedirect)
	}))
	defer srv.Close()

	p, err := NewTransit(TransitConfig{Address: srv.URL, Key: "boop", Token: "secret-token"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.Encrypt(context.Background(), []byte("hello")); err == nil || !strings.Contains(err.Error(), "refusing redirect") {
		t.Fatalf("redirect error = %v", err)
	}
	if leaked {
		t.Fatal("X-Vault-Token reached the redirect target")
	}
}

func TestTransitSealing(t *testing.T) {
	p, err := NewTransit(TransitConfig{Address: "https://bao.example:8200", Key: "boop", Token: "t"})
	if err != nil {
		t.Fatal(err)
	}
	if !p.Sealing() {
		t.Error("transit must report Sealing() = true")
	}
	if NewNoop().Sealing() {
		t.Error("noop must report Sealing() = false")
	}
}

func TestNewFromEnvOpenBaoTransit(t *testing.T) {
	t.Setenv("BOOP_KMS_PROVIDER", "openbao-transit")
	t.Setenv("BOOP_KMS_TRANSIT_ADDR", "https://bao.example:8200")
	t.Setenv("BOOP_KMS_TRANSIT_KEY", "boop")
	t.Setenv("BOOP_KMS_TRANSIT_TOKEN", "")
	t.Setenv("BOOP_KMS_TRANSIT_TOKEN_PATH", "")

	if _, err := NewFromEnv(); err == nil || !strings.Contains(err.Error(), "token is required") {
		t.Fatalf("missing token error = %v", err)
	}

	dir := t.TempDir()
	path := filepath.Join(dir, "token")
	if err := os.WriteFile(path, []byte("file-token\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BOOP_KMS_TRANSIT_TOKEN_PATH", path)
	p, err := NewFromEnv()
	if err != nil {
		t.Fatalf("NewFromEnv: %v", err)
	}
	if p.Name() != "openbao-transit" {
		t.Errorf("name = %q", p.Name())
	}

	t.Setenv("BOOP_KMS_TRANSIT_ADDR", "")
	if _, err := NewFromEnv(); err == nil || !strings.Contains(err.Error(), "address is required") {
		t.Fatalf("missing address error = %v", err)
	}
}

package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// providerBody builds a PUT body by field, so a call site says what it
// sets. APIKey is nil to omit the field and a pointer to "" to clear it.
type providerBody struct {
	Provider string
	Model    string
	BaseURL  string
	Protocol string
	APIKey   *string
}

func (b providerBody) JSON() string {
	body := map[string]any{"provider": b.Provider, "model": b.Model}
	if b.BaseURL != "" {
		body["base_url"] = b.BaseURL
	}
	if b.Protocol != "" {
		body["protocol"] = b.Protocol
	}
	if b.APIKey != nil {
		body["api_key"] = *b.APIKey
	}
	raw, _ := json.Marshal(body)
	return string(raw)
}

func key(s string) *string { return &s }

func providerFingerprint(stamp openapi.TenantProviderProfileStamp) string {
	if stamp.ApiKeyFingerprint == nil {
		return ""
	}
	return *stamp.ApiKeyFingerprint
}

func TestTenantProvidersCRUDAndRBAC(t *testing.T) {
	srv, st, sessions := newPhase12Fixture(t, phase12FixtureOpts{})
	admin := phase12Token(t, sessions, "acme", 4242, store.RoleAdmin)
	member := phase12Token(t, sessions, "acme", 777, store.RoleMember)
	other := phase12Token(t, sessions, "other", 888, store.RoleAdmin)

	t.Run("admin stores the review profile without echoing the key", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/review",
			providerBody{Provider: "openrouter", Model: "minimax/minimax-m3", APIKey: key("sk-or-tenant")}.JSON())
		if code != http.StatusOK {
			t.Fatalf("put = %d %s", code, body)
		}
		var stamp openapi.TenantProviderProfileStamp
		if err := json.Unmarshal([]byte(body), &stamp); err != nil {
			t.Fatal(err)
		}
		if stamp.Provider != openapi.ProviderKindOpenrouter || stamp.Model != "minimax/minimax-m3" || stamp.Slot != openapi.Review {
			t.Errorf("stamp = %+v", stamp)
		}
		if providerFingerprint(stamp) == "" || strings.Contains(body, "sk-or-tenant") {
			t.Errorf("key leaked or fingerprint missing: %s", body)
		}
	})

	t.Run("list returns masked stamps only", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodGet, "/api/tenants/acme/providers", "")
		if code != http.StatusOK {
			t.Fatalf("get = %d %s", code, body)
		}
		var out openapi.TenantProviderProfilesResponse
		if err := json.Unmarshal([]byte(body), &out); err != nil {
			t.Fatal(err)
		}
		if len(out.Profiles) != 1 || out.Profiles[0].Provider != openapi.ProviderKindOpenrouter {
			t.Fatalf("profiles = %+v", out.Profiles)
		}
		if strings.Contains(body, "sk-or-tenant") {
			t.Fatal("plaintext key in list response")
		}
	})

	t.Run("member and another tenant are denied", func(t *testing.T) {
		if code, _ := phase12Do(t, srv, member, http.MethodGet, "/api/tenants/acme/providers", ""); code != http.StatusForbidden {
			t.Errorf("member get = %d", code)
		}
		if code, _ := phase12Do(t, srv, other, http.MethodGet, "/api/tenants/acme/providers", ""); code != http.StatusForbidden {
			t.Errorf("other tenant get = %d", code)
		}
	})

	t.Run("an update without a key preserves the fingerprint and ciphertext", func(t *testing.T) {
		before, err := st.GetProviderProfile(t.Context(), "acme", store.ProviderSlotReview)
		if err != nil {
			t.Fatalf("read before update: %v", err)
		}

		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/review",
			providerBody{Provider: "openrouter", Model: "minimax/minimax-m2.7"}.JSON())
		if code != http.StatusOK {
			t.Fatalf("update = %d %s", code, body)
		}
		var stamp openapi.TenantProviderProfileStamp
		_ = json.Unmarshal([]byte(body), &stamp)

		after, err := st.GetProviderProfile(t.Context(), "acme", store.ProviderSlotReview)
		if err != nil {
			t.Fatalf("read after update: %v", err)
		}
		if providerFingerprint(stamp) != before.APIKeyFingerprint {
			t.Errorf("fingerprint changed: %q -> %q", before.APIKeyFingerprint, providerFingerprint(stamp))
		}
		if !bytes.Equal(after.APIKeyEnc, before.APIKeyEnc) {
			t.Fatalf("ciphertext changed: %q -> %q", before.APIKeyEnc, after.APIKeyEnc)
		}
		plain, err := kms.Open(t.Context(), kms.NewNoop(), after.APIKeyEnc)
		if err != nil || string(plain) != "sk-or-tenant" {
			t.Fatalf("stored key = %q, %v; want sk-or-tenant", plain, err)
		}
	})

	t.Run("changing the provider without a new key is rejected", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/review",
			providerBody{Provider: "opencode", Model: "minimax/minimax-m3"}.JSON())
		if code != http.StatusUnprocessableEntity || !strings.Contains(body, "api_key") {
			t.Fatalf("provider change = %d %s", code, body)
		}
	})

	t.Run("delete removes the row and a repeat is 404", func(t *testing.T) {
		if code, _ := phase12Do(t, srv, admin, http.MethodDelete, "/api/tenants/acme/providers/review", ""); code != http.StatusNoContent {
			t.Fatalf("delete = %d", code)
		}
		if code, _ := phase12Do(t, srv, admin, http.MethodDelete, "/api/tenants/acme/providers/review", ""); code != http.StatusNotFound {
			t.Errorf("second delete = %d", code)
		}
		if _, err := st.GetProviderProfile(t.Context(), "acme", store.ProviderSlotReview); err == nil {
			t.Error("profile still present")
		}
	})
}

func TestTenantProviderKeyLifecycle(t *testing.T) {
	srv, st, sessions := newPhase12Fixture(t, phase12FixtureOpts{})
	admin := phase12Token(t, sessions, "acme", 4242, store.RoleAdmin)

	t.Run("a custom profile stores its key", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/review",
			providerBody{Provider: "custom", Model: "jev-latest", BaseURL: "https://llm.example/v1", APIKey: key("sk-custom-1")}.JSON())
		if code != http.StatusOK {
			t.Fatalf("put = %d %s", code, body)
		}
		var stamp openapi.TenantProviderProfileStamp
		_ = json.Unmarshal([]byte(body), &stamp)
		if providerFingerprint(stamp) == "" {
			t.Fatalf("fingerprint missing: %s", body)
		}
		if stamp.BaseUrl == nil || *stamp.BaseUrl != "https://llm.example/v1" {
			t.Errorf("base_url = %v", stamp.BaseUrl)
		}
	})

	t.Run("a new base_url without a key is rejected", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/review",
			providerBody{Provider: "custom", Model: "jev-latest", BaseURL: "https://other.example/v1"}.JSON())
		if code != http.StatusUnprocessableEntity || !strings.Contains(body, "api_key") {
			t.Fatalf("base_url change = %d %s", code, body)
		}
	})

	t.Run("a protocol change without a key is rejected", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/review",
			providerBody{Provider: "custom", Model: "jev-latest", BaseURL: "https://llm.example/v1", Protocol: "anthropic-compatible"}.JSON())
		if code != http.StatusUnprocessableEntity || !strings.Contains(body, "api_key") {
			t.Fatalf("protocol change = %d %s", code, body)
		}
	})

	t.Run("an unchanged endpoint keeps the stored key", func(t *testing.T) {
		before, err := st.GetProviderProfile(t.Context(), "acme", store.ProviderSlotReview)
		if err != nil {
			t.Fatal(err)
		}
		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/review",
			providerBody{Provider: "custom", Model: "jev-1.13", BaseURL: "https://llm.example/v1/"}.JSON())
		if code != http.StatusOK {
			t.Fatalf("same endpoint update = %d %s", code, body)
		}
		after, err := st.GetProviderProfile(t.Context(), "acme", store.ProviderSlotReview)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(after.APIKeyEnc, before.APIKeyEnc) || after.APIKeyFingerprint != before.APIKeyFingerprint {
			t.Errorf("key changed: enc %q -> %q, fingerprint %q -> %q",
				before.APIKeyEnc, after.APIKeyEnc, before.APIKeyFingerprint, after.APIKeyFingerprint)
		}
	})

	t.Run("an empty key clears a custom profile", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/review",
			providerBody{Provider: "custom", Model: "jev-latest", BaseURL: "https://llm.example/v1", APIKey: key("")}.JSON())
		if code != http.StatusOK {
			t.Fatalf("clear = %d %s", code, body)
		}
		var stamp openapi.TenantProviderProfileStamp
		_ = json.Unmarshal([]byte(body), &stamp)
		if providerFingerprint(stamp) != "" {
			t.Errorf("fingerprint = %q, want empty", providerFingerprint(stamp))
		}
		row, err := st.GetProviderProfile(t.Context(), "acme", store.ProviderSlotReview)
		if err != nil {
			t.Fatal(err)
		}
		if len(row.APIKeyEnc) != 0 || row.APIKeyFingerprint != "" {
			t.Errorf("stored key = %q, fingerprint = %q; want cleared", row.APIKeyEnc, row.APIKeyFingerprint)
		}
	})

	t.Run("an empty key is rejected for openrouter", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/classification",
			providerBody{Provider: "openrouter", Model: "m", APIKey: key("")}.JSON())
		if code != http.StatusUnprocessableEntity || !strings.Contains(body, "api_key") {
			t.Fatalf("openrouter clear = %d %s", code, body)
		}
	})

	t.Run("a key carrying the envelope prefix is rejected", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/classification",
			providerBody{Provider: "openrouter", Model: "m", APIKey: key(kms.EnvelopePrefix + "sk-or-tenant")}.JSON())
		if code != http.StatusUnprocessableEntity || !strings.Contains(body, "api_key") {
			t.Fatalf("prefixed key = %d %s", code, body)
		}
		if _, err := st.GetProviderProfile(t.Context(), "acme", store.ProviderSlotClassification); err == nil {
			t.Error("prefixed key was stored")
		}
	})
}

func TestTenantProviderValidation(t *testing.T) {
	srv, _, sessions := newPhase12Fixture(t, phase12FixtureOpts{})
	admin := phase12Token(t, sessions, "acme", 4242, store.RoleAdmin)

	cases := []struct {
		name     string
		slot     string
		body     string
		want     int
		wantBody string
	}{
		{"custom needs a base_url", "review", `{"provider":"custom","model":"m","api_key":"k"}`, http.StatusUnprocessableEntity, "base_url"},
		{"https only", "review", `{"provider":"custom","model":"m","base_url":"http://llm.example/v1","api_key":"k"}`, http.StatusUnprocessableEntity, "https"},
		{"private ip", "review", `{"provider":"custom","model":"m","base_url":"https://10.0.0.5/v1","api_key":"k"}`, http.StatusUnprocessableEntity, "not allowed"},
		{"loopback", "review", `{"provider":"custom","model":"m","base_url":"https://127.0.0.1/v1","api_key":"k"}`, http.StatusUnprocessableEntity, "not allowed"},
		{"credentials in url", "review", `{"provider":"custom","model":"m","base_url":"https://u:p@llm.example/v1","api_key":"k"}`, http.StatusUnprocessableEntity, "credentials"},
		{"protocol only for custom", "review", `{"provider":"openrouter","model":"m","protocol":"openai-compatible","api_key":"k"}`, http.StatusUnprocessableEntity, "protocol"},
		{"key required", "review", `{"provider":"openrouter","model":"m"}`, http.StatusUnprocessableEntity, "api_key"},
		{"empty key rejected for hosted providers", "review", `{"provider":"openrouter","model":"m","api_key":""}`, http.StatusUnprocessableEntity, "api_key"},
		{"envelope prefix rejected", "review", `{"provider":"openrouter","model":"m","api_key":"boop:v2:sk"}`, http.StatusUnprocessableEntity, "boop:v2:"},
		{"unknown provider", "review", `{"provider":"acme","model":"m","api_key":"k"}`, http.StatusUnprocessableEntity, "provider"},
		{"bad slot", "nope", `{"provider":"openrouter","model":"m","api_key":"k"}`, http.StatusUnprocessableEntity, "slot"},
		{"valid custom", "classification", `{"provider":"custom","model":"m","base_url":"https://llm.example/v1","protocol":"openai-compatible","api_key":"k"}`, http.StatusOK, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/"+c.slot, c.body)
			if code != c.want {
				t.Fatalf("status = %d, want %d: %s", code, c.want, body)
			}
			if c.wantBody != "" && !strings.Contains(body, c.wantBody) {
				t.Fatalf("body = %s, want it to mention %q", body, c.wantBody)
			}
		})
	}
}

// fakeSealer is a KMS provider that marks its output, so the seal branch
// is testable without a live database.
type fakeSealer struct{ encryptions int }

func (f *fakeSealer) Name() string  { return "fake" }
func (f *fakeSealer) Sealing() bool { return true }
func (f *fakeSealer) Encrypt(_ context.Context, plaintext []byte) ([]byte, error) {
	f.encryptions++
	return append([]byte("ct:"), plaintext...), nil
}
func (f *fakeSealer) Decrypt(_ context.Context, ciphertext []byte) ([]byte, error) {
	return bytes.TrimPrefix(ciphertext, []byte("ct:")), nil
}

func TestSealProviderKey(t *testing.T) {
	ctx := context.Background()
	sealer := &fakeSealer{}

	enc, fingerprint, err := sealProviderKey(ctx, sealer, []byte("sk-or-tenant"))
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	if string(enc) != kms.EnvelopePrefix+"ct:sk-or-tenant" {
		t.Errorf("enc = %q, want the sealed envelope", enc)
	}
	if want := secretFingerprint([]byte("sk-or-tenant")); fingerprint != want {
		t.Errorf("fingerprint = %q, want %q", fingerprint, want)
	}

	if _, _, err := sealProviderKey(ctx, sealer, []byte(kms.EnvelopePrefix+"sk-or-tenant")); !errors.Is(err, kms.ErrTenantEnvelopeInput) {
		t.Errorf("prefixed key err = %v, want ErrTenantEnvelopeInput", err)
	}
	if sealer.encryptions != 1 {
		t.Errorf("encryptions = %d, want 1", sealer.encryptions)
	}
}

func TestResolveProviderKey(t *testing.T) {
	ctx := context.Background()
	existing := &store.ProviderProfile{APIKeyEnc: []byte("sealed-old"), APIKeyFingerprint: "sha256:old"}
	sealedKey := kms.EnvelopePrefix + "ct:sk-new"

	cases := []struct {
		name      string
		existing  *store.ProviderProfile
		provider  string
		apiKey    *string
		wantEnc   string
		wantFP    string
		wantField string
	}{
		{"explicit key seals", nil, "openrouter", key("sk-new"), sealedKey, secretFingerprint([]byte("sk-new")), ""},
		{"empty key clears custom", existing, "custom", key(""), "", "", ""},
		{"empty key rejected for hosted", existing, "openrouter", key(""), "", "", "api_key"},
		{"prefixed key rejected", nil, "openrouter", key(kms.EnvelopePrefix + "sk-new"), "", "", "boop:v2:"},
		{"too long rejected", nil, "openrouter", key(strings.Repeat("k", 4097)), "", "", "too long"},
		{"omitted key keeps stored pair", existing, "custom", nil, "sealed-old", "sha256:old", ""},
		{"omitted key rejected for new hosted", nil, "openrouter", nil, "", "", "api_key"},
		{"omitted key allowed for new custom", nil, "custom", nil, "", "", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			enc, fp, fieldErr, err := resolveProviderKey(ctx, &fakeSealer{}, c.existing, c.provider, c.apiKey)
			if err != nil {
				t.Fatalf("err = %v", err)
			}
			if !strings.Contains(fieldErr, c.wantField) {
				t.Errorf("fieldErr = %q, want it to mention %q", fieldErr, c.wantField)
			}
			if string(enc) != c.wantEnc || fp != c.wantFP {
				t.Errorf("enc = %q, fp = %q; want %q, %q", enc, fp, c.wantEnc, c.wantFP)
			}
		})
	}
}

func TestProviderTargetChanged(t *testing.T) {
	existing := store.ProviderProfile{Provider: "custom", BaseURL: "https://llm.example/v1", Protocol: "openai-compatible"}
	cases := []struct {
		name   string
		target providerTarget
		want   bool
	}{
		{"identical", providerTarget{Provider: "custom", BaseURL: "https://llm.example/v1", Protocol: "openai-compatible"}, false},
		{"provider", providerTarget{Provider: "opencode", BaseURL: "https://llm.example/v1", Protocol: "openai-compatible"}, true},
		{"base_url", providerTarget{Provider: "custom", BaseURL: "https://other.example/v1", Protocol: "openai-compatible"}, true},
		{"protocol", providerTarget{Provider: "custom", BaseURL: "https://llm.example/v1", Protocol: "anthropic-compatible"}, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := c.target.changed(existing); got != c.want {
				t.Errorf("changed = %v, want %v", got, c.want)
			}
		})
	}
}

func TestValidateProviderBaseURL(t *testing.T) {
	accepted := map[string]string{
		"https://llm.example/v1":  "https://llm.example/v1",
		"https://llm.example/v1/": "https://llm.example/v1",
		"https://8.8.8.8/v1":      "https://8.8.8.8/v1",
	}
	for raw, want := range accepted {
		got, err := validateProviderBaseURL(raw)
		if err != nil || got != want {
			t.Errorf("%q = %q, %v; want %q", raw, got, err, want)
		}
	}

	rejected := []string{
		"http://llm.example/v1",
		"https://u:p@llm.example/v1",
		"https://llm.example/v1?x=1",
		"https://llm.example/v1#frag",
		"https://localhost/v1",
		"https://localhost./v1",
		"https://metadata.internal./v1",
		"https://svc.local./v1",
		"https://api.localhost./v1",
		"https://127.0.0.1/v1",
		"https://127.0.0.1./v1",
		"https://127.1/v1",
		"https://2130706433/v1",
		"https://0x7f000001/v1",
		"https://0177.0.0.1/v1",
		"https://10.0.0.5/v1",
		"https://169.254.169.254/v1",
		"https://[::1]/v1",
	}
	for _, raw := range rejected {
		if got, err := validateProviderBaseURL(raw); err == nil {
			t.Errorf("%q accepted as %q, want rejected", raw, got)
		}
	}
}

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

func providerProfileBody(provider, model, baseURL, protocol, key string) string {
	body := map[string]any{"provider": provider, "model": model}
	if baseURL != "" {
		body["base_url"] = baseURL
	}
	if protocol != "" {
		body["protocol"] = protocol
	}
	if key != "" {
		body["api_key"] = key
	}
	raw, _ := json.Marshal(body)
	return string(raw)
}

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
			providerProfileBody("openrouter", "minimax/minimax-m3", "", "", "sk-or-tenant"))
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
			`{"provider":"openrouter","model":"minimax/minimax-m2.7"}`)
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
			`{"provider":"opencode","model":"minimax/minimax-m3"}`)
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
			providerProfileBody("custom", "jev-latest", "https://llm.example/v1", "", "sk-custom-1"))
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
			providerProfileBody("custom", "jev-latest", "https://other.example/v1", "", ""))
		if code != http.StatusUnprocessableEntity || !strings.Contains(body, "api_key") {
			t.Fatalf("base_url change = %d %s", code, body)
		}
	})

	t.Run("a protocol change without a key is rejected", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/review",
			providerProfileBody("custom", "jev-latest", "https://llm.example/v1", "anthropic-compatible", ""))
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
			providerProfileBody("custom", "jev-1.13", "https://llm.example/v1/", "", ""))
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
			`{"provider":"custom","model":"jev-latest","base_url":"https://llm.example/v1","api_key":""}`)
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
			`{"provider":"openrouter","model":"m","api_key":""}`)
		if code != http.StatusUnprocessableEntity || !strings.Contains(body, "api_key") {
			t.Fatalf("openrouter clear = %d %s", code, body)
		}
	})

	t.Run("a key carrying the envelope prefix is rejected", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/classification",
			providerProfileBody("openrouter", "m", "", "", kms.EnvelopePrefix+"sk-or-tenant"))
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
		name string
		slot string
		body string
		want int
	}{
		{"custom needs a base_url", "review", `{"provider":"custom","model":"m","api_key":"k"}`, http.StatusUnprocessableEntity},
		{"https only", "review", `{"provider":"custom","model":"m","base_url":"http://llm.example/v1","api_key":"k"}`, http.StatusUnprocessableEntity},
		{"private ip", "review", `{"provider":"custom","model":"m","base_url":"https://10.0.0.5/v1","api_key":"k"}`, http.StatusUnprocessableEntity},
		{"loopback", "review", `{"provider":"custom","model":"m","base_url":"https://127.0.0.1/v1","api_key":"k"}`, http.StatusUnprocessableEntity},
		{"credentials in url", "review", `{"provider":"custom","model":"m","base_url":"https://u:p@llm.example/v1","api_key":"k"}`, http.StatusUnprocessableEntity},
		{"protocol only for custom", "review", `{"provider":"openrouter","model":"m","protocol":"openai-compatible","api_key":"k"}`, http.StatusUnprocessableEntity},
		{"key required", "review", `{"provider":"openrouter","model":"m"}`, http.StatusUnprocessableEntity},
		{"empty key rejected for hosted providers", "review", `{"provider":"openrouter","model":"m","api_key":""}`, http.StatusUnprocessableEntity},
		{"envelope prefix rejected", "review", `{"provider":"openrouter","model":"m","api_key":"boop:v2:sk"}`, http.StatusUnprocessableEntity},
		{"unknown provider", "review", `{"provider":"acme","model":"m","api_key":"k"}`, http.StatusUnprocessableEntity},
		{"bad slot", "nope", `{"provider":"openrouter","model":"m","api_key":"k"}`, http.StatusUnprocessableEntity},
		{"valid custom", "classification", `{"provider":"custom","model":"m","base_url":"https://llm.example/v1","protocol":"openai-compatible","api_key":"k"}`, http.StatusOK},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/"+c.slot, c.body)
			if code != c.want {
				t.Fatalf("status = %d, want %d: %s", code, c.want, body)
			}
		})
	}
}

// fakeSealer is a KMS provider that marks its output, so the seal branch
// is testable without a live database.
type fakeSealer struct{ encryptions int }

func (f *fakeSealer) Name() string { return "fake" }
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

func TestProviderTargetChanged(t *testing.T) {
	existing := store.ProviderProfile{Provider: "custom", BaseURL: "https://llm.example/v1", Protocol: "openai-compatible"}
	cases := []struct {
		name                        string
		provider, baseURL, protocol string
		want                        bool
	}{
		{"identical", "custom", "https://llm.example/v1", "openai-compatible", false},
		{"provider", "opencode", "https://llm.example/v1", "openai-compatible", true},
		{"base_url", "custom", "https://other.example/v1", "openai-compatible", true},
		{"protocol", "custom", "https://llm.example/v1", "anthropic-compatible", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := providerTargetChanged(existing, c.provider, c.baseURL, c.protocol); got != c.want {
				t.Errorf("changed = %v, want %v", got, c.want)
			}
		})
	}
}

package webhook

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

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
		var stamp ProviderProfileStamp
		if err := json.Unmarshal([]byte(body), &stamp); err != nil {
			t.Fatal(err)
		}
		if stamp.Provider != "openrouter" || stamp.Model != "minimax/minimax-m3" || stamp.Slot != "review" {
			t.Errorf("stamp = %+v", stamp)
		}
		if stamp.APIKeyFingerprint == "" || strings.Contains(body, "sk-or-tenant") {
			t.Errorf("key leaked or fingerprint missing: %s", body)
		}
	})

	t.Run("list returns masked stamps only", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodGet, "/api/tenants/acme/providers", "")
		if code != http.StatusOK {
			t.Fatalf("get = %d %s", code, body)
		}
		var out TenantProviderProfilesResponse
		if err := json.Unmarshal([]byte(body), &out); err != nil {
			t.Fatal(err)
		}
		if len(out.Profiles) != 1 || out.Profiles[0].Provider != "openrouter" {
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

	t.Run("an update without a key preserves the fingerprint", func(t *testing.T) {
		_, first := phase12Do(t, srv, admin, http.MethodGet, "/api/tenants/acme/providers", "")
		var before TenantProviderProfilesResponse
		_ = json.Unmarshal([]byte(first), &before)

		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/providers/review",
			`{"provider":"openrouter","model":"minimax/minimax-m2.7"}`)
		if code != http.StatusOK {
			t.Fatalf("update = %d %s", code, body)
		}
		var stamp ProviderProfileStamp
		_ = json.Unmarshal([]byte(body), &stamp)
		if stamp.APIKeyFingerprint != before.Profiles[0].APIKeyFingerprint {
			t.Errorf("fingerprint changed: %q -> %q", before.Profiles[0].APIKeyFingerprint, stamp.APIKeyFingerprint)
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

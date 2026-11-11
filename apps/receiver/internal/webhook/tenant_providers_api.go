package webhook

// Tenant-owned model provider profiles. Two slots per tenant:
//
//	review         the provider/model that runs the review
//	classification optional decision provider; absent = Decisions off
//
// Keys are write-only: the GET returns a fingerprint and stamps, never
// the value. PUT encrypts through the KMS before the store sees bytes.
// Tenant-admin gated in main.go, like the secrets surface.

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/tenantconfig"
)

var providerKinds = map[string]bool{"openrouter": true, "opencode": true, "custom": true}
var providerProtocols = map[string]bool{"openai-compatible": true, "anthropic-compatible": true}

func parseProviderSlot(raw string) (store.ProviderSlot, bool) {
	switch raw {
	case string(store.ProviderSlotReview):
		return store.ProviderSlotReview, true
	case string(store.ProviderSlotClassification):
		return store.ProviderSlotClassification, true
	default:
		return "", false
	}
}

// validateProviderBaseURL accepts an HTTPS endpoint with no credentials
// or query, and rejects loopback/private/link-local literals. Runtime
// SSRF protection (DNS resolution, redirects) belongs at the egress
// point; this stops the obvious tenant mistakes and metadata addresses.
func validateProviderBaseURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", errors.New("base_url is required for a custom provider")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" {
		return "", errors.New("base_url must be an https URL")
	}
	if u.User != nil {
		return "", errors.New("base_url must not contain credentials")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("base_url must not contain a query or fragment")
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return "", errors.New("base_url must include a host")
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return "", errors.New("base_url host is not allowed")
	}
	if ip := net.ParseIP(host); ip != nil {
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
			ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
			return "", errors.New("base_url host is not allowed")
		}
	}
	return strings.TrimRight(raw, "/"), nil
}

func validateProviderModel(model string) (string, error) {
	model = strings.TrimSpace(model)
	if model == "" {
		return "", errors.New("model is required")
	}
	if len(model) > 200 {
		return "", errors.New("model is too long")
	}
	for _, r := range model {
		if r < 0x20 || r == 0x7f {
			return "", errors.New("model must not contain control characters")
		}
	}
	return model, nil
}

// stampProvider is the safe wire shape: the generated API type, which
// carries the fingerprint but never the ciphertext or the plaintext key.
func stampProvider(p store.ProviderProfile) openapi.TenantProviderProfileStamp {
	stamp := openapi.TenantProviderProfileStamp{
		Slot:      openapi.ProviderSlot(p.Slot),
		Provider:  openapi.ProviderKind(p.Provider),
		Model:     p.Model,
		UpdatedAt: p.UpdatedAt,
		UpdatedBy: p.UpdatedBy,
	}
	if p.BaseURL != "" {
		stamp.BaseUrl = &p.BaseURL
	}
	if p.Protocol != "" {
		protocol := openapi.ProviderProtocol(p.Protocol)
		stamp.Protocol = &protocol
	}
	if p.APIKeyFingerprint != "" {
		stamp.ApiKeyFingerprint = &p.APIKeyFingerprint
	}
	return stamp
}

// providerTargetChanged reports whether a PUT would point the stored
// key somewhere new. The key is write-only, so a rename of the provider,
// endpoint, or wire protocol must come with a fresh one: otherwise a
// tenant admin who never saw the key could redirect it to a host they
// control.
func providerTargetChanged(existing store.ProviderProfile, provider, baseURL, protocol string) bool {
	return existing.Provider != provider || existing.BaseURL != baseURL || existing.Protocol != protocol
}

// sealProviderKey seals tenant-supplied key material and derives the
// fingerprint from the same bytes. It lives outside the HTTP handler so
// the encryption branch is testable without a live database, and it
// rejects input that already carries the KMS envelope prefix.
func sealProviderKey(ctx context.Context, provider kms.Provider, plaintext []byte) ([]byte, string, error) {
	enc, err := kms.SealTenant(ctx, provider, plaintext)
	if err != nil {
		return nil, "", err
	}
	return enc, secretFingerprint(plaintext), nil
}

// TenantProvidersGet handles GET /api/tenants/{id}/providers.
func (h *Handler) TenantProvidersGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	rows, err := h.store.ListProviderProfiles(ctx, id)
	if err != nil {
		h.logger.Warn("tenant providers list", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]openapi.TenantProviderProfileStamp, 0, len(rows))
	for _, profile := range rows {
		out = append(out, stampProvider(profile))
	}
	writeJSON(w, http.StatusOK, openapi.TenantProviderProfilesResponse{Profiles: out})
}

// TenantProviderPut handles PUT /api/tenants/{id}/providers/{slot}.
func (h *Handler) TenantProviderPut(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	if h.kmsProvider == nil {
		http.Error(w, "kms provider not configured", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	slot, ok := parseProviderSlot(r.PathValue("slot"))
	if !ok {
		writeValidationError(w, tenantconfig.FieldName("slot"), "must be one of: review, classification")
		return
	}
	var req openapi.TenantProviderProfilePutRequest
	body, err := readAllBounded(r.Body, 1<<16)
	if err != nil {
		writeParamError(w, "body", err.Error())
		return
	}
	if err := json.Unmarshal(body, &req); err != nil {
		writeParamError(w, "body", "body must be JSON {provider, model, base_url?, protocol?, api_key?}")
		return
	}
	for i := range body {
		body[i] = 0
	}

	provider := strings.TrimSpace(strings.ToLower(string(req.Provider)))
	if !providerKinds[provider] {
		writeValidationError(w, tenantconfig.FieldName("provider"), "must be one of: openrouter, opencode, custom")
		return
	}
	model, err := validateProviderModel(req.Model)
	if err != nil {
		writeValidationError(w, tenantconfig.FieldName("model"), err.Error())
		return
	}
	protocol := ""
	if req.Protocol != nil {
		protocol = strings.TrimSpace(string(*req.Protocol))
	}
	baseURL := ""
	if req.BaseUrl != nil {
		baseURL = strings.TrimSpace(*req.BaseUrl)
	}
	if provider == "custom" {
		if protocol == "" {
			protocol = "openai-compatible"
		}
		if !providerProtocols[protocol] {
			writeValidationError(w, tenantconfig.FieldName("protocol"), "must be one of: openai-compatible, anthropic-compatible")
			return
		}
		baseURL, err = validateProviderBaseURL(baseURL)
		if err != nil {
			writeValidationError(w, tenantconfig.FieldName("base_url"), err.Error())
			return
		}
	} else {
		if protocol != "" {
			writeValidationError(w, tenantconfig.FieldName("protocol"), "protocol only applies to a custom provider")
			return
		}
		if baseURL != "" {
			baseURL, err = validateProviderBaseURL(baseURL)
			if err != nil {
				writeValidationError(w, tenantconfig.FieldName("base_url"), err.Error())
				return
			}
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	existing, getErr := h.store.GetProviderProfile(ctx, id, slot)
	hasExisting := getErr == nil
	if getErr != nil && !errors.Is(getErr, store.ErrUnknownProviderProfile) {
		h.logger.Warn("tenant provider get before put", "tenant", id, "slot", slot, "err", getErr)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	// A provider or endpoint change invalidates the stored key: an
	// OpenRouter key must never be silently reused for an OpenCode or
	// custom profile, nor sent to a different host.
	if hasExisting && req.ApiKey == nil && providerTargetChanged(existing, provider, baseURL, protocol) {
		writeValidationError(w, tenantconfig.FieldName("api_key"), "api_key is required when changing the provider or endpoint")
		return
	}

	var enc []byte
	var fingerprint string
	switch {
	case req.ApiKey != nil && *req.ApiKey == "":
		if provider != "custom" {
			writeValidationError(w, tenantconfig.FieldName("api_key"), "api_key is required for this provider")
			return
		}
		// Clearing a custom endpoint's optional key is allowed.
	case req.ApiKey != nil:
		value := []byte(*req.ApiKey)
		if len(value) > 4096 {
			writeValidationError(w, tenantconfig.FieldName("api_key"), "api_key is too long")
			return
		}
		enc, fingerprint, err = sealProviderKey(ctx, h.kmsProvider, value)
		if err != nil {
			if errors.Is(err, kms.ErrTenantEnvelopeInput) {
				writeValidationError(w, tenantconfig.FieldName("api_key"), "api_key must not start with "+kms.EnvelopePrefix)
				return
			}
			h.logger.Warn("tenant provider encrypt", "tenant", id, "slot", slot, "err", err)
			http.Error(w, "encrypt failed", http.StatusServiceUnavailable)
			return
		}
	case hasExisting:
		enc, fingerprint = existing.APIKeyEnc, existing.APIKeyFingerprint
	case provider != "custom":
		writeValidationError(w, tenantconfig.FieldName("api_key"), "api_key is required for this provider")
		return
	}

	profile, err := h.store.UpsertProviderProfile(ctx, store.ProviderProfile{
		TenantID:          id,
		Slot:              slot,
		Provider:          provider,
		Model:             model,
		BaseURL:           baseURL,
		Protocol:          protocol,
		APIKeyEnc:         enc,
		APIKeyFingerprint: fingerprint,
		UpdatedAt:         time.Now().UTC(),
		UpdatedBy:         sessionActor(r),
	})
	if err != nil {
		h.logger.Warn("tenant provider upsert", "tenant", id, "slot", slot, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "provider.update",
		Actor:    sessionActor(r),
		TargetID: id,
		Details: store.MarshalDetails(map[string]string{
			"slot": string(slot), "provider": provider, "model": model, "fingerprint": fingerprint,
		}),
	}); err != nil {
		h.logger.Warn("audit provider.update", "tenant", id, "err", err)
	}
	writeJSON(w, http.StatusOK, stampProvider(profile))
}

// TenantProviderDelete handles DELETE /api/tenants/{id}/providers/{slot}.
func (h *Handler) TenantProviderDelete(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	slot, ok := parseProviderSlot(r.PathValue("slot"))
	if !ok {
		writeValidationError(w, tenantconfig.FieldName("slot"), "must be one of: review, classification")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	found, err := h.store.DeleteProviderProfile(ctx, id, slot)
	if err != nil {
		h.logger.Warn("tenant provider delete", "tenant", id, "slot", slot, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if !found {
		http.NotFound(w, r)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "provider.delete",
		Actor:    sessionActor(r),
		TargetID: id,
		Details:  store.MarshalDetails(map[string]string{"slot": string(slot)}),
	}); err != nil {
		h.logger.Warn("audit provider.delete", "tenant", id, "err", err)
	}
	w.WriteHeader(http.StatusNoContent)
}

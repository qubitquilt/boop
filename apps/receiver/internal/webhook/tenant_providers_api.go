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
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/tenantconfig"
)

// providerKindCustom is the generated enum value for a tenant-owned
// endpoint. Named once so the handler does not spell the string.
const providerKindCustom = string(openapi.ProviderKindCustom)

// validProviderKind reports whether the value is one of the generated
// ProviderKind constants, so the handler check cannot drift from the
// OpenAPI enum (the SQL CHECK in migration v55 is the storage-side twin).
func validProviderKind(p string) bool {
	switch openapi.ProviderKind(p) {
	case openapi.ProviderKindOpenrouter, openapi.ProviderKindOpencode, openapi.ProviderKindCustom:
		return true
	}
	return false
}

// validProviderProtocol reports whether the value is one of the generated
// ProviderProtocol constants.
func validProviderProtocol(p string) bool {
	switch openapi.ProviderProtocol(p) {
	case openapi.OpenaiCompatible, openapi.AnthropicCompatible:
		return true
	}
	return false
}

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
	// A trailing root dot is a valid FQDN form ("localhost."), so strip
	// it before the host checks.
	host := strings.TrimRight(strings.ToLower(u.Hostname()), ".")
	if host == "" {
		return "", errors.New("base_url must include a host")
	}
	if blockedProviderHostname(host) {
		return "", errors.New("base_url host is not allowed")
	}
	ip := net.ParseIP(host)
	if ip == nil {
		// net.ParseIP rejects the shorthand forms resolvers still
		// honour ("127.1", "2130706433", hex/octal components).
		ip = parseLegacyIPv4(host)
	}
	if ip != nil && isNonPublicIP(ip) {
		return "", errors.New("base_url host is not allowed")
	}
	return strings.TrimRight(raw, "/"), nil
}

// blockedProviderHostname matches names that resolve to the local host
// or a cluster-internal service. Callers pass a lowercased host with any
// trailing root dot removed.
func blockedProviderHostname(host string) bool {
	return host == "localhost" || strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal")
}

// isNonPublicIP reports whether ip is loopback, private, link-local,
// multicast, or unspecified — a range a tenant endpoint must never
// reach.
func isNonPublicIP(ip net.IP) bool {
	return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified()
}

// parseLegacyIPv4 accepts the inet_aton forms net.ParseIP rejects but
// resolvers still honour: shorthand ("127.1" → 127.0.0.1), one 32-bit
// number ("2130706433"), and octal or hex components. The rightmost part
// fills the low bytes and every part left of it is one byte:
//
//	"127.1"     → 127<<24 | 1
//	"172.16.1"  → 172<<24 | 16<<16 | 1
//
// It returns nil when host is not an entirely numeric IPv4 literal.
func parseLegacyIPv4(host string) net.IP {
	parts := strings.Split(host, ".")
	if len(parts) > 4 {
		return nil
	}
	values := make([]uint64, len(parts))
	for i, part := range parts {
		if part == "" {
			return nil
		}
		base := 10
		switch {
		case strings.HasPrefix(part, "0x") || strings.HasPrefix(part, "0X"):
			base, part = 16, part[2:]
		case len(part) > 1 && strings.HasPrefix(part, "0"):
			base, part = 8, part[1:]
		}
		v, err := strconv.ParseUint(part, base, 32)
		if err != nil {
			return nil
		}
		values[i] = v
	}
	var n uint64
	if len(values) == 1 {
		n = values[0]
	} else {
		lastBits := uint(8 * (5 - len(values)))
		if values[len(values)-1] >= uint64(1)<<lastBits {
			return nil
		}
		for i := 0; i < len(values)-1; i++ {
			if values[i] > 0xff {
				return nil
			}
			n |= values[i] << (8 * uint(3-i))
		}
		n |= values[len(values)-1]
	}
	if n > 0xffffffff {
		return nil
	}
	return net.IPv4(byte(n>>24), byte(n>>16), byte(n>>8), byte(n))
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
	return stampProviderSummary(p.Summary())
}

// stampProviderSummary is the same wire shape built from the list read
// model, which has no sealed key field at all.
func stampProviderSummary(p store.ProviderProfileSummary) openapi.TenantProviderProfileStamp {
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

// providerTarget is the part of a profile the stored key is bound to.
// A named struct keeps the adjacent strings from being transposed at a
// call site.
type providerTarget struct {
	Provider string
	BaseURL  string
	Protocol string
}

// changed reports whether a PUT would point the stored key somewhere
// new. The key is write-only, so a rename of the provider, endpoint, or
// wire protocol must come with a fresh one: otherwise a tenant admin who
// never saw the key could redirect it to a host they control.
func (t providerTarget) changed(existing store.ProviderProfile) bool {
	return existing.Provider != t.Provider || existing.BaseURL != t.BaseURL || existing.Protocol != t.Protocol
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

// providerKey is the key pair a PUT resolves to.
type providerKey struct {
	Enc         []byte
	Fingerprint string
}

// providerKeyFieldError is a client-validation failure on a named
// request field. The handler maps it to a 422; any other error from
// resolveProviderKey is a sealing failure (503).
type providerKeyFieldError struct {
	Field   string
	Message string
}

func (e *providerKeyFieldError) Error() string { return e.Message }

// resolveProviderKey decides the stored key for a PUT, naming each input
// shape instead of relying on switch-case order:
//
//   - an explicit empty key clears a custom endpoint's optional key and
//     is rejected for a hosted provider;
//   - an explicit key is sealed and fingerprinted;
//   - an omitted key keeps the stored pair, but a brand-new hosted
//     profile has nothing to keep and is rejected;
//   - a brand-new custom profile may be stored without a key.
func resolveProviderKey(ctx context.Context, sealer kms.Provider, existing *store.ProviderProfile, provider string, apiKey *string) (providerKey, error) {
	if apiKey != nil && *apiKey == "" {
		if provider != providerKindCustom {
			return providerKey{}, &providerKeyFieldError{Field: "api_key", Message: "api_key is required for this provider"}
		}
		return providerKey{}, nil
	}
	if apiKey != nil {
		value := []byte(*apiKey)
		if len(value) > 4096 {
			return providerKey{}, &providerKeyFieldError{Field: "api_key", Message: "api_key is too long"}
		}
		enc, fingerprint, err := sealProviderKey(ctx, sealer, value)
		if errors.Is(err, kms.ErrTenantEnvelopeInput) {
			return providerKey{}, &providerKeyFieldError{Field: "api_key", Message: "api_key must not start with " + kms.EnvelopePrefix}
		}
		if err != nil {
			return providerKey{}, err
		}
		return providerKey{Enc: enc, Fingerprint: fingerprint}, nil
	}
	if existing != nil {
		return providerKey{Enc: existing.APIKeyEnc, Fingerprint: existing.APIKeyFingerprint}, nil
	}
	if provider != providerKindCustom {
		return providerKey{}, &providerKeyFieldError{Field: "api_key", Message: "api_key is required for this provider"}
	}
	return providerKey{}, nil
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
		out = append(out, stampProviderSummary(profile))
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
	if !validProviderKind(provider) {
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
	if provider == providerKindCustom {
		if protocol == "" {
			protocol = string(openapi.OpenaiCompatible)
		}
		if !validProviderProtocol(protocol) {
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
	target := providerTarget{Provider: provider, BaseURL: baseURL, Protocol: protocol}
	if hasExisting && req.ApiKey == nil && target.changed(existing) {
		writeValidationError(w, tenantconfig.FieldName("api_key"), "api_key is required when changing the provider or endpoint")
		return
	}

	var existingProfile *store.ProviderProfile
	if hasExisting {
		existingProfile = &existing
	}
	key, err := resolveProviderKey(ctx, h.kmsProvider, existingProfile, provider, req.ApiKey)
	if err != nil {
		var fieldErr *providerKeyFieldError
		if errors.As(err, &fieldErr) {
			writeValidationError(w, tenantconfig.FieldName(fieldErr.Field), fieldErr.Message)
			return
		}
		h.logger.Warn("tenant provider encrypt", "tenant", id, "slot", slot, "err", err)
		http.Error(w, "encrypt failed", http.StatusServiceUnavailable)
		return
	}

	profile, err := h.store.UpsertProviderProfile(ctx, store.ProviderProfile{
		TenantID:          id,
		Slot:              slot,
		Provider:          provider,
		Model:             model,
		BaseURL:           baseURL,
		Protocol:          protocol,
		APIKeyEnc:         key.Enc,
		APIKeyFingerprint: key.Fingerprint,
		UpdatedAt:         time.Now().UTC(),
		UpdatedBy:         sessionActor(r),
	})
	if err != nil {
		h.logger.Warn("tenant provider upsert", "tenant", id, "slot", slot, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// The profile and its sealed key are already committed. A failed
	// audit row must not turn that into an error the caller retries —
	// a second PUT is harmless but the key would be re-sealed and
	// re-stamped — so the choice is best-effort, matching secret.update;
	// the log line is the operator's signal. The audit write gets a
	// fresh budget: the upsert may have spent most of the request
	// deadline, and a slow store must not starve the row by itself.
	auditCtx, cancelAudit := context.WithTimeout(context.WithoutCancel(r.Context()), storeQueryTimeout)
	defer cancelAudit()
	if _, err := h.store.RecordAuditEvent(auditCtx, store.AuditEvent{
		Action:   "provider.update",
		Actor:    sessionActor(r),
		TargetID: id,
		Details: store.MarshalDetails(map[string]string{
			"slot": string(slot), "provider": provider, "model": model, "fingerprint": key.Fingerprint,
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
	// The delete is committed; the audit write is best-effort for the
	// same reason as provider.update, with its own budget so the delete
	// cannot consume it.
	auditCtx, cancelAudit := context.WithTimeout(context.WithoutCancel(r.Context()), storeQueryTimeout)
	defer cancelAudit()
	if _, err := h.store.RecordAuditEvent(auditCtx, store.AuditEvent{
		Action:   "provider.delete",
		Actor:    sessionActor(r),
		TargetID: id,
		Details:  store.MarshalDetails(map[string]string{"slot": string(slot)}),
	}); err != nil {
		h.logger.Warn("audit provider.delete", "tenant", id, "err", err)
	}
	w.WriteHeader(http.StatusNoContent)
}

// errTenantProviderKey is the sentinel the submit path surfaces when a
// saved profile exists but its key cannot be decrypted. The submission
// fails rather than silently running without the tenant's provider.
var errTenantProviderKey = errors.New("tenant provider key decrypt failed")

// TenantProviderBundle is what the submit paths hand to the Job
// builder: the public config JSON and the decrypted key. Both ride a
// per-Job Secret; neither is rendered into the Job spec.
type TenantProviderBundle struct {
	ConfigJSON string
	Key        string
}

// TenantReviewProvider resolves the tenant's review profile. An absent
// profile returns a zero bundle (the legacy platform/BYOK path).
func (h *Handler) TenantReviewProvider(ctx context.Context, tenantID string) (TenantProviderBundle, error) {
	if h.store == nil || h.kmsProvider == nil {
		return TenantProviderBundle{}, nil
	}
	profile, err := h.store.GetProviderProfile(ctx, tenantID, store.ProviderSlotReview)
	if err != nil {
		if errors.Is(err, store.ErrUnknownProviderProfile) {
			return TenantProviderBundle{}, nil
		}
		return TenantProviderBundle{}, fmt.Errorf("%w: store read: %v", errTenantProviderKey, err)
	}
	bundle := TenantProviderBundle{}
	config := map[string]string{
		"provider": profile.Provider,
		"model":    profile.Model,
	}
	if profile.BaseURL != "" {
		config["base_url"] = profile.BaseURL
	}
	if profile.Protocol != "" {
		config["protocol"] = profile.Protocol
	}
	raw, err := json.Marshal(config)
	if err != nil {
		return TenantProviderBundle{}, fmt.Errorf("%w: encode config: %v", errTenantProviderKey, err)
	}
	bundle.ConfigJSON = string(raw)
	if len(profile.APIKeyEnc) > 0 {
		plain, err := kms.Open(ctx, h.kmsProvider, profile.APIKeyEnc)
		if err != nil {
			return TenantProviderBundle{}, fmt.Errorf("%w: tenant %s (%s): %v", errTenantProviderKey, tenantID, profile.APIKeyFingerprint, err)
		}
		bundle.Key = string(plain)
	}
	return bundle, nil
}

// resolveReviewCredentials applies the profile-first / BYOK-fallback
// precedence once for every submit surface. A profile key failure is
// returned as-is; callers fail the submission.
func (h *Handler) resolveReviewCredentials(ctx context.Context, tenantID string) (TenantProviderBundle, string, error) {
	bundle, err := h.TenantReviewProvider(ctx, tenantID)
	if err != nil {
		return TenantProviderBundle{}, "", err
	}
	if bundle.ConfigJSON != "" {
		return bundle, "", nil
	}
	key, err := h.TenantOpenRouterKey(ctx, tenantID)
	if err != nil {
		return TenantProviderBundle{}, "", err
	}
	return bundle, key, nil
}

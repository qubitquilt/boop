package webhook

// BOOP-40: the tenant secrets surface. Two endpoints,
// both tenant-admin gated (main.go composes
// RequireSession(RequireTenantRole(RoleAdmin))):
//
//   - GET  /api/tenants/{id}/secrets        → fingerprints + stamps only
//   - PUT  /api/tenants/{id}/secrets/{kind} → encrypt + store, audit secret.update
//
// The wire shape is deliberately its own resource (not a
// config FieldDocument): values must never round-trip
// through the config PATCH surface or its audit diffs
// (BOOP-40 D6). The GET never returns ciphertext; the PUT
// never echoes the value back.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// TenantSecretStamp is the GET / PUT response row: the
// fingerprint (sha256 of the plaintext, first 12 hex) plus
// the rotation stamps. Never the bytes.
type TenantSecretStamp struct {
	Kind        store.SecretKind `json:"kind"`
	Fingerprint string           `json:"fingerprint"`
	RotatedAt   string           `json:"rotated_at"`
	UpdatedBy   string           `json:"updated_by"`
}

// TenantSecretsResponse is the body of
// GET /api/tenants/{id}/secrets.
type TenantSecretsResponse struct {
	Secrets []TenantSecretStamp `json:"secrets"`
}

// TenantSecretPutRequest is the body of PUT
// .../secrets/{kind}.
type TenantSecretPutRequest struct {
	Value string `json:"value"`
}

// secretFingerprint is the short verifiable hash the UI
// renders ("sk-or-v1-…abc123" → sha256[:12]). The full
// value never leaves the KMS + store round trip.
func secretFingerprint(plaintext []byte) string {
	sum := sha256.Sum256(plaintext)
	return "sha256:" + hex.EncodeToString(sum[:])[:12]
}

// TenantSecretsGet handles GET /api/tenants/{id}/secrets
// (BOOP-40 D4). Fingerprints + stamps only.
func (h *Handler) TenantSecretsGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	rows, err := h.store.ListTenantSecrets(ctx, id)
	if err != nil {
		h.logger.Warn("tenant secrets list", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]TenantSecretStamp, 0, len(rows))
	for _, sec := range rows {
		out = append(out, TenantSecretStamp{
			Kind:        sec.Kind,
			Fingerprint: sec.Fingerprint,
			RotatedAt:   sec.RotatedAt.Format(rfc3339NanoUTC),
			UpdatedBy:   sec.UpdatedBy,
		})
	}
	writeJSON(w, http.StatusOK, TenantSecretsResponse{Secrets: out})
}

// TenantSecretPut handles PUT /api/tenants/{id}/secrets/{kind}
// (BOOP-40 D4). Encrypts with the KMS provider, upserts,
// audits `secret.update`, and returns the new fingerprint.
// A KMS failure is a 503 (the write must not land as
// plaintext or not at all with a 2xx).
func (h *Handler) TenantSecretPut(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	kindStr := r.PathValue("kind")
	kind := store.SecretKind(kindStr)
	switch kind {
	case store.SecretOpenRouter:
		// the only kind today
	default:
		writeValidationError(w, "kind", "must be one of: openrouter")
		return
	}
	var req TenantSecretPutRequest
	body, err := readAllBounded(r.Body, 1<<16)
	if err != nil {
		writeParamError(w, "value", err.Error())
		return
	}
	if err := json.Unmarshal(body, &req); err != nil {
		writeParamError(w, "value", "body must be JSON {value}")
		return
	}
	value := []byte(req.Value)
	if len(value) == 0 {
		writeValidationError(w, "value", "value is required")
		return
	}
	if h.kmsProvider == nil {
		http.Error(w, "kms provider not configured", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	enc, err := kms.SealTenant(ctx, h.kmsProvider, value)
	if err != nil {
		if errors.Is(err, kms.ErrTenantEnvelopeInput) {
			writeValidationError(w, "value", "value must not start with "+kms.EnvelopePrefix)
			return
		}
		h.logger.Warn("tenant secret encrypt", "tenant", id, "kind", kind, "err", err)
		http.Error(w, "encrypt failed", http.StatusServiceUnavailable)
		return
	}
	sec, err := h.store.UpsertTenantSecret(ctx, store.TenantSecret{
		TenantID:    id,
		Kind:        kind,
		Enc:         enc,
		Fingerprint: secretFingerprint(value),
		RotatedAt:   time.Now().UTC(),
		UpdatedBy:   sessionActor(r),
	})
	if err != nil {
		h.logger.Warn("tenant secret upsert", "tenant", id, "kind", kind, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// Audit `secret.update` — details carry the kind +
	// fingerprint only, never the value (BOOP-40 D6).
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "secret.update",
		Actor:    sessionActor(r),
		TargetID: id,
		Details:  store.MarshalDetails(map[string]string{"kind": string(kind), "fingerprint": sec.Fingerprint}),
	}); err != nil {
		// The secret is stored; a failed audit row must not
		// make the caller retry the PUT (a second PUT is
		// harmless, but the log line is the operator's signal).
		h.logger.Warn("audit secret.update", "tenant", id, "err", err)
	}
	// Zero the request buffer's copy — belt-and-braces; the
	// Go GC still controls the real lifetime, but the
	// handler never persists the plaintext anywhere.
	for i := range body {
		body[i] = 0
	}
	writeJSON(w, http.StatusOK, TenantSecretStamp{
		Kind:        sec.Kind,
		Fingerprint: sec.Fingerprint,
		RotatedAt:   sec.RotatedAt.Format(rfc3339NanoUTC),
		UpdatedBy:   sec.UpdatedBy,
	})
}

// errTenantSecretDecrypt is the sentinel the BYOK
// submit path surfaces when a stored key exists but the
// KMS round trip fails (BOOP-40 review B1): the submit
// fails closed rather than silently downgrading the Job
// to the platform key while the tenant believes BYOK is
// active.
var errTenantSecretDecrypt = errors.New("tenant BYOK key decrypt failed")

// TenantOpenRouterKey resolves the tenant's stored
// OpenRouter key for the submitJob injection path
// (BOOP-40 D4, review B1). Outcomes:
//
//   - no row stored  → ("", nil): no BYOK intent; the
//     platform key is the honest fallback.
//   - decrypt failure (or an unexpected store error) →
//     ("", err): the caller fails the submission. A
//     silently-downgraded Job would shift tenant spend to
//     the platform key with no tenant-visible signal, so
//     the 5xx (GitHub retries; the on-demand POST surfaces
//     it) beats the downgrade.
func (h *Handler) TenantOpenRouterKey(ctx context.Context, tenantID string) (string, error) {
	if h.store == nil || h.kmsProvider == nil {
		return "", nil
	}
	sec, err := h.store.GetTenantSecret(ctx, tenantID, store.SecretOpenRouter)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenantSecret) {
			return "", nil
		}
		h.logger.Warn("tenant secret get for job", "tenant", tenantID, "err", err)
		return "", fmt.Errorf("%w: store read: %v", errTenantSecretDecrypt, err)
	}
	plain, err := kms.Open(ctx, h.kmsProvider, sec.Enc)
	if err != nil {
		if errors.Is(err, kms.ErrUnknownProvider) {
			h.logger.Error("kms provider unavailable for tenant secret", "tenant", tenantID)
		} else {
			h.logger.Warn("tenant secret decrypt for job", "tenant", tenantID, "err", err)
		}
		return "", fmt.Errorf("%w: tenant %s (fingerprint %s): %v", errTenantSecretDecrypt, tenantID, sec.Fingerprint, err)
	}
	return string(plain), nil
}

package webhook

// BOOP-287: the platform-settings surface.
//
//	GET    /api/admin/settings/flags                          (all flag rows)
//	PUT    /api/admin/settings/flags/{tenantId}/{flagKey}     (upsert, audited)
//	GET    /api/admin/settings/admins                         (platform_admins rows)
//	POST   /api/admin/settings/admins                         (grant, audited)
//	DELETE /api/admin/settings/admins/{sub}                   (revoke, audited)
//	GET    /api/admin/settings/secret-rotation                (read-only fingerprints)
//
// plus the model-mix aggregation next to the other metrics:
//
//	GET    /api/admin/metrics/models?from&to
//
// All platform-admin gated (main.go composition, same as the
// rest of /api/admin/*).

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// decodeJSONRequest bounds + decodes a small JSON body (the
// settings writes are {enabled, rollout_pct}-shaped — a few
// bytes). 4 KiB is generous; a bigger body is a 400.
func decodeJSONRequest(r *http.Request, into any) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, 4096))
	if err != nil {
		return fmt.Errorf("read body: %w", err)
	}
	defer r.Body.Close()
	if len(body) == 0 {
		return fmt.Errorf("empty body")
	}
	if !json.Valid(body) {
		return fmt.Errorf("body is not valid JSON")
	}
	if err := json.Unmarshal(body, into); err != nil {
		return fmt.Errorf("decode body: %w", err)
	}
	return nil
}

// --- feature flags (D1) ------------------------------------

// AdminFlagsResponse is the body of GET /api/admin/settings/flags.
type AdminFlagsResponse struct {
	Flags []store.FeatureFlag `json:"flags"`
}

// AdminFlagsList serves GET /api/admin/settings/flags (BOOP-287e).
func (h *Handler) AdminFlagsList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	flags, err := h.store.ListFeatureFlags(ctx, "")
	if err != nil {
		h.logger.Warn("admin flags list", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, AdminFlagsResponse{Flags: flags})
}

// AdminFlagUpsertRequest is the PUT body: {enabled, rollout_pct}.
type AdminFlagUpsertRequest struct {
	Enabled    bool `json:"enabled"`
	RolloutPct *int `json:"rollout_pct,omitempty"`
}

// AdminFlagUpsert serves PUT /api/admin/settings/flags/{tenantId}/{flagKey}
// (BOOP-287 D1). Upsert + `flag.update` audit row. The next
// Job the tenant submits resolves the new state — no
// receiver restart.
func (h *Handler) AdminFlagUpsert(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("tenantId")
	flagKey := r.PathValue("flagKey")
	if tenantID == "" || flagKey == "" {
		http.Error(w, "missing tenant/flag", http.StatusBadRequest)
		return
	}
	var req AdminFlagUpsertRequest
	if err := decodeJSONRequest(r, &req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	rollout := 100
	if req.RolloutPct != nil {
		rollout = *req.RolloutPct
	}
	if rollout < 0 || rollout > 100 {
		writeListParamError(w, "rollout_pct", "must be between 0 and 100")
		return
	}
	// The flag must be FOR a real tenant — a typo would
	// otherwise write a row nothing resolves.
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if _, err := h.store.GetTenant(ctx, tenantID); err != nil {
		if strings.Contains(err.Error(), store.ErrUnknownTenant.Error()) {
			http.Error(w, "unknown tenant", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin flag upsert tenant lookup", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	flag, err := h.store.UpsertFeatureFlag(ctx, store.FeatureFlag{
		TenantID: tenantID, FlagKey: flagKey, Enabled: req.Enabled, RolloutPct: rollout,
	})
	if err != nil {
		h.logger.Warn("admin flag upsert", "tenant", tenantID, "flag", flagKey, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "flag.update",
		Actor:    sessionActor(r),
		TargetID: tenantID,
		Details: store.MarshalDetails(map[string]any{
			"flag_key": flagKey, "enabled": flag.Enabled, "rollout_pct": flag.RolloutPct, "ip": clientIP(r),
		}),
	}); err != nil {
		h.logger.Warn("admin flag upsert audit", "tenant", tenantID, "err", err)
	}
	writeJSON(w, http.StatusOK, flag)
}

// --- admin management (D2) ----------------------------------

// AdminAdminsResponse is the body of GET /api/admin/settings/admins.
type AdminAdminsResponse struct {
	Admins []store.PlatformAdmin `json:"admins"`
}

// AdminAdminsList serves GET /api/admin/settings/admins (BOOP-287e).
func (h *Handler) AdminAdminsList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	admins, err := h.store.ListPlatformAdmins(ctx)
	if err != nil {
		h.logger.Warn("admin admins list", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, AdminAdminsResponse{Admins: admins})
}

// AdminAdminGrantRequest is the POST body. BOOP-337: nothing
// reads this table for login any more — admission is GitHub org
// ownership — so a row here is a managed list entry, not a
// grant. oidc_sub stays the primary key name (BOOP-287e
// created it) and still accepts a GitHub user id.
type AdminAdminGrantRequest struct {
	OIDCSub     string `json:"oidc_sub,omitempty"`
	Email       string `json:"email,omitempty"`
	DisplayName string `json:"display_name,omitempty"`
}

// AdminAdminGrant serves POST /api/admin/settings/admins
// (BOOP-287 D2). Audited `admin.grant` (target_type
// platform). BOOP-251d's env list stays the tenant-session
// claim stamp (bootstrap override, docs/secrets.md).
func (h *Handler) AdminAdminGrant(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	var req AdminAdminGrantRequest
	if err := decodeJSONRequest(r, &req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if req.OIDCSub == "" && req.Email == "" {
		writeListParamError(w, "email", "an oidc_sub or email is required")
		return
	}
	sub := req.OIDCSub
	if sub == "" {
		// No subject given: keep the row keyed on the email so
		// it stays distinct and addressable. Nothing adopts
		// this key any more (BOOP-337 removed the login
		// lookup), so it is a label, not a pending match.
		sub = "email:" + req.Email
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	admin, err := h.store.UpsertPlatformAdmin(ctx, store.PlatformAdmin{
		OIDCSub:     sub,
		Email:       req.Email,
		DisplayName: req.DisplayName,
		AddedBy:     sessionActor(r),
	})
	if err != nil {
		h.logger.Warn("admin admin grant", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "admin.grant",
		Actor:    sessionActor(r),
		TargetID: sub,
		Details: store.MarshalDetails(map[string]any{
			"email": req.Email, "display_name": req.DisplayName, "ip": clientIP(r),
		}),
	}); err != nil {
		h.logger.Warn("admin admin grant audit", "err", err)
	}
	writeJSON(w, http.StatusOK, admin)
}

// AdminAdminRevoke serves DELETE /api/admin/settings/admins/{sub}
// (BOOP-287 D2). Audited `admin.revoke`. The revoked admin's
// existing boop_admin_session cookie still verifies until
// expiry (24h) or the next receiver restart; the runbook
// documents the rotation cutoff.
func (h *Handler) AdminAdminRevoke(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	sub := r.PathValue("sub")
	if sub == "" {
		http.Error(w, "missing sub", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if err := h.store.DeletePlatformAdmin(ctx, sub); err != nil {
		if strings.Contains(err.Error(), store.ErrUnknownPlatformAdmin.Error()) {
			http.Error(w, "unknown admin", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin admin revoke", "sub", sub, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "admin.revoke",
		Actor:    sessionActor(r),
		TargetID: sub,
		Details:  store.MarshalDetails(map[string]any{"ip": clientIP(r)}),
	}); err != nil {
		h.logger.Warn("admin admin revoke audit", "err", err)
	}
	writeJSON(w, http.StatusOK, map[string]any{"oidc_sub": sub, "revoked": true})
}

// --- model mix (D3) -----------------------------------------

// AdminModelMixResponse is the body of GET
// /api/admin/metrics/models (BOOP-287 D3). Shape mirrors the
// reports' by-model bucket so the DonutChart consumers share
// one shape.
type AdminModelMixResponse struct {
	Bucket  string                      `json:"bucket"`
	From    time.Time                   `json:"from"`
	To      time.Time                   `json:"to"`
	Buckets []store.PlatformModelMixRow `json:"buckets"`
}

// AdminModelMix serves GET /api/admin/metrics/models?from&to
// (BOOP-287 D3). Default window 30d (the reports' cap —
// model-mix over long windows is a heavier aggregate).
func (h *Handler) AdminModelMix(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	now := time.Now().UTC()
	from := now.Add(-30 * 24 * time.Hour)
	to := now
	if s := q.Get("from"); s != "" {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			from = t
		} else {
			writeListParamError(w, "from", "must be RFC3339")
			return
		}
	}
	if s := q.Get("to"); s != "" {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			to = t
		} else {
			writeListParamError(w, "to", "must be RFC3339")
			return
		}
	}
	if to.Before(from) {
		http.Error(w, "to < from", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	rows, err := h.store.PlatformModelMix(ctx, from, to)
	if err != nil {
		h.logger.Warn("admin model mix", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, AdminModelMixResponse{
		Bucket:  "model",
		From:    from,
		To:      to,
		Buckets: rows,
	})
}

// --- secret-rotation status (D8) -----------------------------

// SecretRotationEntry is one platform secret's introspectable
// state. Fingerprint is the SHA-256 prefix of the VALUE (or
// empty when the source is not introspectable — no secret
// bytes ever travel); LastRotated is null when the source
// cannot know (env-stamped values have no birthday) — the
// docs/secrets.md rotation runbook is the operator record.
type SecretRotationEntry struct {
	Name        string `json:"name"`
	Configured  bool   `json:"configured"`
	Fingerprint string `json:"fingerprint,omitempty"`
	// LastRotated is OMITTED when the source cannot know
	// (env-stamped values have no birthday) — the spec
	// keeps the property optional so the response never
	// violates it with a required null (review fix).
	LastRotated *string `json:"last_rotated,omitempty"`
	// Source names where the receiver read the state from
	// (env / kms) so an operator can trust the row's meaning.
	Source string `json:"source"`
	// Deprecated marks a secret kept only for a migration
	// window (BOOP-288 D2): RUNNER_TOKEN gates the rerun
	// endpoint until the /webhook/legacy cutover (BOOP-241e)
	// deletes it, so rotation dashboards can flag it as
	// "stop rotating, retire instead".
	Deprecated bool `json:"deprecated,omitempty"`
}

// AdminSecretRotationResponse is the body of GET
// /api/admin/settings/secret-rotation.
type AdminSecretRotationResponse struct {
	Secrets []SecretRotationEntry `json:"secrets"`
}

// AdminSecretRotation serves GET
// /api/admin/settings/secret-rotation (BOOP-287 D8).
// Read-only; reports what the receiver knows from its env +
// KMS metadata. No secret bytes — fingerprints only.
func (h *Handler) AdminSecretRotation(w http.ResponseWriter, r *http.Request) {
	env := map[string]string{
		"BOOP_SESSION_JWT_SECRET":       os.Getenv("BOOP_SESSION_JWT_SECRET"),
		"BOOP_ADMIN_SESSION_JWT_SECRET": os.Getenv("BOOP_ADMIN_SESSION_JWT_SECRET"),
		"BOOP_JOB_TOKEN_SECRET":         os.Getenv("BOOP_JOB_TOKEN_SECRET"),
		"WEBHOOK_SECRET":                os.Getenv("WEBHOOK_SECRET"),
		"RUNNER_TOKEN":                  os.Getenv("RUNNER_TOKEN"),
	}
	// BOOP-288 D2: RUNNER_TOKEN stays listed while the
	// rerun endpoint still reads it (289e's deprecation
	// window), but it is flagged deprecated so operators
	// retire it instead of rotating it. The deleted
	// BOOP_DASHBOARD_TOKEN row went away with the
	// dashboard itself.
	deprecated := map[string]bool{"RUNNER_TOKEN": true}
	names := []string{
		"BOOP_SESSION_JWT_SECRET",
		"BOOP_ADMIN_SESSION_JWT_SECRET",
		"BOOP_JOB_TOKEN_SECRET",
		"WEBHOOK_SECRET",
		"RUNNER_TOKEN",
	}
	out := make([]SecretRotationEntry, 0, len(names)+1)
	for _, name := range names {
		entry := SecretRotationEntry{Name: name, LastRotated: nil, Source: "env", Deprecated: deprecated[name]}
		if v := env[name]; v != "" {
			entry.Configured = true
			sum := sha256.Sum256([]byte(v))
			entry.Fingerprint = "sha256:" + hex.EncodeToString(sum[:4])
		}
		out = append(out, entry)
	}
	// The KMS envelope keys (per-tenant webhook secrets +
	// client secrets ride the provider; the provider name is
	// the only introspectable state today).
	kmsName := "none"
	if p := h.kmsProvider; p != nil {
		kmsName = p.Name()
	}
	out = append(out, SecretRotationEntry{
		Name:        "KMS_ENVELOPE_KEYS",
		Configured:  kmsName != "" && kmsName != "noop" && kmsName != "none",
		LastRotated: nil,
		Source:      "kms:" + kmsName,
	})
	writeJSON(w, http.StatusOK, AdminSecretRotationResponse{Secrets: out})
}

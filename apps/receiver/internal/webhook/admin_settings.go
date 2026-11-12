package webhook

// BOOP-44: the platform-settings surface.
//
//	GET    /api/admin/settings/flags                          (all flag rows + known keys)
//	PUT    /api/admin/settings/flags/{tenantId}/{flagKey}     (upsert, audited; repo_full_name via body)
//	DELETE /api/admin/settings/flags/{tenantId}/{flagKey}     (delete, audited; repo_full_name via query)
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
	"errors"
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
	// KnownKeys is the runner's flag-key list, generated from
	// src/lib/flags.ts (BOOP-354). The admin UI marks a row whose
	// key is absent — the write stays free-form, this is a
	// warning source only.
	KnownKeys []string `json:"known_keys"`
}

// AdminFlagsList serves GET /api/admin/settings/flags (BOOP-44 +
// BOOP-354). Returns every row — tenant-wide (RepoFullName
// empty) plus repo overrides — with the runner's known keys.
func (h *Handler) AdminFlagsList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	tenantRows, err := h.store.ListFeatureFlags(ctx, "")
	if err != nil {
		h.logger.Warn("admin flags list", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	overrides, err := h.store.ListRepoFeatureFlagOverrides(ctx, "", "")
	if err != nil {
		h.logger.Warn("admin flags list overrides", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	flags := make([]store.FeatureFlag, 0, len(tenantRows)+len(overrides))
	flags = append(flags, tenantRows...)
	flags = append(flags, overrides...)
	writeJSON(w, http.StatusOK, AdminFlagsResponse{Flags: flags, KnownKeys: runnerFeatureFlagKeys})
}

// AdminFlagUpsertRequest is the PUT body: {enabled, rollout_pct}
// plus an optional repo_full_name (owner/name) to write a
// repo-scoped override instead of the tenant-wide row.
type AdminFlagUpsertRequest struct {
	Enabled      bool   `json:"enabled"`
	RolloutPct   *int   `json:"rollout_pct,omitempty"`
	RepoFullName string `json:"repo_full_name,omitempty"`
}

// AdminFlagUpsert serves PUT /api/admin/settings/flags/{tenantId}/{flagKey}
// (BOOP-44 D1; repo scope BOOP-354). Upsert + `flag.update`
// audit row. The next Job the tenant submits resolves the new
// state — no receiver restart. A repo_full_name in the body
// writes a repo override; the repo must belong to the tenant.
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
	repoFullName := strings.TrimSpace(req.RepoFullName)
	repoOwner, repoName := "", ""
	if repoFullName != "" {
		owner, name, ok := strings.Cut(repoFullName, "/")
		if !ok || owner == "" || name == "" {
			writeListParamError(w, "repo_full_name", "must be owner/name")
			return
		}
		repoOwner, repoName = owner, name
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
	// A repo override must name a repo the tenant actually has
	// (BOOP-354 decision 6) — an orphan repo would write a row no
	// run can resolve.
	if repoFullName != "" {
		tr, err := h.store.GetTenantRepo(ctx, tenantID, repoOwner, repoName)
		if err != nil {
			if errors.Is(err, store.ErrUnknownTenantRepo) {
				writeListParamError(w, "repo_full_name", "no such repo for this tenant")
				return
			}
			h.logger.Warn("admin flag upsert repo lookup", "tenant", tenantID, "repo", repoFullName, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
		// Store the canonical spelling from tenant_repos, not the
		// raw request. The resolver rebuilds owner+"/"+repo from
		// the webhook payload and byte-matches this value, so it
		// must be the spelling tenant_repos holds — otherwise a
		// casing divergence makes the override silently never
		// apply (BOOP-354).
		repoFullName = tr.Owner + "/" + tr.Name
	}
	flag, err := h.store.UpsertFeatureFlag(ctx, store.FeatureFlag{
		TenantID: tenantID, RepoFullName: repoFullName, FlagKey: flagKey,
		Enabled: req.Enabled, RolloutPct: rollout,
	})
	if err != nil {
		h.logger.Warn("admin flag upsert", "tenant", tenantID, "repo", repoFullName, "flag", flagKey, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "flag.update",
		Actor:    sessionActor(r),
		TargetID: tenantID,
		Details: store.MarshalDetails(map[string]any{
			"flag_key": flagKey, "repo_full_name": repoFullName,
			"enabled": flag.Enabled, "rollout_pct": flag.RolloutPct, "ip": clientIP(r),
		}),
	}); err != nil {
		h.logger.Warn("admin flag upsert audit", "tenant", tenantID, "err", err)
	}
	writeJSON(w, http.StatusOK, flag)
}

// AdminFlagDelete serves DELETE
// /api/admin/settings/flags/{tenantId}/{flagKey} (BOOP-354).
// The repo travel swap is the `repo_full_name` query param — a
// repo's owner/name contains a slash, so it cannot be a path
// segment. Audited `flag.delete`.
func (h *Handler) AdminFlagDelete(w http.ResponseWriter, r *http.Request) {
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
	repoFullName := strings.TrimSpace(r.URL.Query().Get("repo_full_name"))
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	deleted, err := h.store.DeleteFeatureFlag(ctx, tenantID, repoFullName, flagKey)
	if err != nil {
		if errors.Is(err, store.ErrUnknownFeatureFlag) {
			http.Error(w, "unknown flag", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin flag delete", "tenant", tenantID, "repo", repoFullName, "flag", flagKey, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// Record the deleted row's shape (scope, enabled, rollout) so a
	// mistaken delete on this destructive endpoint can be restored
	// (BOOP-354 review).
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "flag.delete",
		Actor:    sessionActor(r),
		TargetID: tenantID,
		Details: store.MarshalDetails(map[string]any{
			"flag_key": deleted.FlagKey, "repo_full_name": deleted.RepoFullName,
			"enabled": deleted.Enabled, "rollout_pct": deleted.RolloutPct, "ip": clientIP(r),
		}),
	}); err != nil {
		h.logger.Warn("admin flag delete audit", "tenant", tenantID, "err", err)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"tenant_id": tenantID, "flag_key": deleted.FlagKey,
		"repo_full_name": deleted.RepoFullName, "deleted": true,
	})
}

// --- admin management (D2) ----------------------------------

// AdminAdminsResponse is the body of GET /api/admin/settings/admins.
type AdminAdminsResponse struct {
	Admins []store.PlatformAdmin `json:"admins"`
}

// AdminAdminsList serves GET /api/admin/settings/admins (BOOP-44).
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

// AdminAdminGrantRequest is the POST body. BOOP-87: nothing
// reads this table for login any more — admission is GitHub org
// ownership — so a row here is a managed list entry, not a
// grant. oidc_sub stays the primary key name (BOOP-44
// created it) and still accepts a GitHub user id.
type AdminAdminGrantRequest struct {
	OIDCSub     string `json:"oidc_sub,omitempty"`
	Email       string `json:"email,omitempty"`
	DisplayName string `json:"display_name,omitempty"`
}

// AdminAdminGrant serves POST /api/admin/settings/admins
// (BOOP-44 D2). Audited `admin.grant` (target_type
// platform). BOOP-25's env list stays the tenant-session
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
		// this key any more (BOOP-87 removed the login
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
// (BOOP-44 D2). Audited `admin.revoke`. The revoked admin's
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
// /api/admin/metrics/models (BOOP-44 D3). Shape mirrors the
// reports' by-model bucket so the DonutChart consumers share
// one shape.
type AdminModelMixResponse struct {
	Bucket  string                      `json:"bucket"`
	From    time.Time                   `json:"from"`
	To      time.Time                   `json:"to"`
	Buckets []store.PlatformModelMixRow `json:"buckets"`
}

// AdminModelMix serves GET /api/admin/metrics/models?from&to
// (BOOP-44 D3). Default window 30d (the reports' cap —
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
	// window (BOOP-45 D2): RUNNER_TOKEN gates the rerun
	// endpoint until the /webhook/legacy cutover (BOOP-23)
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
// /api/admin/settings/secret-rotation (BOOP-44 D8).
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
	// BOOP-45 D2: RUNNER_TOKEN stays listed while the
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
	kmsConfigured := false
	if p := h.kmsProvider; p != nil {
		kmsName = p.Name()
		kmsConfigured = p.Sealing()
	}
	out = append(out, SecretRotationEntry{
		Name:        "KMS_ENVELOPE_KEYS",
		Configured:  kmsConfigured,
		LastRotated: nil,
		Source:      "kms:" + kmsName,
	})
	writeJSON(w, http.StatusOK, AdminSecretRotationResponse{Secrets: out})
}

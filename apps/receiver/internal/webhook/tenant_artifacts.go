package webhook

// BOOP-274d: the tenant-scoped artifacts surface.
//
// Two endpoints:
//
//   GET /api/tenants/<id>/runs/<runID>/artifacts
//     — list the artifacts for a run, scoped to a
//       tenant the caller is a member of. The
//       receiver-side check is on tenant membership
//       (RBAC middleware); the handler additionally
//       confirms the run row belongs to the tenant
//       so a tenant-A member cannot list tenant-B's
//       run artifacts.
//
//   GET /api/tenants/<id>/runs/<runID>/artifacts/<kind>/download
//     — mint a presigned GET URL for the kind's
//       artifact, scoped to a single (run, kind)
//       row. The TTL is the same 5-minute window
//       the per-Job presign-get endpoint uses
//       (RustFSGetTTLSeconds, default 5 min).
//
// Both endpoints delegate to the existing
// artifacts.go surface (PresignGet for the
// download; ListArtifacts for the list) — the
// only difference is the membership-check
// wrapper that keeps a tenant-A caller from
// peeking at tenant-B's run.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// TenantArtifactsResponse is the body of GET
// /api/tenants/<id>/runs/<runID>/artifacts. The shape
// mirrors the existing store.Artifact struct so the
// dashboard renders the same list it shows on the
// platform /api/runs/{id}/artifacts view.
type TenantArtifactsResponse struct {
	RunID     string           `json:"run_id"`
	Artifacts []store.Artifact `json:"artifacts"`
}

// TenantArtifacts serves
// GET /api/tenants/<id>/runs/<runID>/artifacts
// (BOOP-274d). RBAC: tenant member. The handler
// resolves the run row, verifies its tenant_id matches
// the {id} segment, then delegates to the store's
// ListArtifacts. A run row owned by a different tenant
// is 404 — never 403 — so the caller cannot probe for
// other tenants' run ids.
func (h *Handler) TenantArtifacts(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	runID := r.PathValue("runID")
	if tenantID == "" || runID == "" {
		http.Error(w, "missing tenant or run id", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if err := h.assertRunInTenant(ctx, runID, tenantID); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant artifacts run check", "tenant", tenantID, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	rows, err := h.store.ListArtifacts(ctx, runID)
	if err != nil {
		h.logger.Warn("tenant artifacts list", "tenant", tenantID, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if rows == nil {
		rows = []store.Artifact{}
	}
	writeJSON(w, http.StatusOK, TenantArtifactsResponse{
		RunID:     runID,
		Artifacts: rows,
	})
}

// TenantArtifactsDownload serves
// GET /api/tenants/<id>/runs/<runID>/artifacts/<kind>/download
// (BOOP-274d). RBAC: tenant member. The handler resolves
// the run + kind, confirms the run is in the tenant,
// mints a presigned GET URL on the first matching
// artifact, and returns the URL with a 5-minute TTL.
//
// A request for a kind with no uploaded artifact lands
// 404 — the dashboard's "download" button is hidden on
// empty kinds. The kind validate-and-mint path reuses
// the same shape as the existing PresignGet handler
// (the kind whitelist + safeObjectKey check) so a
// crafted kind name cannot escape the artifact table.
func (h *Handler) TenantArtifactsDownload(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	runID := r.PathValue("runID")
	kind := r.PathValue("kind")
	if tenantID == "" || runID == "" || kind == "" {
		http.Error(w, "missing path params", http.StatusBadRequest)
		return
	}
	if err := validateArtifactKind(kind); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if !h.artifactsClient.Configured() {
		http.Error(w, "artifacts not configured", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if err := h.assertRunInTenant(ctx, runID, tenantID); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant artifacts download run check", "tenant", tenantID, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	rows, err := h.store.ListArtifacts(ctx, runID)
	if err != nil {
		h.logger.Warn("tenant artifacts list", "tenant", tenantID, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	var s3Key string
	for _, a := range rows {
		if a.Kind == kind {
			s3Key = a.S3Key
			break
		}
	}
	if s3Key == "" {
		http.Error(w, fmt.Sprintf("no artifact of kind %q for run %s", kind, runID), http.StatusNotFound)
		return
	}
	ttl := time.Duration(h.cfg.RustFSGetTTLSeconds) * time.Second
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	url, err := h.artifactsClient.PresignGetDownload(r.Context(), s3Key, ttl)
	if err != nil {
		h.logger.Warn("tenant artifacts presign", "tenant", tenantID, "run", runID, "kind", kind, "err", err)
		http.Error(w, "presign failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"url":        url,
		"key":        s3Key,
		"expires_at": time.Now().UTC().Add(ttl).Format(time.RFC3339),
	})
}

// assertRunInTenant is the membership-check helper the
// tenant artifacts endpoints share. Returns nil when
// the run exists and its tenant_id matches the path
// {id}; ErrUnknownRun when the row is missing; a
// wrapped error when the row exists but is owned by a
// different tenant (treated as ErrUnknownRun by the
// caller so a cross-tenant probe gets 404, not 403).
func (h *Handler) assertRunInTenant(ctx context.Context, runID, tenantID string) error {
	if h.store == nil {
		return store.ErrUnknownRun
	}
	run, err := h.store.GetRun(ctx, runID)
	if err != nil {
		return err
	}
	if run.TenantID != tenantID {
		return store.ErrUnknownRun
	}
	return nil
}

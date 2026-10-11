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
	"strconv"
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
// GET /api/tenants/<id>/runs/<runID>/artifacts/{ref}/download.
// RBAC: tenant member. One mux pattern serves two resolvers
// (BOOP-378): a numeric {ref} is an artifact id — the id-keyed
// download that lets two artifacts of the same kind download
// different bytes — and anything else is a kind, the original
// BOOP-274d route the summary tab still uses (marked deprecated
// in openapi.yaml). The dispatch is unambiguous because no
// whitelisted kind is numeric and ids are positive integers; a
// numeric ref that names no artifact in this run 404s exactly
// like an unknown kind.
func (h *Handler) TenantArtifactsDownload(w http.ResponseWriter, r *http.Request) {
	ref := r.PathValue("ref")
	if id, err := strconv.ParseInt(ref, 10, 64); err == nil && id > 0 {
		h.tenantArtifactDownloadByID(w, r, id)
		return
	}
	h.tenantArtifactDownloadByKind(w, r, ref)
}

// tenantArtifactDownloadByID resolves one artifact row by id,
// re-asserts tenancy twice — the path run belongs to the path
// tenant (assertRunInTenant), and the artifact belongs to the
// path run — then presigns that artifact's own s3_key. A
// fabricated artifact id pointing at another tenant's run reads
// as unknown, never 403, matching the surface's cross-tenant
// shape.
func (h *Handler) tenantArtifactDownloadByID(w http.ResponseWriter, r *http.Request, artifactID int64) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	runID := r.PathValue("runID")
	if tenantID == "" || runID == "" {
		http.Error(w, "missing path params", http.StatusBadRequest)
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
		h.logger.Warn("tenant artifact download run check", "tenant", tenantID, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	art, err := h.store.GetArtifact(ctx, artifactID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownArtifact) {
			http.Error(w, "artifact not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant artifact download lookup", "tenant", tenantID, "run", runID, "artifact", artifactID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if art.RunID != runID {
		// The artifact exists but belongs to a different run —
		// indistinguishable from absent to the caller, which is
		// the point.
		http.Error(w, "artifact not found", http.StatusNotFound)
		return
	}
	h.presignArtifactDownload(w, r, tenantID, runID, art.S3Key, "artifact", artifactID)
}

// tenantArtifactDownloadByKind is the original BOOP-274d route's
// body: the FIRST artifact matching the kind is presigned. Kept
// for the summary tab's kind lookup; the multi-artifact-per-kind
// limitation it carries is why the id-keyed resolver exists.
func (h *Handler) tenantArtifactDownloadByKind(w http.ResponseWriter, r *http.Request, kind string) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	runID := r.PathValue("runID")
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
	h.presignArtifactDownload(w, r, tenantID, runID, s3Key, "kind", kind)
}

// presignArtifactDownload is the shared tail of both resolvers:
// mint the presigned GET (5-minute TTL default) and render the
// wire shape both routes answer with.
func (h *Handler) presignArtifactDownload(w http.ResponseWriter, r *http.Request, tenantID, runID, s3Key, refKind string, ref any) {
	ttl := time.Duration(h.cfg.RustFSGetTTLSeconds) * time.Second
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	url, err := h.artifactsClient.PresignGetDownload(r.Context(), s3Key, ttl)
	if err != nil {
		h.logger.Warn("tenant artifacts presign", "tenant", tenantID, "run", runID, refKind, ref, "err", err)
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

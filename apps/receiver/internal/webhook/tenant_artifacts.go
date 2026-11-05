package webhook

import (
	"context"
	"net/http"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// TenantArtifacts denies the removed tenant artifact surface, including all
// download and presign aliases. Raw artifacts are platform-admin only. This
// handler never reads the store or mints URLs, even for a tenant administrator.
func (h *Handler) TenantArtifacts(w http.ResponseWriter, r *http.Request) {
	http.NotFound(w, r)
}

// assertRunInTenant scopes member-facing run reads. Missing runs and runs owned
// by another tenant share ErrUnknownRun, so callers cannot probe other tenants.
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

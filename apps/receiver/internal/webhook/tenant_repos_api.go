package webhook

// BOOP-41: the tenant-scoped repo management surface
// (admin role; main.go composes
// RequireSession(RequireTenantRole(RoleAdmin))):
//
//   - GET    /api/tenants/{id}/repos                     → rows + onboarding state
//   - POST   /api/tenants/{id}/repos                     → onboard (the admin core, reused)
//   - POST   /api/tenants/{id}/repos/{owner}/{name}/resync → re-run the sync step
//   - DELETE /api/tenants/{id}/repos/{owner}/{name}      → remove from the allowlist
//
// The POST paths deliberately do not fork the onboarding
// core: h.OnboardTenantRepo (BOOP-14's controller) is
// idempotent and owns the PVC/Lease/init-Job dance.
// DELETE is a row removal + audit row; the PVC/Lease
// cleanup stays with the offboard/cleanup path (BOOP-43
// D2) — the API path never does an inline destructive k8s
// delete (BOOP-41 D1).

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// repoStaleAfter is the "stale" derivation threshold
// (BOOP-41 D1): a `ready` repo whose last successful sync
// is older than this renders stale in the UI. Documented
// here because the store keeps the raw state machine only.
const repoStaleAfter = 7 * 24 * time.Hour

// TenantRepo is the member-facing projection of one
// tenant_repos row (BOOP-41 D1). `stale` is derived, not
// stored: a ready row older than repoStaleAfter shows
// stale so the resync button has a reason.
type TenantRepoEntry struct {
	Owner           string `json:"owner"`
	Name            string `json:"name"`
	DefaultBranch   string `json:"default_branch"`
	LFSEnabled      bool   `json:"lfs_enabled"`
	OnboardingState string `json:"onboarding_state"`
	LastSyncedAt    string `json:"last_synced_at,omitempty"`
	LastSyncedSHA   string `json:"last_synced_sha,omitempty"`
}

// TenantReposResponse is the body of
// GET /api/tenants/{id}/repos.
type TenantReposResponse struct {
	Repos []TenantRepoEntry `json:"repos"`
}

// (OnboardTenantRepoRequest / OnboardTenantRepoResponse are
// shared with the admin endpoint — declared in
// onboarding.go and reused verbatim here so the tenant-
// scoped POST stays wire-compatible.)

// projectTenantRepo maps a store row onto the wire shape,
// deriving `stale` for ready rows whose sync is old.
func projectTenantRepo(r store.TenantRepo) TenantRepoEntry {
	state := string(r.OnboardingState)
	if r.OnboardingState == store.OnboardingReady &&
		r.LastSyncedAt != nil && time.Since(*r.LastSyncedAt) > repoStaleAfter {
		state = string(store.OnboardingStale)
	}
	entry := TenantRepoEntry{
		Owner:           r.Owner,
		Name:            r.Name,
		DefaultBranch:   r.DefaultBranch,
		LFSEnabled:      r.LFSEnabled,
		OnboardingState: state,
		LastSyncedSHA:   r.LastSyncedSHA,
	}
	if r.LastSyncedAt != nil {
		entry.LastSyncedAt = r.LastSyncedAt.Format(rfc3339NanoUTC)
	}
	return entry
}

// TenantReposGet handles GET /api/tenants/{id}/repos.
func (h *Handler) TenantReposGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	rows, err := h.store.ListTenantRepos(ctx, id)
	if err != nil {
		h.logger.Warn("tenant repos list", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]TenantRepoEntry, 0, len(rows))
	for _, row := range rows {
		out = append(out, projectTenantRepo(row))
	}
	writeJSON(w, http.StatusOK, TenantReposResponse{Repos: out})
}

// TenantRepoAdd handles POST /api/tenants/{id}/repos —
// the same onboarding core the platform-admin endpoint
// uses, tenant-scoped (BOOP-41 D1). Audited as
// `repo.add`.
func (h *Handler) TenantRepoAdd(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	var body OnboardTenantRepoRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if body.Owner == "" || body.Name == "" {
		writeParamError(w, "owner", "owner and name are required")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	// BOOP-394: an empty branch lets OnboardTenantRepo's
	// resolveOnboardingBranch chain fetch the default branch from
	// GitHub (and fall back to the row, then main when it cannot).
	row, err := h.OnboardTenantRepo(ctx, id, body.Owner, body.Name, "")
	if err != nil {
		h.logger.Warn("tenant repo onboard", "tenant", id, "owner", body.Owner, "name", body.Name, "err", err)
		http.Error(w, "onboard failed", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "repo.add",
		Actor:    sessionActor(r),
		TargetID: id,
		Details:  store.MarshalDetails(map[string]string{"owner": body.Owner, "name": body.Name}),
	}); err != nil {
		h.logger.Warn("audit repo.add", "tenant", id, "err", err)
	}
	writeJSON(w, http.StatusAccepted, OnboardTenantRepoResponse{
		TenantID:        row.TenantID,
		Owner:           row.Owner,
		Name:            row.Name,
		PVCName:         row.PVCName,
		LeaseName:       row.LeaseName,
		OnboardingState: string(row.OnboardingState),
	})
}

// TenantRepoResync handles POST .../repos/{owner}/{name}/resync —
// re-runs the onboarding core (idempotent: the PVC/Lease
// upserts tolerate re-runs and the init Job re-clones).
// Audited as `repo.resync`.
func (h *Handler) TenantRepoResync(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	owner := r.PathValue("owner")
	name := r.PathValue("name")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if _, err := h.store.GetTenantRepo(ctx, id, owner, name); err != nil {
		if errors.Is(err, store.ErrUnknownTenantRepo) {
			http.Error(w, "unknown repo", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant repo resync lookup", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// BOOP-394: an empty branch lets OnboardTenantRepo's
	// resolveOnboardingBranch chain resolve — a successful GitHub
	// fetch writes the fresh resolution; a failed one leaves the
	// row's branch to the store's empty-means-no-change guard.
	row, err := h.OnboardTenantRepo(ctx, id, owner, name, "")
	if err != nil {
		h.logger.Warn("tenant repo resync", "tenant", id, "owner", owner, "name", name, "err", err)
		http.Error(w, "resync failed", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "repo.resync",
		Actor:    sessionActor(r),
		TargetID: id,
		Details:  store.MarshalDetails(map[string]string{"owner": owner, "name": name}),
	}); err != nil {
		h.logger.Warn("audit repo.resync", "tenant", id, "err", err)
	}
	writeJSON(w, http.StatusOK, projectTenantRepo(row))
}

// TenantRepoRemove handles DELETE .../repos/{owner}/{name} —
// removes the allowlist row and audits `repo.remove`. The
// PVC/Lease cleanup is the cleanup path's job; the API
// stays non-destructive to cluster state.
func (h *Handler) TenantRepoRemove(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	owner := r.PathValue("owner")
	name := r.PathValue("name")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	// RemoveTenantRepo is a no-op on a missing row (the
	// controller races it); the members screen's DELETE
	// button deserves the honest 404, so check first.
	if _, err := h.store.GetTenantRepo(ctx, id, owner, name); err != nil {
		if errors.Is(err, store.ErrUnknownTenantRepo) {
			http.Error(w, "unknown repo", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant repo remove lookup", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if err := h.store.RemoveTenantRepo(ctx, id, owner, name); err != nil {
		h.logger.Warn("tenant repo remove", "tenant", id, "owner", owner, "name", name, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "repo.remove",
		Actor:    sessionActor(r),
		TargetID: id,
		Details:  store.MarshalDetails(map[string]string{"owner": owner, "name": name}),
	}); err != nil {
		h.logger.Warn("audit repo.remove", "tenant", id, "err", err)
	}
	w.WriteHeader(http.StatusNoContent)
}

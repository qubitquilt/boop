package webhook

// BOOP-548 (#1058): read-only runner profile registry endpoints for
// the admin console (`GET /api/admin/profiles`) and the tenant console
// (`GET /api/tenants/{id}/profiles`).
//
// Profiles are platform configuration stored in the `profiles` table
// (BOOP-538, BOOP-565, ADR-WORKFLOW-B-03). Both surfaces read the same
// store rows and project them onto the API-owned response shape with a
// non-nil `enabled_tools` slice (`[]`, never `null`).

import (
	"context"
	"net/http"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// RunnerProfileResponse is the wire shape of one runner profile.
type RunnerProfileResponse struct {
	Name               string            `json:"name"`
	Engine             string            `json:"engine"`
	TokenPermissions   map[string]string `json:"token_permissions"`
	RepositoryScope    string            `json:"repository_scope"`
	EnabledTools       []string          `json:"enabled_tools"`
	JobDeadlineSeconds int               `json:"job_deadline_seconds"`
	ResourceClass      string            `json:"resource_class"`
}

// ProfilesResponse is the body of GET /api/admin/profiles and
// GET /api/tenants/{id}/profiles.
type ProfilesResponse struct {
	Profiles []RunnerProfileResponse `json:"profiles"`
}

func newRunnerProfileResponse(p store.Profile) RunnerProfileResponse {
	tools := p.EnabledTools
	if tools == nil {
		tools = []string{}
	}
	perms := p.TokenPermissions
	if perms == nil {
		perms = map[string]string{}
	}
	return RunnerProfileResponse{
		Name:               p.Name,
		Engine:             p.Engine,
		TokenPermissions:   perms,
		RepositoryScope:    p.RepositoryScope,
		EnabledTools:       tools,
		JobDeadlineSeconds: p.JobDeadlineSeconds,
		ResourceClass:      p.ResourceClass,
	}
}

func (h *Handler) listProfiles(w http.ResponseWriter, r *http.Request, logContext string) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	rows, err := h.store.ListProfiles(ctx)
	if err != nil {
		h.logger.Warn(logContext, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]RunnerProfileResponse, 0, len(rows))
	for _, p := range rows {
		out = append(out, newRunnerProfileResponse(p))
	}
	writeJSON(w, http.StatusOK, ProfilesResponse{Profiles: out})
}

// AdminListProfiles handles GET /api/admin/profiles (platform-admin gated).
func (h *Handler) AdminListProfiles(w http.ResponseWriter, r *http.Request) {
	h.listProfiles(w, r, "admin list profiles")
}

// TenantListProfiles handles GET /api/tenants/{id}/profiles (member gated).
func (h *Handler) TenantListProfiles(w http.ResponseWriter, r *http.Request) {
	h.listProfiles(w, r, "tenant list profiles")
}

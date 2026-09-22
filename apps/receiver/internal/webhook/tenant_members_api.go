package webhook

// BOOP-284: the tenant member management surface (admin
// role; main.go composes RequireSession(RequireTenantRole(
// store.RoleAdmin))):
//
//   - GET    /api/tenants/{id}/members               → rows + profile
//   - POST   /api/tenants/{id}/members {login}       → invite (resolve + upsert member)
//   - PATCH  /api/tenants/{id}/members/{userID} {role} → role change
//   - DELETE /api/tenants/{id}/members/{userID}      → remove
//
// The last-admin guard is store-enforced
// (store.SetTenantMemberRole / store.RemoveTenantMember
// count the surviving admins and fail closed with
// store.ErrLastAdmin → 409); the UI mirrors it.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/google/go-github/v68/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// TenantMember is the member-facing projection of one
// tenant_memberships row (BOOP-284 D2): profile + role +
// stamps.
type TenantMember struct {
	UserID     int64  `json:"user_id"`
	Login      string `json:"login"`
	AvatarURL  string `json:"avatar_url,omitempty"`
	Role       string `json:"role"`
	CreatedAt  string `json:"created_at"`
	LastSeenAt string `json:"last_seen_at,omitempty"`
}

// TenantMembersResponse is the body of
// GET /api/tenants/{id}/members.
type TenantMembersResponse struct {
	Members []TenantMember `json:"members"`
}

// MemberInviteRequest is the invite body.
type MemberInviteRequest struct {
	Login string `json:"login"`
}

// MemberRoleRequest is the role-change body.
type MemberRoleRequest struct {
	Role string `json:"role"`
}

// projectMembership maps a store row onto the wire shape.
func projectMembership(m store.Membership) TenantMember {
	out := TenantMember{
		UserID:    m.UserID,
		Login:     m.GitHubLogin,
		AvatarURL: m.AvatarURL,
		Role:      string(m.Role),
		CreatedAt: m.CreatedAt.Format(rfc3339NanoUTC),
	}
	if m.LastSeenAt != nil {
		out.LastSeenAt = m.LastSeenAt.Format(rfc3339NanoUTC)
	}
	return out
}

// TenantMembersGet handles GET /api/tenants/{id}/members.
func (h *Handler) TenantMembersGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	rows, err := h.store.ListTenantMembers(ctx, id)
	if err != nil {
		h.logger.Warn("tenant members list", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]TenantMember, 0, len(rows))
	for _, m := range rows {
		out = append(out, projectMembership(m))
	}
	writeJSON(w, http.StatusOK, TenantMembersResponse{Members: out})
}

// TenantMemberInvite handles POST /api/tenants/{id}/members
// (BOOP-284 D2). Resolves the GitHub login through the
// tenant's App installation, upserts the membership as
// `member`, audits `member.invite`. An unknown login is a
// 400 with the field named.
func (h *Handler) TenantMemberInvite(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	var body MemberInviteRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if body.Login == "" {
		writeParamError(w, "login", "login is required")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout*2)
	defer cancel()
	tenant, err := h.store.GetTenant(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenant) {
			http.Error(w, "unknown tenant", http.StatusNotFound)
			return
		}
		h.logger.Warn("member invite tenant load", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if tenant.GitHubAppID == nil || *tenant.GitHubAppID <= 0 {
		http.Error(w, "tenant has no GitHub App installation to resolve the login with", http.StatusServiceUnavailable)
		return
	}
	client := h.ghClient.ClientFor(*tenant.GitHubAppID)
	user, err := client.FetchUserByLogin(ctx, body.Login)
	if err != nil {
		// Review F2: "GitHub says no such user" (404) is the
		// admin's typo → 400. Every other failure (rate
		// limit, token mint, outage) is receiver/GitHub
		// fault and answers a retryable 5xx — answering 400
		// there would tell an admin a real user does not
		// exist exactly when a retry would succeed.
		if st, ok := githubErrorStatus(err); ok && st == http.StatusNotFound {
			writeParamError(w, "login", "unknown GitHub login")
			return
		}
		h.logger.Warn("member invite lookup", "tenant", id, "login", body.Login, "err", err)
		http.Error(w, "github lookup failed", http.StatusBadGateway)
		return
	}
	if user == nil || user.ID == 0 {
		h.logger.Warn("member invite lookup empty profile", "tenant", id, "login", body.Login)
		writeParamError(w, "login", "unknown GitHub login")
		return
	}
	m, err := h.store.UpsertMembership(ctx, store.Membership{
		TenantID:    id,
		UserID:      user.ID,
		Role:        store.RoleMember,
		GitHubLogin: user.Login,
		AvatarURL:   user.AvatarURL,
	})
	if err != nil {
		h.logger.Warn("member invite upsert", "tenant", id, "login", body.Login, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "member.invite",
		Actor:    sessionActor(r),
		TargetID: id,
		Details:  store.MarshalDetails(map[string]any{"login": user.Login, "user_id": user.ID}),
	}); err != nil {
		h.logger.Warn("audit member.invite", "tenant", id, "err", err)
	}
	writeJSON(w, http.StatusCreated, projectMembership(m))
}

// parseUserIDPath parses the {userID} path segment.
func parseUserIDPath(r *http.Request) (int64, bool) {
	uid, err := strconv.ParseInt(r.PathValue("userID"), 10, 64)
	if err != nil || uid == 0 {
		return 0, false
	}
	return uid, true
}

// githubErrorStatus unwraps a go-github ErrorResponse's
// HTTP status from a FetchUserByLogin error chain (review
// F2). ok=false means the error is not a structured
// GitHub response (an outage/timeout) — the caller maps
// those to a 5xx.
func githubErrorStatus(err error) (int, bool) {
	var ghErr *github.ErrorResponse
	if errors.As(err, &ghErr) && ghErr.Response != nil {
		return ghErr.Response.StatusCode, true
	}
	return 0, false
}

// TenantMemberRole handles PATCH .../members/{userID}
// (BOOP-284 D2). The last-admin demotion guard is the
// store's; this maps store.ErrLastAdmin to 409. Audited as
// `member.role_update`.
func (h *Handler) TenantMemberRole(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	uid, ok := parseUserIDPath(r)
	if !ok {
		http.Error(w, "bad user id", http.StatusBadRequest)
		return
	}
	var body MemberRoleRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	role := store.Role(body.Role)
	if role != store.RoleAdmin && role != store.RoleMember {
		writeValidationError(w, "role", "must be one of: admin, member")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	m, err := h.store.SetTenantMemberRole(ctx, id, uid, role)
	switch {
	case errors.Is(err, store.ErrUnknownMembership):
		http.Error(w, "unknown member", http.StatusNotFound)
		return
	case errors.Is(err, store.ErrLastAdmin):
		http.Error(w, "cannot demote the last admin", http.StatusConflict)
		return
	case err != nil:
		h.logger.Warn("member role update", "tenant", id, "user", uid, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "member.role_update",
		Actor:    sessionActor(r),
		TargetID: id,
		Details:  store.MarshalDetails(map[string]any{"user_id": uid, "role": string(role)}),
	}); err != nil {
		h.logger.Warn("audit member.role_update", "tenant", id, "err", err)
	}
	writeJSON(w, http.StatusOK, projectMembership(m))
}

// TenantMemberRemove handles DELETE .../members/{userID}
// (BOOP-284 D2). Last-admin removal is blocked store-side
// (409). Audited as `member.remove`.
func (h *Handler) TenantMemberRemove(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	uid, ok := parseUserIDPath(r)
	if !ok {
		http.Error(w, "bad user id", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	// Read first so the audit row can name the login even
	// after the delete (and unknown members 404 honestly).
	m, err := h.store.GetMembership(ctx, id, uid)
	if err != nil {
		if errors.Is(err, store.ErrUnknownMembership) {
			http.Error(w, "unknown member", http.StatusNotFound)
			return
		}
		h.logger.Warn("member remove lookup", "tenant", id, "user", uid, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if err := h.store.RemoveTenantMember(ctx, id, uid); err != nil {
		switch {
		case errors.Is(err, store.ErrLastAdmin):
			http.Error(w, "cannot remove the last admin", http.StatusConflict)
		case errors.Is(err, store.ErrUnknownMembership):
			http.Error(w, "unknown member", http.StatusNotFound)
		default:
			h.logger.Warn("member remove", "tenant", id, "user", uid, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
		}
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "member.remove",
		Actor:    sessionActor(r),
		TargetID: id,
		Details:  store.MarshalDetails(map[string]any{"user_id": uid, "login": m.GitHubLogin}),
	}); err != nil {
		h.logger.Warn("audit member.remove", "tenant", id, "err", err)
	}
	w.WriteHeader(http.StatusNoContent)
}

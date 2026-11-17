package webhook

// The tenant's themes (BOOP-553).
//
// A theme is a product area. The tenant writes one, or the foreman
// proposes one and the tenant confirms it (or renames it and
// confirms). The console's "Needs confirmation" band is the proposals.
//
// The handlers are tenant-admin gated, like the other tenant settings
// surfaces: a theme is the tenant's own taxonomy, and the taxonomy is
// the tenant's to shape.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// themeOpenAPI renders a theme for the wire.
func themeOpenAPI(theme store.Theme) openapi.Theme {
	out := openapi.Theme{
		Id:         theme.ID,
		Title:      theme.Title,
		State:      openapi.ThemeState(theme.State),
		EntryCount: theme.EntryCount,
		CreatedAt:  theme.CreatedAt,
		UpdatedAt:  theme.UpdatedAt,
	}
	if theme.Description != "" {
		description := theme.Description
		out.Description = &description
	}
	if theme.GoalID != "" {
		goalID := theme.GoalID
		out.GoalId = &goalID
	}
	return out
}

// TenantThemesGet handles GET /api/tenants/{id}/themes.
func (h *Handler) TenantThemesGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	themes, err := h.store.ListThemes(ctx, id)
	if err != nil {
		h.logger.Warn("tenant themes list", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]openapi.Theme, 0, len(themes))
	for _, theme := range themes {
		out = append(out, themeOpenAPI(theme))
	}
	writeJSON(w, http.StatusOK, openapi.TenantThemesResponse{Themes: out})
}

// TenantThemeCreate handles POST /api/tenants/{id}/themes.
//
// The theme the tenant wrote is confirmed on creation: the tenant is
// the authority on their own product areas.
func (h *Handler) TenantThemeCreate(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	var req openapi.TenantThemeCreateRequest
	body, err := readAllBounded(r.Body, 1<<16)
	if err != nil {
		writeParamError(w, "body", err.Error())
		return
	}
	if err := json.Unmarshal(body, &req); err != nil {
		writeParamError(w, "body", "invalid json")
		return
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		writeValidationError(w, "title", "is required")
		return
	}
	description := ""
	if req.Description != nil {
		description = strings.TrimSpace(*req.Description)
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	theme, err := h.store.CreateTheme(ctx, store.Theme{
		TenantID:    id,
		Title:       title,
		Description: description,
	})
	if err != nil {
		h.logger.Warn("tenant theme create", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusCreated, themeOpenAPI(theme))
}

// TenantThemeRename handles PATCH /api/tenants/{id}/themes/{themeId}.
//
// The work already grouped under the theme keeps the name it was
// grouped under; the rename moves the theme's name and nothing else.
func (h *Handler) TenantThemeRename(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	themeID := r.PathValue("themeId")
	var req openapi.TenantThemeRenameRequest
	body, err := readAllBounded(r.Body, 1<<16)
	if err != nil {
		writeParamError(w, "body", err.Error())
		return
	}
	if err := json.Unmarshal(body, &req); err != nil {
		writeParamError(w, "body", "invalid json")
		return
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		writeValidationError(w, "title", "is required")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	theme, err := h.store.RenameTheme(ctx, id, themeID, title)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTheme) {
			http.Error(w, "theme not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant theme rename", "tenant", id, "theme", themeID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, themeOpenAPI(theme))
}

// TenantThemeConfirm handles POST /api/tenants/{id}/themes/{themeId}/confirm.
//
// A title with it renames the theme on the way in, which is the
// "rename and confirm" the console's band offers. The body is
// optional: a confirmation without a body keeps the proposed name.
func (h *Handler) TenantThemeConfirm(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	themeID := r.PathValue("themeId")
	title := ""
	if body, err := readAllBounded(r.Body, 1<<16); err == nil && len(body) > 0 {
		var req openapi.TenantThemeConfirmRequest
		if err := json.Unmarshal(body, &req); err != nil {
			writeParamError(w, "body", "invalid json")
			return
		}
		if req.Title != nil {
			title = strings.TrimSpace(*req.Title)
			if title == "" {
				writeValidationError(w, "title", "is required")
				return
			}
		}
	} else if err != nil {
		writeParamError(w, "body", err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	theme, err := h.store.ConfirmTheme(ctx, id, themeID, title)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTheme) {
			http.Error(w, "theme not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant theme confirm", "tenant", id, "theme", themeID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, themeOpenAPI(theme))
}

// TenantThemeArchive handles POST /api/tenants/{id}/themes/{themeId}/archive.
func (h *Handler) TenantThemeArchive(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	themeID := r.PathValue("themeId")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	theme, err := h.store.ArchiveTheme(ctx, id, themeID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTheme) {
			http.Error(w, "theme not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant theme archive", "tenant", id, "theme", themeID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, themeOpenAPI(theme))
}

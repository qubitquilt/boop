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
	"fmt"
	"net/http"
	"strings"
	"unicode/utf8"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// The text limits the OpenAPI schema puts on a theme.
//
// The schema is the contract: apps/api/openapi.yaml caps a title at
// 120 characters and a description at 200. The handler enforces the
// same numbers, so the server never stores a request that breaks the
// schema it publishes. The schema test reads the file and checks
// these two numbers against it.
const (
	themeTitleMaxLength       = 120
	themeDescriptionMaxLength = 200
)

// validateThemeTitle checks a theme's name against the schema.
//
// The length is counted in characters, not bytes, because the schema
// counts characters too.
func validateThemeTitle(title string) error {
	if title == "" {
		return errors.New("is required")
	}
	if utf8.RuneCountInString(title) > themeTitleMaxLength {
		return fmt.Errorf("must be at most %d characters", themeTitleMaxLength)
	}
	return nil
}

// validateThemeDescription checks a theme's description against the
// schema.
//
// An empty description is fine: it is optional.
func validateThemeDescription(description string) error {
	if utf8.RuneCountInString(description) > themeDescriptionMaxLength {
		return fmt.Errorf("must be at most %d characters", themeDescriptionMaxLength)
	}
	return nil
}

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
	if err := validateThemeTitle(title); err != nil {
		writeValidationError(w, "title", err.Error())
		return
	}
	description := ""
	if req.Description != nil {
		description = strings.TrimSpace(*req.Description)
	}
	if err := validateThemeDescription(description); err != nil {
		writeValidationError(w, "description", err.Error())
		return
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
	if err := validateThemeTitle(title); err != nil {
		writeValidationError(w, "title", err.Error())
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
//
// Only a proposal can be confirmed. A theme that is already confirmed,
// or one the tenant archived, is refused with 409: the transition
// moves a proposal into the confirmed list, it does not bring a
// retired product area back.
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
			if err := validateThemeTitle(title); err != nil {
				writeValidationError(w, "title", err.Error())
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
		if errors.Is(err, store.ErrThemeNotProposed) {
			http.Error(w, "theme is not proposed", http.StatusConflict)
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

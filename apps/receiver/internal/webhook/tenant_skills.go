package webhook

// BOOP-282: the two settings-screen read helpers the
// config screens need over the API:
//
//   - GET /api/skills — the 28-skill review catalog
//     (session gated, no tenant scope). The ids come from
//     the same generated slice the Job builder mounts into
//     the runner ConfigMap (skillvolumes_gen.go), so the
//     UI's toggles and the runner's mounts can never
//     disagree.
//   - POST /api/tenants/{id}/models/test — probe one
//     OpenRouter model id against OpenRouter's public
//     models list. The browser never holds the key: the
//     receiver's platform-level BOOP_OPENROUTER_API_KEY
//     (cfg.OpenRouterAPIKey) authenticates the probe.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// skillCatalog derives the review-skill catalog from the
// generated ConfigMap items. Keys look like
// `skill-boop-review-<id>`; `_contract` is the shared
// fragment the runner's index excludes, so skip it here
// too.
func skillCatalog() []SkillEntry {
	out := make([]SkillEntry, 0, len(boopReviewSkillItems))
	seen := map[string]bool{}
	for _, item := range boopReviewSkillItems {
		const prefix = "skill-boop-review-"
		if !strings.HasPrefix(item.Key, prefix) {
			continue
		}
		id := strings.TrimPrefix(item.Key, prefix)
		if id == "" || id == "contract" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, SkillEntry{ID: id, Title: skillTitle(id)})
	}
	return out
}

// skillTitle humanizes the skill id for the settings UI
// ("silent-fallbacks" → "Silent Fallbacks").
func skillTitle(id string) string {
	words := strings.Split(id, "-")
	for i, w := range words {
		if w == "" {
			continue
		}
		words[i] = strings.ToUpper(w[:1]) + w[1:]
	}
	return strings.Join(words, " ")
}

// SkillEntry is one row of GET /api/skills.
type SkillEntry struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// SkillsResponse is the body of GET /api/skills.
type SkillsResponse struct {
	Skills []SkillEntry `json:"skills"`
}

// TenantSkills handles GET /api/skills (BOOP-282 D4).
// Session-gated only — the catalog is platform-wide, no
// tenant scope. main.go wraps it in RequireSession.
func (h *Handler) TenantSkills(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, SkillsResponse{Skills: skillCatalog()})
}

// ModelTestRequest is the body of POST .../models/test.
type ModelTestRequest struct {
	Model string `json:"model"`
}

// ModelTestResponse is the metadata echo for a known
// model (BOOP-282 D3): the fields the models screen
// renders beside the dropdown.
type ModelTestResponse struct {
	ID                       string  `json:"id"`
	Name                     string  `json:"name"`
	ContextLength            int64   `json:"context_length"`
	PromptCostUSDPerMTok     float64 `json:"prompt_cost_usd_per_mtok"`
	CompletionCostUSDPerMTok float64 `json:"completion_cost_usd_per_mtok"`
}

// writeParamError is the {field, message} 400 the
// param-error convention names (same shape the tenant runs
// list uses for bad query params).
func writeParamError(w http.ResponseWriter, field, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusBadRequest)
	_ = json.NewEncoder(w).Encode(map[string]string{
		"field":   field,
		"message": message,
	})
}

// TenantModelTest handles POST /api/tenants/{id}/models/test
// (BOOP-282 D3). Admin-gated (main.go). Probes OpenRouter's
// public models list with the platform key; an unknown id
// is a 400 naming the field, a probe transport failure is a
// 502 with the provider error.
func (h *Handler) TenantModelTest(w http.ResponseWriter, r *http.Request) {
	var req ModelTestRequest
	body, err := readAllBounded(r.Body, 1<<16)
	if err != nil {
		writeParamError(w, "body", err.Error())
		return
	}
	if err := json.Unmarshal(body, &req); err != nil {
		writeParamError(w, "model", "body must be JSON {model}")
		return
	}
	req.Model = strings.TrimSpace(req.Model)
	if req.Model == "" {
		writeParamError(w, "model", "model is required")
		return
	}
	if h.cfg.OpenRouterAPIKey == "" {
		http.Error(w, "openrouter key not configured on the receiver", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	models, err := openRouterModelsFetch(ctx, h.cfg.OpenRouterAPIKey)
	if err != nil {
		// Review F5: the detail (dial/DNS/provider text) is
		// already logged above; the body stays generic so a
		// transport failure does not leak infrastructure
		// detail to the browser.
		h.logger.Warn("openrouter models probe", "err", err)
		http.Error(w, "openrouter probe failed", http.StatusBadGateway)
		return
	}
	for _, m := range models {
		if m.ID != req.Model {
			continue
		}
		writeJSON(w, http.StatusOK, ModelTestResponse{
			ID:                       m.ID,
			Name:                     m.Name,
			ContextLength:            m.ContextLength,
			PromptCostUSDPerMTok:     m.PromptCost,
			CompletionCostUSDPerMTok: m.CompletionCost,
		})
		return
	}
	writeParamError(w, "model", fmt.Sprintf("unknown model %q on OpenRouter", req.Model))
}

// openRouterModel is the slice of OpenRouter's model
// metadata the response echoes.
type openRouterModel struct {
	ID             string  `json:"id"`
	Name           string  `json:"name"`
	ContextLength  int64   `json:"context_length"`
	PromptCost     float64 `json:"prompt_cost"`
	CompletionCost float64 `json:"completion_cost"`
}

// openRouterModelsFetch is the indirection point tests use
// to stub the OpenRouter round trip (production is always
// fetchOpenRouterModels).
var openRouterModelsFetch = fetchOpenRouterModels

// fetchOpenRouterModels GETs https://openrouter.ai/api/v1/models
// with the platform key. The endpoint is public, but
// authenticating proves the key itself is live — a 401
// surfaces as the 502 the UI shows next to the test button.
func fetchOpenRouterModels(ctx context.Context, apiKey string) ([]openRouterModel, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://openrouter.ai/api/v1/models", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Accept", "application/json")
	client := &http.Client{Timeout: 10 * time.Second}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("openrouter responded %s", res.Status)
	}
	var parsed struct {
		Data []openRouterModel `json:"data"`
	}
	if err := json.NewDecoder(res.Body).Decode(&parsed); err != nil {
		return nil, fmt.Errorf("decode openrouter models: %w", err)
	}
	return parsed.Data, nil
}

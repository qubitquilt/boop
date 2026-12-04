package webhook

// BOOP-30: the per-tenant config API. GET returns the
// full tenant_config row; PATCH on /<field> applies a
// schema-validated, merge-patched update to that one
// field, audited with actor + IP + RFC 6902 diff.
//
// The composable RBAC surface from BOOP-25 wraps both
// handlers in RequireSession + RequireTenantRole(admin).
// Validation lives in apps/receiver/internal/tenantconfig
// so a future JSON-Schema generation can replace the Go
// validators without touching this file.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/persona"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/tenantconfig"
)

// TenantConfigResponse is the body of GET /api/tenants/<id>
// /config. The store's TenantConfig marshals directly — the
// json tags match the wire shape the UI's settings page
// consumes.
type TenantConfigResponse = store.TenantConfig

// GetTenantConfig serves GET /api/tenants/<id>/config.
// RBAC: tenant admin (BOOP-25 matrix row: any admin).
//
// A tenant without a config row is legal, not an error:
// BOOP-10 tenants predate the table and the product
// signup path never seeds one (only the homelab bootstrap
// writes its BOOP-27 row). The dashboard home (BOOP-37)
// reads this endpoint raw and folds any 404/403 into
// notFound() — a fresh tenant's /t/<slug>/home thus 404'd
// on its first visit (2026-10-06: every /t/<signup-slug>/
// page after the free-signup cutover). So the handler
// serves store.DefaultTenantConfig instead: the same shape
// the runner resolves inline from an absent row. The row
// itself is only materialized by an explicit PATCH or
// UpsertTenantConfig; GET stays read-only.
func (h *Handler) GetTenantConfig(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	if tenantID == "" {
		http.Error(w, "missing tenant id", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	cfg, err := h.store.GetTenantConfig(ctx, tenantID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenantConfig) {
			h.logger.Info("tenant config absent — serving BOOP-27 defaults", "tenant", tenantID)
			cfg = store.DefaultTenantConfig(tenantID)
		} else {
			h.logger.Warn("get tenant config", "tenant", tenantID, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(cfg); err != nil {
		h.logger.Error("encode tenant config", "tenant", tenantID, "err", err)
	}
}

// PatchTenantConfigField serves
// PATCH /api/tenants/<id>/config/<field>. RBAC: tenant admin.
// The body is the raw JSON document for the field (a
// persona object, a budget object, an array of strings —
// whatever the field's shape says). The handler validates
// against tenantconfig.Schema, then delegates to the
// store's atomic json_patch + audit row. Validation errors
// become 422 with the field name + reason in the body; the
// store writes the audit row including the actor and the
// RFC 6902 diff.
func (h *Handler) PatchTenantConfigField(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	if tenantID == "" {
		http.Error(w, "missing tenant id", http.StatusBadRequest)
		return
	}
	fieldName := r.PathValue("field")
	if fieldName == "" {
		http.Error(w, "missing field", http.StatusBadRequest)
		return
	}
	// Read the entire body — schemas have no size cap and
	// the persona + agents.yaml documents can run to a few
	// KB. The ReadAll cap matches the webhook path.
	body, err := readAllBounded(r.Body, tenantConfigBodyMax)
	if err != nil {
		http.Error(w, fmt.Sprintf("read body: %s", err.Error()), http.StatusBadRequest)
		return
	}
	if len(body) == 0 {
		writeValidationError(w, tenantconfig.FieldName(fieldName), "empty document")
		return
	}
	if !json.Valid(body) {
		writeValidationError(w, tenantconfig.FieldName(fieldName), "body is not valid JSON")
		return
	}
	if err := tenantconfig.ValidateField(tenantconfig.FieldName(fieldName), body); err != nil {
		if ve, ok := tenantconfig.IsValidationError(err); ok {
			writeValidationError(w, ve.Field, ve.Message)
			h.logger.Info("tenant config validation",
				"tenant", tenantID, "field", fieldName, "reason", ve.Message)
			return
		}
		h.logger.Warn("tenant config validation unknown error",
			"tenant", tenantID, "field", fieldName, "err", err)
		http.Error(w, "validation error", http.StatusUnprocessableEntity)
		return
	}
	actor := sessionActor(r)
	ip := clientIP(r)
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	// BOOP-48: the persona field's deep checks — the
	// addendum's caps/slider ranges (422s) and the tier gate
	// (a solo tenant cannot pick a team persona). The
	// tenantconfig validator already checked the shape.
	if tenantconfig.FieldName(fieldName) == tenantconfig.FieldPersona {
		if verr := h.validatePersonaPatch(ctx, tenantID, body); verr != nil {
			if ve, ok := persona.IsValidationError(verr); ok {
				writeValidationError(w, tenantconfig.FieldName(fieldName), ve.Message)
				return
			}
			h.logger.Warn("persona patch validation", "tenant", tenantID, "err", verr)
			http.Error(w, "validation error", http.StatusUnprocessableEntity)
			return
		}
	}
	// TenantConfigField is an alias of tenantconfig.FieldName
	// (the store imports it), so this is an identity — the
	// validated name flows to the store with no cast that can
	// desync a parallel enum.
	var cfg store.TenantConfig
	if tenantconfig.FieldName(fieldName) == tenantconfig.FieldPersona {
		// BOOP-48: the persona pick writes its own columns
		// (see PatchTenantPersona) — the persona
		// FieldDocument column is display-only now.
		var pick struct {
			PersonaID       string          `json:"persona_id"`
			PersonaAddendum json.RawMessage `json:"persona_addendum"`
		}
		if err := json.Unmarshal(body, &pick); err != nil {
			writeValidationError(w, tenantconfig.FieldName(fieldName), "not a JSON object")
			return
		}
		cfg, err = h.store.PatchTenantPersona(ctx, tenantID, pick.PersonaID, pick.PersonaAddendum, actor, ip)
	} else {
		cfg, err = h.store.PatchTenantConfigField(ctx, tenantID, tenantconfig.FieldName(fieldName), body, actor, ip)
	}
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenantConfig) {
			http.Error(w, "tenant config not found", http.StatusNotFound)
			return
		}
		h.logger.Error("patch tenant config",
			"tenant", tenantID, "field", fieldName, "actor", actor, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	h.logger.Info("tenant config updated",
		"tenant", tenantID, "field", fieldName, "actor", actor, "ip", ip)
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(cfg); err != nil {
		h.logger.Error("encode tenant config", "tenant", tenantID, "err", err)
	}
}

// tenantConfigBodyMax bounds the PATCH body. Personas
// carry sample_lines arrays; agents.yaml is the runner's
// agents config and can be a few KB. 64 KB is comfortable
// while still rejecting a runaway client. Matches the
// webhook body cap (1 MiB is generous, but a UI PATCH
// never needs that).
const tenantConfigBodyMax = 1 << 16

// readAllBounded reads the request body, capping at limit
// bytes. The cap is enforced via io.LimitReader so a
// runaway client cannot drive a 1 GB allocation.
func readAllBounded(body io.Reader, limit int64) ([]byte, error) {
	limited := io.LimitReader(body, limit+1)
	buf, err := io.ReadAll(limited)
	if err != nil {
		return nil, fmt.Errorf("read body: %w", err)
	}
	if int64(len(buf)) > limit {
		return nil, fmt.Errorf("body exceeds %d bytes", limit)
	}
	return buf, nil
}

// writeValidationError formats the 422 the UI uses to show
// the field + reason inline.
func writeValidationError(w http.ResponseWriter, field tenantconfig.FieldName, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusUnprocessableEntity)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"field":   string(field),
		"message": message,
	})
}

// sessionActor pulls the subject from the JWT claims
// RequireSession attached and prefixes it by the surface the
// session was verified on: admin for boop_admin_session,
// github for boop_session. The prefix mirrors ActorFromToken's
// prefix discipline — the audit query splits dashboard vs
// runner actions by prefix, and admin:/github: splits
// admin-surface vs tenant-surface actors.
//
// The surface comes from the cookie RequireSession verified
// (auth.AdminSurfaceFromContext), NOT from the subject's
// shape. BOOP-24's OIDC subjects were non-numeric strings, so
// "parses as an int" used to be a usable proxy for "tenant
// cookie"; BOOP-87 made both subjects GitHub user ids, and
// that proxy would have filed every admin action as a tenant
// action.
func sessionActor(r *http.Request) string {
	claims, ok := auth.ClaimsFromContext(r.Context())
	if !ok || claims.Subject == "" {
		return "github:unknown"
	}
	if auth.AdminSurfaceFromContext(r.Context()) {
		return "admin:" + claims.Subject
	}
	return "github:" + claims.Subject
}

// clientIP returns the client's IP from the request,
// honouring X-Forwarded-For (Traefik sets this in front of
// the receiver). The port suffix is stripped.
func clientIP(r *http.Request) string {
	if xf := r.Header.Get("X-Forwarded-For"); xf != "" {
		// X-Forwarded-For is a comma-separated list — the
		// first entry is the original client.
		first := xf
		if idx := strings.IndexByte(xf, ','); idx > 0 {
			first = strings.TrimSpace(xf[:idx])
		}
		return first
	}
	if r.RemoteAddr != "" {
		if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
			return host
		}
		return r.RemoteAddr
	}
	return ""
}

// resolveTenantConfigInline fetches the tenant_config row
// at submit time and returns the JSON documents for the
// fields the Job inlines into its environment. A missing
// row returns nil — the Job builder omits the env vars
// and the runner falls back to its own defaults.
//
// Fields delivered as env vars (every one has a runner
// consumer as of the 2026-09-16 review, B1):
//   - persona            → BOOP_PERSONA_JSON   (prompt assembly)
//   - models             → BOOP_MODELS_JSON    (agents-config merge)
//   - default_skill_set  → BOOP_DEFAULT_SKILL_SET_JSON (dispatch panel)
//   - custom_skills      → BOOP_CUSTOM_SKILLS_JSON (dispatch pool)
//
// Fields enforced / applied on the receiver instead (never env
// vars): budget (the BOOP-30 monthly gate in handler.go),
// runner_image + runner_resources (the Job's pod spec in
// jobbuilder.go), allowed_repos (the BOOP-30 refusal gate).
// Fields stored-only, consumed by a later ticket: setup_manifest
// (BOOP-8 runner semantics make a tenant-level override a
// design decision), retention (the artifact GC wiring).
//
// Each document column carries an empty JSON object ("{}")
// or array ("[]") by default. The inline helper translates
// those table-default documents to "" so the Job builder
// omits the env var entirely — the runner's loadConfig
// then applies its own built-in default (a "table default"
// would be wasteful as an env var payload of "{}" or
// "[]").
//
// Called by submitJob AFTER the BOOP-21 daily-cap + BOOP-30
// policy gates, so a refused or rate-limited review never
// reaches the config read.
func (h *Handler) resolveTenantConfigInline(ctx context.Context, tenantID string) *tenantInline {
	if h.store == nil || tenantID == "" {
		return nil
	}
	cfg, err := h.store.GetTenantConfig(ctx, tenantID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenantConfig) {
			return nil
		}
		h.logger.Debug("tenant config for inline", "tenant", tenantID, "err", err)
		return nil
	}
	inline := &tenantInline{
		Persona:         skipTableDefault(cfg.Persona),
		Models:          skipTableDefault(cfg.Models),
		DefaultSkillSet: skipStringArray(cfg.DefaultSkillSet),
		CustomSkills:    skipTableDefault(cfg.CustomSkills),
		RunnerImage:     skipTableDefault(cfg.RunnerImage),
		RunnerResources: skipTableDefault(cfg.RunnerResources),
	}
	// BOOP-49 D4/D7: the resolved skill set. Resolution
	// failure is a 422 at the gate the caller runs; here a
	// failure degrades to "no inline" (the runner's static
	// catalog applies) so a transient store blip cannot
	// hard-fail a webhook — the D7 empty-resolution 422
	// lives in the policy gate above this call.
	if resolved, serr := h.store.ResolveSkills(ctx, tenantID); serr == nil {
		if raw, merr := json.Marshal(resolved); merr == nil {
			inline.SkillsJSON = string(raw)
			inline.SkillQuota = strconv.Itoa(resolved.Quota)
			inline.SkillsTier = resolved.Plan
		}
	} else {
		h.logger.Warn("skill resolution failed; runner defaults apply",
			"tenant", tenantID, "err", serr)
	}

	// BOOP-1378: resolve the packet set (bundle set) for the tenant
	// and carry it in the Job env. This enables the plan to use the
	// bundle catalog instead of just the skill catalog.
	//
	// A failed resolution degrades the run to the static bundle
	// catalog, the way a failed skill resolution degrades to the
	// static skill catalog. Both say so: a tenant with no packet set
	// and a tenant whose lookup failed must be distinguishable in
	// the log, or the fallback reads as a deliberate choice.
	if packetSet, err := h.packetSetRead().ResolvePacketSet(ctx, tenantID); err == nil {
		if raw, merr := json.Marshal(packetSet); merr == nil {
			inline.PacketSetJson = string(raw)
		} else {
			h.logger.Warn("packet set marshal failed; runner defaults apply",
				"tenant", tenantID, "err", merr)
		}
	} else {
		h.logger.Warn("packet set resolution failed; runner defaults apply",
			"tenant", tenantID, "err", err)
	}

	// BOOP-48: the persona bundle replaces the raw blob.
	// The assembly resolves persona_id (default: direct) +
	// the addendum into the final prompt document; the
	// legacy blob stays the fallback so a missing persona
	// row never fails a review.
	if bundle, aerr := persona.Assemble(ctx, h.store, tenantID, cfg.PersonaID); aerr == nil {
		inline.Persona = string(bundle.Resolved)
		inline.PersonaAddendum = string(bundle.Addendum)
		inline.PersonaSlug = bundle.Slug
	} else {
		h.logger.Warn("persona assembly failed; using the config blob",
			"tenant", tenantID, "err", aerr)
	}
	return inline
}

// packetSetRead returns the packet-set read seam: the injected
// reader when one is wired, otherwise the concrete store. Named for
// the pendingReviewRead sibling. Like tenantRepoRead it has no
// not-wired arm: the only caller, resolveTenantConfigInline, runs
// behind its nil-store entry guard, so the returned reader is always
// callable.
func (h *Handler) packetSetRead() packetSetReader {
	if h.packetSetReads != nil {
		return h.packetSetReads
	}
	return h.store
}

// skipStringArray returns "" when the allowlist column is the
// table default (nil or empty array) so the Job builder omits
// the env var entirely. A configured skill set marshals back to
// a JSON array string.
func skipStringArray(entries []string) string {
	if len(entries) == 0 {
		return ""
	}
	if len(entries) == 1 && entries[0] == "*" {
		// A wildcard skill set is meaningless to the runner —
		// the classifier already picks from the full catalog.
		return ""
	}
	encoded, err := json.Marshal(entries)
	if err != nil {
		return ""
	}
	return string(encoded)
}

// skipTableDefault returns "" when the column is the table
// default ("{}" or "[]") so the Job builder omits the env
// var entirely. A genuinely overridden document (any other
// JSON) passes through verbatim.
func skipTableDefault(raw json.RawMessage) string {
	s := strings.TrimSpace(string(raw))
	if s == "{}" || s == "[]" {
		return ""
	}
	return string(raw)
}

// tenantInline is the BOOP-30 payload jobbuilder reads.
// A field is "" when the tenant's config row has the table
// default for that column (or the row is missing) — the
// Job builder omits the env var and the runner uses its
// built-in default. The pod-spec docs (runner_image /
// runner_resources) follow the same rule: "" keeps the
// receiver's defaults, a set doc overrides the Job spec.
type tenantInline struct {
	Persona         string
	PersonaAddendum string
	PersonaSlug     string
	// BOOP-49 D5: the resolved skill set.
	SkillsJSON string
	SkillQuota string
	SkillsTier string
	// BOOP-1378: the resolved bundle set (packet set), capped by
	// the tier's packet ceiling. This is the menu the plan picks
	// from; bundles not in this set cannot be assigned.
	PacketSetJson string
	Models     string
	DefaultSkillSet string
	CustomSkills    string
	RunnerImage     string
	RunnerResources string
}

// inlinePersona / inlineModels / inlineDefaultSkillSet /
// inlineCustomSkills / inlineRunnerImage /
// inlineRunnerResources unwrap the optional inline so
// submitJob can write the values into the template
// without per-field nil guards at the call site.
func inlinePersona(in *tenantInline) string {
	if in == nil {
		return ""
	}
	return in.Persona
}

// inlinePersonaAddendum / inlinePersonaSlug unwrap the
// BOOP-48 persona bundle fields (nil-safe like their
// siblings).
func inlinePersonaAddendum(in *tenantInline) string {
	if in == nil {
		return ""
	}
	return in.PersonaAddendum
}

func inlinePersonaSlug(in *tenantInline) string {
	if in == nil {
		return ""
	}
	return in.PersonaSlug
}

func inlineModels(in *tenantInline) string {
	if in == nil {
		return ""
	}
	return in.Models
}

func inlineDefaultSkillSet(in *tenantInline) string {
	if in == nil {
		return ""
	}
	return in.DefaultSkillSet
}

func inlineCustomSkills(in *tenantInline) string {
	if in == nil {
		return ""
	}
	return in.CustomSkills
}

func inlineRunnerImage(in *tenantInline) string {
	if in == nil {
		return ""
	}
	return in.RunnerImage
}

func inlineRunnerResources(in *tenantInline) string {
	if in == nil {
		return ""
	}
	return in.RunnerResources
}

// validatePersonaPatch runs the BOOP-48 deep checks on a
// PATCH config/persona body: the addendum's caps and slider
// ranges, and the tier gate against the tenant's plan. body
// is the combined {persona_id, persona_addendum} document
// (shape already validated by tenantconfig).
func (h *Handler) validatePersonaPatch(ctx context.Context, tenantID string, body []byte) error {
	var doc struct {
		PersonaID       string          `json:"persona_id"`
		PersonaAddendum json.RawMessage `json:"persona_addendum"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return persona.ValidationError{Field: "persona", Message: "not a JSON object"}
	}
	if doc.PersonaAddendum != nil {
		if err := persona.ValidateAddendum(doc.PersonaAddendum); err != nil {
			return err
		}
	}
	if doc.PersonaID != "" {
		p, err := h.store.GetPersona(ctx, doc.PersonaID)
		if err != nil {
			if errors.Is(err, store.ErrUnknownPersona) {
				return persona.ValidationError{Field: "persona_id", Message: "unknown persona " + doc.PersonaID}
			}
			return fmt.Errorf("persona read: %w", err)
		}
		tenant, err := h.store.GetTenant(ctx, tenantID)
		if err != nil {
			return fmt.Errorf("tenant read: %w", err)
		}
		if err := persona.ValidatePersonaChoice(string(p.TierMin), string(tenant.Plan)); err != nil {
			return err
		}
	}
	return nil
}

// inlineSkillsJSON / inlineSkillQuota / inlineSkillsTier
// unwrap the BOOP-49 resolved-skill fields (nil-safe like
// their persona siblings).
func inlineSkillsJSON(in *tenantInline) string {
	if in == nil {
		return ""
	}
	return in.SkillsJSON
}

func inlineSkillQuota(in *tenantInline) string {
	if in == nil {
		return ""
	}
	return in.SkillQuota
}

func inlineSkillsTier(in *tenantInline) string {
	if in == nil {
		return ""
	}
	return in.SkillsTier
}

// inlinePacketSetJSON unwraps the BOOP-1378 resolved bundle
// set field (nil-safe like the persona siblings).
func inlinePacketSetJSON(in *tenantInline) string {
	if in == nil {
		return ""
	}
	return in.PacketSetJson
}

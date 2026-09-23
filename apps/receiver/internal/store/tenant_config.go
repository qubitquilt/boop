package store

// BOOP-270: the per-tenant review configuration the UI
// edits. One row per tenant in tenant_config; every JSON
// column is a document the settings pages (BOOP-282/283)
// own end to end.
//
// The store layer treats the JSON documents as opaque
// bytes: it validates that each column IS JSON on write,
// but never reaches inside — the shapes are the runner's
// and the UI's contract. This is the same dumb-by-design
// boundary the KMS envelopes use (ciphertext in, ciphertext
// out); a schema change inside `budget` or `persona` is a
// UI/runner change, not a store migration.
//
// Single-field updates (the settings page's per-section
// save) go through PatchTenantConfigField, which applies an
// RFC 7396 merge-patch (SQLite json_patch) in one atomic
// statement and lands an audit_events row with the actor
// and the old/new diff. Single-object fields merge key-by-
// key; the array fields (default_skill_set, allowed_repos,
// custom_skills) replace wholesale — merge-patch semantics
// for arrays is replace, which is also what the UI's
// "save lens set" button means.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/tenantconfig"
)

// ErrUnknownTenantConfig is the sentinel GetTenantConfig
// returns when no row matches the tenant. Callers that want
// defaults for a fresh tenant build one via
// DefaultTenantConfig and Upsert it.
var ErrUnknownTenantConfig = errors.New("store: unknown tenant_config")

// TenantConfigField is the closed set of editable fields.
// It is an alias of tenantconfig.FieldName — the PATCH
// validator's own enum — so the store and the validation
// package share one source of truth and the field set cannot
// drift between them (2026-09-17 review: the two packages
// previously declared parallel enums held together by a
// string cast and a cross-package sync test).
type TenantConfigField = tenantconfig.FieldName

const (
	FieldPersona         = tenantconfig.FieldPersona
	FieldModels          = tenantconfig.FieldModels
	FieldDefaultSkillSet = tenantconfig.FieldDefaultSkillSet
	FieldBudget          = tenantconfig.FieldBudget
	FieldRunnerImage     = tenantconfig.FieldRunnerImage
	FieldRunnerResources = tenantconfig.FieldRunnerResources
	FieldSetupManifest   = tenantconfig.FieldSetupManifest
	FieldRetention       = tenantconfig.FieldRetention
	FieldAllowedRepos    = tenantconfig.FieldAllowedRepos
	FieldCustomSkills    = tenantconfig.FieldCustomSkills
)

// AllTenantConfigFields returns the closed set of editable
// fields in alphabetical order. The set is owned by
// tenantconfig.AllFieldNames; this wrapper keeps the
// store-side name for existing callers.
func AllTenantConfigFields() []TenantConfigField {
	return tenantconfig.AllFieldNames()
}

// tenantConfigFields maps the API field name to the column.
// Every PATCH path resolves the column from this map — the
// caller never contributes SQL fragments.
var tenantConfigFields = map[TenantConfigField]string{
	FieldPersona:         "persona",
	FieldModels:          "models",
	FieldDefaultSkillSet: "default_skill_set",
	FieldBudget:          "budget",
	FieldRunnerImage:     "runner_image",
	FieldRunnerResources: "runner_resources",
	FieldSetupManifest:   "setup_manifest",
	FieldRetention:       "retention",
	FieldAllowedRepos:    "allowed_repos",
	FieldCustomSkills:    "custom_skills",
}

// tenantConfigArrayFields are the columns whose documents
// must be JSON arrays. Merge-patch replaces arrays whole,
// but the store still rejects a non-array write so a UI bug
// cannot turn a lens set into an object and strand the
// runner's parser.
var tenantConfigArrayFields = map[TenantConfigField]bool{
	FieldDefaultSkillSet: true,
	FieldAllowedRepos:    true,
	FieldCustomSkills:    true,
}

// TenantConfig is one row of tenant_config. The document
// fields are json.RawMessage — the store validates JSON on
// the way in and hands bytes back on the way out. nil on
// read means the column held SQL NULL (impossible under the
// NOT NULL defaults, but the type says what it means).
//
// The json tags are load-bearing: the settings API
// (GET/PATCH /api/tenants/<id>/config) marshals this struct
// verbatim, so the document-field keys must match the
// tenantconfig.FieldName enum 1:1 — a UI copies the GET
// body's key straight into the PATCH /config/<field> path
// (2026-09-17 review: the untagged struct emitted Go field
// names like "DefaultSkillSet" that 422'd on round-trip).
type TenantConfig struct {
	TenantID        string          `json:"tenant_id"`
	Persona         json.RawMessage `json:"persona"`
	// PersonaID is the BOOP-291 persona picker's value.
	// NULL on the wire ("" here) means "not picked yet";
	// the resolver falls back to 'direct'.
	PersonaID string `json:"persona_id,omitempty"`
	// PersonaAddendum is the organization-specific layer
	// the persona assembly honors per the persona's
	// addendum_slots. nil = not set.
	PersonaAddendum json.RawMessage `json:"persona_addendum,omitempty"`
	Models          json.RawMessage `json:"models"`
	DefaultSkillSet []string        `json:"default_skill_set"`
	Budget          json.RawMessage `json:"budget"`
	RunnerImage     json.RawMessage `json:"runner_image"`
	RunnerResources json.RawMessage `json:"runner_resources"`
	SetupManifest   json.RawMessage `json:"setup_manifest"`
	Retention       json.RawMessage `json:"retention"`
	AllowedRepos    []string        `json:"allowed_repos"`
	CustomSkills    json.RawMessage `json:"custom_skills"`
	UpdatedAt       time.Time       `json:"updated_at"`
	UpdatedBy       string          `json:"updated_by"`
}

// DefaultTenantConfig builds the row a fresh tenant starts
// from: the Boop persona (the flavor the homelab runner
// runs today — see
// apps/k8s/base/runner-config/skills/boop/resources/persona.md),
// the wildcard repo allowlist, and empty override documents
// everywhere else so the runner's built-in defaults win
// until the tenant changes something.
//
// The BOOP-270c homelab seed writes exactly this; the
// settings API (BOOP-273) will offer it for new tenants
// too.
func DefaultTenantConfig(tenantID string) TenantConfig {
	// persona defaults to the Boop voice: the seed lines
	// mirror the curated pools in persona.md (TL;DR
	// openers, praise openers, closing emotes). The
	// runner treats a missing key as "not overridden",
	// so this document is display + override surface,
	// not a hard contract.
	persona := json.RawMessage(`{
		"name": "Boop",
		"voice": "friendly pug mascot: playful chrome, precise and terse findings; inline comment bodies stay technical and emoji-free",
		"signature": "🐾 Boop",
		"vocabulary": ["sniff", "paws", "treat", "bone", "trots", "ears perked", "wags tail"],
		"sample_lines": {
			"tldr_openers": ["Sniff sniff...", "Paws-up, everyone.", "Oh boy, oh boy.", "Ruh-roh.", "*ears perked*"],
			"praise_openers": ["Who's a good PR?", "Paw-sitively good work.", "This PR is a treat."],
			"closing_emotes": ["*wags tail*", "*happy pants*", "*nudges with a cold nose*", "*perked ears*", "*stays quiet on the rest*"]
		}
	}`)
	return TenantConfig{
		TenantID:        tenantID,
		Persona:         persona,
		Models:          json.RawMessage(`{}`),
		DefaultSkillSet: []string{},
		Budget:          json.RawMessage(`{}`),
		RunnerImage:     json.RawMessage(`{}`),
		RunnerResources: json.RawMessage(`{}`),
		SetupManifest:   json.RawMessage(`{}`),
		Retention:       json.RawMessage(`{}`),
		AllowedRepos:    []string{"*"},
		CustomSkills:    json.RawMessage(`[]`),
		UpdatedBy:       "system",
	}
}

// validateJSON rejects empty or non-JSON bytes for a
// document column.
func validateJSON(field TenantConfigField, value json.RawMessage) error {
	if len(value) == 0 {
		return fmt.Errorf("store: tenant config field %q: empty document", field)
	}
	if !json.Valid(value) {
		return fmt.Errorf("store: tenant config field %q: invalid JSON", field)
	}
	return nil
}

// validateArray additionally requires the document to be a
// JSON array.
func validateArray(field TenantConfigField, value json.RawMessage) error {
	if err := validateJSON(field, value); err != nil {
		return err
	}
	var arr []any
	if err := json.Unmarshal(value, &arr); err != nil {
		return fmt.Errorf("store: tenant config field %q: not a JSON array", field)
	}
	return nil
}

// validate documents a full row before write.
func (c TenantConfig) validate() error {
	if c.TenantID == "" {
		return errors.New("store: tenant config: empty tenant_id")
	}
	docs := map[TenantConfigField]json.RawMessage{
		FieldPersona:         c.Persona,
		FieldModels:          c.Models,
		FieldBudget:          c.Budget,
		FieldRunnerImage:     c.RunnerImage,
		FieldRunnerResources: c.RunnerResources,
		FieldSetupManifest:   c.SetupManifest,
		FieldRetention:       c.Retention,
		FieldCustomSkills:    c.CustomSkills,
	}
	for field, doc := range docs {
		if err := validateJSON(field, doc); err != nil {
			return err
		}
	}
	for _, field := range []TenantConfigField{FieldDefaultSkillSet, FieldAllowedRepos} {
		// Normalize a nil slice to an empty array — a nil
		// slice marshals to `null`, which is a valid JSON
		// document but not an array, and would strand the
		// runner's array parser.
		arr := fieldValue(c, field)
		if arr == nil {
			arr = []string{}
		}
		encoded, err := json.Marshal(arr)
		if err != nil {
			return fmt.Errorf("store: tenant config field %q: encode: %w", field, err)
		}
		if err := validateArray(field, encoded); err != nil {
			return err
		}
	}
	return nil
}

// fieldValue pulls the []string-typed column by field name
// (the two array columns the TenantConfig struct models as
// slices rather than RawMessage).
func fieldValue(c TenantConfig, field TenantConfigField) any {
	switch field {
	case FieldDefaultSkillSet:
		return c.DefaultSkillSet
	case FieldAllowedRepos:
		return c.AllowedRepos
	default:
		return nil
	}
}

// columnFor resolves the column for a field, rejecting
// unknown names. The PATCH path's only SQL-fragment source.
func columnFor(field TenantConfigField) (string, error) {
	col, ok := tenantConfigFields[field]
	if !ok {
		return "", fmt.Errorf("store: tenant config: unknown field %q", field)
	}
	return col, nil
}

// parseStringArray decodes a JSON array-of-strings column.
func parseStringArray(field TenantConfigField, raw string) ([]string, error) {
	if raw == "" {
		return []string{}, nil
	}
	var out []string
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil, fmt.Errorf("store: tenant config field %q: decode array: %w", field, err)
	}
	if out == nil {
		out = []string{}
	}
	return out, nil
}

const tenantConfigSelectColumns = `
	tenant_id, persona, models, default_skill_set, budget,
	runner_image, runner_resources, setup_manifest, retention,
	allowed_repos, custom_skills, updated_at, updated_by,
	COALESCE(persona_id, ''), COALESCE(persona_addendum, 'null'::jsonb)
`

// scanTenantConfig reads one row (the caller has already
// positioned it via QueryRow).
func scanTenantConfig(row *sql.Row) (TenantConfig, error) {
	var (
		c         TenantConfig
		persona   string
		models    string
		lensSet   string
		budget    string
		image     string
		resources string
		manifest  string
		retention string
		allowed   string
		lenses    string
		updatedAt string
	)
	var personaID string
	var personaAddendum string
	if err := row.Scan(
		&c.TenantID, &persona, &models, &lensSet, &budget,
		&image, &resources, &manifest, &retention,
		&allowed, &lenses, &updatedAt, &c.UpdatedBy,
		&personaID, &personaAddendum,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return TenantConfig{}, ErrUnknownTenantConfig
		}
		return TenantConfig{}, fmt.Errorf("store: scan tenant config: %w", err)
	}
	c.Persona = json.RawMessage(persona)
	c.Models = json.RawMessage(models)
	c.Budget = json.RawMessage(budget)
	c.RunnerImage = json.RawMessage(image)
	c.RunnerResources = json.RawMessage(resources)
	c.SetupManifest = json.RawMessage(manifest)
	c.Retention = json.RawMessage(retention)
	c.CustomSkills = json.RawMessage(lenses)
	c.PersonaID = personaID
	if personaAddendum != "" && personaAddendum != "null" {
		c.PersonaAddendum = json.RawMessage(personaAddendum)
	}
	var err error
	if c.DefaultSkillSet, err = parseStringArray(FieldDefaultSkillSet, lensSet); err != nil {
		return TenantConfig{}, err
	}
	if c.AllowedRepos, err = parseStringArray(FieldAllowedRepos, allowed); err != nil {
		return TenantConfig{}, err
	}
	if t, err := time.Parse(time.RFC3339Nano, updatedAt); err == nil {
		c.UpdatedAt = t
	} else {
		return TenantConfig{}, fmt.Errorf("store: parse tenant config updated_at: %w", err)
	}
	return c, nil
}

// GetTenantConfig returns the config row for the tenant, or
// ErrUnknownTenantConfig when none exists (the tenant may
// exist without a config row — BOOP-210 tenants predate the
// table).
func (s *Store) GetTenantConfig(ctx context.Context, tenantID string) (TenantConfig, error) {
	if tenantID == "" {
		return TenantConfig{}, errors.New("store: GetTenantConfig: empty tenant_id")
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+tenantConfigSelectColumns+`
		FROM tenant_config WHERE tenant_id = $1
	`, tenantID)
	return scanTenantConfig(row)
}

// UpsertTenantConfig writes the full row keyed by tenant_id.
// On conflict every document column is replaced — this is
// the "save the whole settings page" path;
// PatchTenantConfigField is the per-field path. The caller
// supplies updated_at implicitly (stamped here) and the
// actor in UpdatedBy.
func (s *Store) UpsertTenantConfig(ctx context.Context, c TenantConfig) (TenantConfig, error) {
	if err := c.validate(); err != nil {
		return TenantConfig{}, err
	}
	now := time.Now().UTC()
	if c.UpdatedBy == "" {
		c.UpdatedBy = "system"
	}
	lensSet, _ := json.Marshal(c.DefaultSkillSet)
	allowed, _ := json.Marshal(c.AllowedRepos)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO tenant_config (
			tenant_id, persona, models, default_skill_set, budget,
			runner_image, runner_resources, setup_manifest, retention,
			allowed_repos, custom_skills, updated_at, updated_by,
			persona_id, persona_addendum
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
		ON CONFLICT(tenant_id) DO UPDATE SET
			persona          = excluded.persona,
			models           = excluded.models,
			default_skill_set = excluded.default_skill_set,
			budget           = excluded.budget,
			runner_image     = excluded.runner_image,
			runner_resources = excluded.runner_resources,
			setup_manifest   = excluded.setup_manifest,
			retention        = excluded.retention,
			allowed_repos    = excluded.allowed_repos,
			custom_skills    = excluded.custom_skills,
			updated_at       = excluded.updated_at,
			updated_by       = excluded.updated_by,
			persona_id       = excluded.persona_id,
			persona_addendum = excluded.persona_addendum
	`,
		c.TenantID, string(c.Persona), string(c.Models), string(lensSet), string(c.Budget),
		string(c.RunnerImage), string(c.RunnerResources), string(c.SetupManifest), string(c.Retention),
		string(allowed), string(c.CustomSkills),
		now.Format(time.RFC3339Nano), c.UpdatedBy,
		personaIDArg(c.PersonaID), personaAddendumArg(c.PersonaAddendum),
	)
	if err != nil {
		return TenantConfig{}, fmt.Errorf("store: upsert tenant config: %w", err)
	}
	return s.GetTenantConfig(ctx, c.TenantID)
}

// PatchTenantConfigField applies a single-field update from
// the UI: an RFC 7396 merge-patch of `value` into the
// field's document, in one atomic statement (INSERT ...
// ON CONFLICT DO UPDATE ... json_patch) so a concurrent
// PATCH on a different field never loses a write. Object
// fields merge key-by-key; the array fields replace whole
// (merge-patch semantics for arrays), which matches the
// UI's "save this list" gesture.
//
// The row is created from the table defaults when the
// tenant has no config yet — a PATCH is never lost to a
// missing row. The tenants FK rejects patches for unknown
// tenants (foreign_keys pragma is on).
//
// The update lands an audit_events row
// (`config.<field>.update`) with the actor, the old/new
// diff (RFC 6902 patch ops describing the field-state
// delta), and the request IP. An audit failure fails the
// call: a config mutation without its audit row is the
// exact gap the compliance view exists to catch, and the
// merge-patch is idempotent so the caller's retry is safe.
func (s *Store) PatchTenantConfigField(ctx context.Context, tenantID string, field TenantConfigField, value json.RawMessage, actor, ip string) (TenantConfig, error) {
	return s.patchTenantConfigFieldWithAction(ctx, tenantID, field, value, actor, ip, "config."+string(field)+".update", nil)
}

// PatchTenantConfigFieldOverride is the BOOP-275f admin
// path: the same merge-patch, but the audit row carries the
// `admin.config.<field>.override` action — distinct from the
// tenant-side `config.<field>.update` so the compliance view
// can separate "the tenant changed their own config" from
// "platform ops changed it for them" — and the override
// reason from the handler rides the details blob.
func (s *Store) PatchTenantConfigFieldOverride(ctx context.Context, tenantID string, field TenantConfigField, value json.RawMessage, actor, ip, overrideReason string) (TenantConfig, error) {
	if overrideReason == "" {
		return TenantConfig{}, errors.New("store: PatchTenantConfigFieldOverride: empty override_reason")
	}
	return s.patchTenantConfigFieldWithAction(ctx, tenantID, field, value, actor, ip, "admin.config."+string(field)+".override", map[string]any{
		"override_reason": overrideReason,
	})
}

// patchTenantConfigFieldWithAction is the shared body of
// the tenant-side PATCH and the BOOP-275f admin override.
// The audit action differs per surface; everything else is
// identical by construction.
func (s *Store) patchTenantConfigFieldWithAction(ctx context.Context, tenantID string, field TenantConfigField, value json.RawMessage, actor, ip, action string, extraDetails map[string]any) (TenantConfig, error) {
	if tenantID == "" {
		return TenantConfig{}, errors.New("store: PatchTenantConfigField: empty tenant_id")
	}
	if actor == "" {
		return TenantConfig{}, errors.New("store: PatchTenantConfigField: empty actor")
	}
	col, err := columnFor(field)
	if err != nil {
		return TenantConfig{}, err
	}
	if tenantConfigArrayFields[field] {
		if err := validateArray(field, value); err != nil {
			return TenantConfig{}, err
		}
	} else {
		if err := validateJSON(field, value); err != nil {
			return TenantConfig{}, err
		}
	}

	// The old document for the audit diff. A missing row
	// patches from the table defaults, so the audit "old"
	// is the default document (or null for a brand-new
	// row — recorded as null, which is the truth).
	var old sql.NullString
	if err := s.db.QueryRowContext(ctx,
		`SELECT `+col+` FROM tenant_config WHERE tenant_id = $1`, tenantID,
	).Scan(&old); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return TenantConfig{}, fmt.Errorf("store: patch tenant config: read old: %w", err)
	}

	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenant_config (tenant_id, `+col+`, updated_at, updated_by)
		VALUES ($1, $2, $3, $4)
		ON CONFLICT(tenant_id) DO UPDATE SET
			`+col+` = jsonb_merge_patch(tenant_config.`+col+`, excluded.`+col+`::jsonb),
			updated_at = excluded.updated_at,
			updated_by = excluded.updated_by
	`, tenantID, string(value), now, actor); err != nil {
		return TenantConfig{}, fmt.Errorf("store: patch tenant config: %w", err)
	}

	newValue := old
	// Re-read the patched column for the audit's "new"
	// side. The merge may have rewritten more of the
	// document than the patch carried (nested merges), so
	// the diff records reality, not the request.
	if err := s.db.QueryRowContext(ctx,
		`SELECT `+col+` FROM tenant_config WHERE tenant_id = $1`, tenantID,
	).Scan(&newValue); err != nil {
		return TenantConfig{}, fmt.Errorf("store: patch tenant config: read new: %w", err)
	}
	// Build the RFC 6902 patch between old and new. A
	// missing prior row audits "old": null and the diff is
	// a single add of the new value at the field root.
	var oldRaw json.RawMessage
	if old.Valid {
		oldRaw = json.RawMessage(old.String)
	}
	diff := diffRFC6902(oldRaw, json.RawMessage(newValue.String))
	details := map[string]any{
		"field": string(field),
		"patch": diff,
		"ip":    ip,
	}
	for k, v := range extraDetails {
		details[k] = v
	}
	if _, err := s.RecordAuditEvent(ctx, AuditEvent{
		Action:   action,
		Actor:    actor,
		TargetID: tenantID,
		Details:  MarshalDetails(details),
	}); err != nil {
		return TenantConfig{}, fmt.Errorf("store: patch tenant config: audit: %w", err)
	}
	return s.GetTenantConfig(ctx, tenantID)
}

// diffRFC6902 produces an RFC 6902 patch list describing the
// change from old to new. Object keys are recursed; arrays
// are replaced wholesale (the UI's array semantics are
// "save this list", not a series of add/remove operations).
// Empty old + non-empty new collapses to a single add of
// the new value at the root path.
func diffRFC6902(oldRaw, newRaw json.RawMessage) []map[string]any {
	if string(oldRaw) == string(newRaw) {
		return nil
	}
	var oldDoc, newDoc any
	if len(oldRaw) > 0 {
		_ = json.Unmarshal(oldRaw, &oldDoc)
	}
	if len(newRaw) > 0 {
		_ = json.Unmarshal(newRaw, &newDoc)
	}
	var ops []map[string]any
	walkDiff("", oldDoc, newDoc, &ops)
	if oldDoc == nil && len(newRaw) > 0 {
		// No prior row: surface the whole new value as one
		// add so the audit viewer sees what was written.
		return []map[string]any{{
			"op":    "add",
			"path":  "",
			"value": json.RawMessage(newRaw),
		}}
	}
	return ops
}

// walkDiff is the RFC 6902 walker. The path convention
// matches the spec: "/" separates segments, "~0" / "~1"
// escape the value-bearing chars. Arrays are replaced
// wholesale because the underlying merge-patch replaces
// arrays; per-element ops would mislead.
func walkDiff(path string, oldDoc, newDoc any, ops *[]map[string]any) {
	if equalJSONValue(oldDoc, newDoc) {
		return
	}
	oldMap, oldOK := oldDoc.(map[string]any)
	newMap, newOK := newDoc.(map[string]any)
	if oldOK && newOK {
		for k, oldV := range oldMap {
			newV, present := newMap[k]
			if !present {
				*ops = append(*ops, map[string]any{"op": "remove", "path": joinDiffPath(path, k)})
				continue
			}
			walkDiff(joinDiffPath(path, k), oldV, newV, ops)
		}
		for k, newV := range newMap {
			if _, present := oldMap[k]; !present {
				val, err := json.Marshal(newV)
				if err != nil {
					val = []byte("null")
				}
				*ops = append(*ops, map[string]any{"op": "add", "path": joinDiffPath(path, k), "value": json.RawMessage(val)})
			}
		}
		return
	}
	val, err := json.Marshal(newDoc)
	if err != nil {
		val = []byte("null")
	}
	*ops = append(*ops, map[string]any{"op": "replace", "path": path, "value": json.RawMessage(val)})
}

// joinDiffPath returns the RFC 6901 path formed by appending
// segment to base (with "/" between). The base "/" + segment
// short-circuit avoids a double slash for the root.
func joinDiffPath(base, segment string) string {
	if base == "" {
		return "/" + escapeDiffSegment(segment)
	}
	if base == "/" {
		return "/" + escapeDiffSegment(segment)
	}
	return base + "/" + escapeDiffSegment(segment)
}

// escapeDiffSegment applies the two RFC 6901 escapes (~ and
// "/"), with ~ escaped first so "~1" → "~01" doesn't
// reverse-trip the second pass.
func escapeDiffSegment(s string) string {
	r := ""
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '~' {
			r += "~0"
		} else if c == '/' {
			r += "~1"
		} else {
			r += string(c)
		}
	}
	return r
}

// equalJSONValue marshals both sides and compares the bytes
// — a robust equality check that handles map / array / scalar
// types uniformly without reflect.
func equalJSONValue(a, b any) bool {
	ab, _ := json.Marshal(a)
	bb, _ := json.Marshal(b)
	return string(ab) == string(bb)
}

// personaIDArg binds the persona_id column: empty string
// means "not picked" and lands as NULL so the FK doesn't
// fire on a slug-less config row.
func personaIDArg(id string) any {
	if id == "" {
		return nil
	}
	return id
}

// personaAddendumArg binds the persona_addendum column:
// nil/empty lands as NULL (the CHECK allows null or object).
func personaAddendumArg(raw json.RawMessage) any {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	return []byte(raw)
}

// PatchTenantPersona writes the BOOP-291 persona pick:
// persona_id + persona_addendum columns, one audited
// statement. It exists apart from PatchTenantConfigField
// because the persona pick lives in its own columns (the
// legacy persona FieldDocument column is display-only
// after the v21 data migration) — a merge-patch into the
// old column would silently drop the pick on the floor.
// extraDetails rides into the audit envelope (the admin
// override path adds override_reason).
func (s *Store) PatchTenantPersonaWithAction(ctx context.Context, tenantID string, personaID string, addendum json.RawMessage, actor, ip, action string, extraDetails map[string]any) (TenantConfig, error) {
	now := time.Now().UTC()
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenant_config (tenant_id, persona_id, persona_addendum, updated_at, updated_by)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT(tenant_id) DO UPDATE SET
			persona_id       = excluded.persona_id,
			persona_addendum = excluded.persona_addendum,
			updated_at       = excluded.updated_at,
			updated_by       = excluded.updated_by
	`,
		tenantID, personaIDArg(personaID), personaAddendumArg(addendum),
		now.Format(time.RFC3339Nano), actor,
	); err != nil {
		return TenantConfig{}, fmt.Errorf("store: patch tenant persona: %w", err)
	}
	if _, err := s.RecordAuditEvent(ctx, AuditEvent{
		Action:   action,
		Actor:    actor,
		TargetID: tenantID,
		OccurredAt: now,
		Details: auditDetailsJSON(func() map[string]any {
			m := map[string]any{
				"persona_id":       personaID,
				"persona_addendum": json.RawMessage(addendum),
				"ip":               ip,
			}
			for k, v := range extraDetails {
				m[k] = v
			}
			return m
		}()),
	}); err != nil {
		return TenantConfig{}, fmt.Errorf("store: patch tenant persona audit: %w", err)
	}
	return s.GetTenantConfig(ctx, tenantID)
}

// auditDetailsJSON marshals the audit details envelope; a
// marshal failure yields an empty object rather than
// failing the write (the envelope carries the same facts
// the log line does).
func auditDetailsJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return "{}"
	}
	return string(b)
}

// PatchTenantPersona is the tenant-side wrapper (the
// config.persona.update audit action).
func (s *Store) PatchTenantPersona(ctx context.Context, tenantID string, personaID string, addendum json.RawMessage, actor, ip string) (TenantConfig, error) {
	return s.PatchTenantPersonaWithAction(ctx, tenantID, personaID, addendum, actor, ip, "config.persona.update", nil)
}

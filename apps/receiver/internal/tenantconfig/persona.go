package tenantconfig

import (
	"encoding/json"
	"fmt"
	"strings"
)

// validator is the per-field function signature. Returns
// nil on success or a ValidationError.
type validator func(value json.RawMessage) error

// fieldValidators is the per-field dispatch table the
// per-field files (persona.go, models.go, …) populate.
//
// Each validator receives the raw JSON for the field and
// returns nil on success or a ValidationError on failure.
// The validators are intentionally small — they enforce
// only the shape the UI's "save" gesture is allowed to
// produce. Schema additions come with validator changes;
// adding a field means adding a constant + a map entry, and
// the dispatcher stays untouched.
var fieldValidators = map[FieldName]validator{
	FieldPersona:         validatePersona,
	FieldModels:          validateModels,
	FieldDefaultSkillSet: validateDefaultSkillSet,
	FieldBudget:          validateBudget,
	FieldRunnerImage:     validateRunnerImage,
	FieldRunnerResources: validateRunnerResources,
	FieldSetupManifest:   validateSetupManifest,
	FieldRetention:       validateRetention,
	FieldAllowedRepos:    validateAllowedRepos,
	FieldCustomSkills:    validateCustomSkills,
}

// validatePersona: the BOOP-291 combined shape — the tenant
// picks a persona_id (the platform-authored slug) and layers
// a persona_addendum on top. The legacy freeform blob
// (name/voice/signature/vocabulary/sample_lines) retired
// with the v21 data migration; the internal/persona package
// owns the addendum's deep validation (caps, slider ranges)
// — this validator only checks the document's top-level
// shape so a UI typo surfaces as 422 before the store write.
func validatePersona(value json.RawMessage) error {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(value, &m); err != nil {
		return ValidationError{Field: FieldPersona, Message: "not a JSON object: " + err.Error()}
	}
	if m == nil {
		return ValidationError{Field: FieldPersona, Message: "object is null"}
	}
	allowed := map[string]bool{"persona_id": true, "persona_addendum": true}
	for k := range m {
		if !allowed[k] {
			return ValidationError{Field: FieldPersona, Message: fmt.Sprintf("unexpected key %q", k)}
		}
	}
	if raw, ok := m["persona_id"]; ok && string(raw) != "null" {
		var slug string
		if err := json.Unmarshal(raw, &slug); err != nil || strings.TrimSpace(slug) == "" {
			return ValidationError{Field: FieldPersona, Message: "persona_id must be a non-empty string"}
		}
	}
	if raw, ok := m["persona_addendum"]; ok && string(raw) != "null" {
		var add map[string]json.RawMessage
		if err := json.Unmarshal(raw, &add); err != nil {
			return ValidationError{Field: FieldPersona, Message: "persona_addendum must be an object"}
		}
		allowedKeys := map[string]bool{
			"vocabulary_overrides": true, "forbidden_terms": true, "forbidden_behaviors": true,
			"tone_sliders": true, "naming_conventions": true, "notes": true,
		}
		for k := range add {
			if !allowedKeys[k] {
				return ValidationError{Field: FieldPersona, Message: fmt.Sprintf("unexpected key %q", "persona_addendum."+k)}
			}
		}
	}
	return nil
}

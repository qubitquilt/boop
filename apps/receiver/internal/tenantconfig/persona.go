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
	FieldDefaultSkillSet:  validateDefaultSkillSet,
	FieldBudget:          validateBudget,
	FieldRunnerImage:     validateRunnerImage,
	FieldRunnerResources: validateRunnerResources,
	FieldSetupManifest:   validateSetupManifest,
	FieldRetention:       validateRetention,
	FieldAllowedRepos:    validateAllowedRepos,
	FieldCustomSkills:    validateCustomSkills,
}

// validatePersona: the Boop voice — name, voice, signature,
// vocabulary (array of non-empty strings), sample_lines
// (object). Every key is optional EXCEPT name (the runner
// keys off it). Extra keys are rejected so a UI typo
// surfaces immediately.
func validatePersona(value json.RawMessage) error {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(value, &m); err != nil {
		return ValidationError{Field: FieldPersona, Message: "not a JSON object: " + err.Error()}
	}
	if m == nil {
		return ValidationError{Field: FieldPersona, Message: "object is null"}
	}
	if !hasKey(m, "name") {
		return ValidationError{Field: FieldPersona, Message: "missing required key \"name\""}
	}
	var name string
	if err := json.Unmarshal(m["name"], &name); err != nil || strings.TrimSpace(name) == "" {
		return ValidationError{Field: FieldPersona, Message: "\"name\" must be a non-empty string"}
	}
	allowed := map[string]bool{"name": true, "voice": true, "signature": true, "vocabulary": true, "sample_lines": true}
	for k := range m {
		if !allowed[k] {
			return ValidationError{Field: FieldPersona, Message: fmt.Sprintf("unexpected key %q", k)}
		}
	}
	if raw, ok := m["voice"]; ok {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return ValidationError{Field: FieldPersona, Message: "\"voice\" must be a string"}
		}
	}
	if raw, ok := m["signature"]; ok {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return ValidationError{Field: FieldPersona, Message: "\"signature\" must be a string"}
		}
	}
	if raw, ok := m["vocabulary"]; ok {
		var arr []any
		if err := json.Unmarshal(raw, &arr); err != nil {
			return ValidationError{Field: FieldPersona, Message: "\"vocabulary\" must be an array of strings"}
		}
		for i, v := range arr {
			s, ok := v.(string)
			if !ok || strings.TrimSpace(s) == "" {
				return ValidationError{Field: FieldPersona, Message: fmt.Sprintf("\"vocabulary[%d]\" must be a non-empty string", i)}
			}
		}
	}
	if raw, ok := m["sample_lines"]; ok {
		var sub map[string]json.RawMessage
		if err := json.Unmarshal(raw, &sub); err != nil {
			return ValidationError{Field: FieldPersona, Message: "\"sample_lines\" must be an object"}
		}
		for k := range sub {
			switch k {
			case "tldr_openers", "praise_openers", "closing_emotes":
				var arr []any
				if err := json.Unmarshal(sub[k], &arr); err != nil {
					return ValidationError{Field: FieldPersona, Message: fmt.Sprintf("\"sample_lines.%s\" must be an array of strings", k)}
				}
				for i, v := range arr {
					s, ok := v.(string)
					if !ok || strings.TrimSpace(s) == "" {
						return ValidationError{Field: FieldPersona, Message: fmt.Sprintf("\"sample_lines.%s[%d]\" must be a non-empty string", k, i)}
					}
				}
			default:
				return ValidationError{Field: FieldPersona, Message: fmt.Sprintf("unexpected key \"sample_lines.%s\"", k)}
			}
		}
	}
	return nil
}

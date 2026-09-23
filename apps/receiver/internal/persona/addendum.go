package persona

// Addendum validation (BOOP-291i). The API layer rejects a
// non-conforming addendum with a 422 before the store ever
// sees it; the data layer's CHECK constraints are the
// backstop for writes that bypass the API.

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// limits pin the addendum's size envelope (the ticket's
// numbers): notes ≤ 2000 chars, forbidden terms ≤ 200
// entries, tone sliders within their ranges.
const (
	MaxNotesChars       = 2000
	MaxForbiddenTerms   = 200
	MaxForbiddenBehav   = 200
	MaxVocabularyPairs  = 200
	HumorMin, HumorMax  = 0, 2
	SliderMin, SliderMax = -2, 2
)

// sliderKeys is the allowed tone_sliders set.
var sliderKeys = map[string][2]int{
	"humor":     {HumorMin, HumorMax},
	"formality": {SliderMin, SliderMax},
	"verbosity": {SliderMin, SliderMax},
}

// ValidationError is the 422 body: field + reason, matching
// the BOOP-273 error shape.
type ValidationError struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

func (e ValidationError) Error() string { return e.Field + ": " + e.Message }

// IsValidationError reports whether err is a ValidationError
// (the 422 shape the config PATCH handler renders).
func IsValidationError(err error) (ValidationError, bool) {
	var ve ValidationError
	if errors.As(err, &ve) {
		return ve, true
	}
	return ValidationError{}, false
}

func errf(format string, args ...any) error {
	return ValidationError{Field: "persona_addendum", Message: fmt.Sprintf(format, args...)}
}

// ValidateAddendum checks the decoded shape: allowed keys,
// entry counts, slider ranges, and the notes cap.
func ValidateAddendum(raw json.RawMessage) error {
	if len(raw) == 0 || string(raw) == "null" || string(raw) == "{}" {
		return nil
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return errf("not a JSON object: %v", err)
	}
	allowed := map[string]bool{
		"vocabulary_overrides": true,
		"forbidden_terms":      true,
		"forbidden_behaviors":  true,
		"tone_sliders":         true,
		"naming_conventions":   true,
		"notes":                true,
	}
	for k := range m {
		if !allowed[k] {
			return errf("unexpected key %q", k)
		}
	}
	if raw, ok := m["vocabulary_overrides"]; ok && string(raw) != "null" {
		var pairs []map[string]string
		if err := json.Unmarshal(raw, &pairs); err != nil {
			return errf("vocabulary_overrides must be an array of {from, to}")
		}
		if len(pairs) > MaxVocabularyPairs {
			return errf("vocabulary_overrides: %d entries, max %d", len(pairs), MaxVocabularyPairs)
		}
		for i, p := range pairs {
			if strings.TrimSpace(p["from"]) == "" || strings.TrimSpace(p["to"]) == "" {
				return errf("vocabulary_overrides[%d] needs both \"from\" and \"to\"", i)
			}
			if len(p) != 2 {
				return errf("vocabulary_overrides[%d] carries keys other than from/to", i)
			}
		}
	}
	if raw, ok := m["forbidden_terms"]; ok && string(raw) != "null" {
		var terms []string
		if err := json.Unmarshal(raw, &terms); err != nil {
			return errf("forbidden_terms must be an array of strings")
		}
		if len(terms) > MaxForbiddenTerms {
			return errf("forbidden_terms: %d entries, max %d", len(terms), MaxForbiddenTerms)
		}
		for i, s := range terms {
			if strings.TrimSpace(s) == "" {
				return errf("forbidden_terms[%d] must be a non-empty string", i)
			}
		}
	}
	if raw, ok := m["forbidden_behaviors"]; ok && string(raw) != "null" {
		var terms []string
		if err := json.Unmarshal(raw, &terms); err != nil {
			return errf("forbidden_behaviors must be an array of strings")
		}
		if len(terms) > MaxForbiddenBehav {
			return errf("forbidden_behaviors: %d entries, max %d", len(terms), MaxForbiddenBehav)
		}
		for i, s := range terms {
			if strings.TrimSpace(s) == "" {
				return errf("forbidden_behaviors[%d] must be a non-empty string", i)
			}
		}
	}
	if raw, ok := m["tone_sliders"]; ok && string(raw) != "null" {
		var sliders map[string]int
		if err := json.Unmarshal(raw, &sliders); err != nil {
			return errf("tone_sliders must be an object of numbers")
		}
		for k, v := range sliders {
			range_, ok := sliderKeys[k]
			if !ok {
				return errf("tone_sliders: unexpected key %q (allowed: humor, formality, verbosity)", k)
			}
			if v < range_[0] || v > range_[1] {
				return errf("tone_sliders.%s = %d, allowed %d..%d", k, v, range_[0], range_[1])
			}
		}
	}
	if raw, ok := m["naming_conventions"]; ok && string(raw) != "null" {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return errf("naming_conventions must be a string")
		}
	}
	if raw, ok := m["notes"]; ok && string(raw) != "null" {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return errf("notes must be a string")
		}
		if len(s) > MaxNotesChars {
			return errf("notes: %d chars, max %d", len(s), MaxNotesChars)
		}
	}
	return nil
}

// ValidatePersonaChoice checks the tier gate (291i/291d8):
// a tenant on `plan` may only pick a persona whose tier_min
// the plan covers. The plan ladder's order matches the
// pricing package.
func ValidatePersonaChoice(personaTierMin, plan string) error {
	if personaRank(plan) >= personaRank(personaTierMin) {
		return nil
	}
	return ValidationError{
		Field:   "persona_id",
		Message: fmt.Sprintf("persona requires %s tier or higher (plan is %s)", personaTierMin, plan),
	}
}

// personaRank orders the plan ladder; unknown plans rank
// lowest so a typo fails closed.
func personaRank(plan string) int {
	switch plan {
	case "solo":
		return 0
	case "power_solo":
		return 1
	case "team":
		return 2
	case "enterprise":
		return 3
	default:
		return -1
	}
}

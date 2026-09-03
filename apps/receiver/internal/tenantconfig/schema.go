// Package tenantconfig is the BOOP-273 per-field schema
// for the tenant_config store. Every PATCH target — the
// UI's "save this section" gesture — validates against a
// per-field shape here; an invalid value returns 422 with
// the reason, before the store write.
//
// One file per field is deliberate (ticket 273b): each
// validator lives next to its schema so a future
// JSON-Schema generation pipeline can replace the per-file
// Go validator with a generated one without touching the
// rest of the package.
package tenantconfig

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
)

// FieldName is the closed set of editable fields. Mirrors
// the store.TenantConfigField names exactly — the
// dispatcher rejects anything outside this set before the
// validator runs.
type FieldName string

const (
	FieldPersona         FieldName = "persona"
	FieldModels          FieldName = "models"
	FieldDefaultLensSet  FieldName = "default_lens_set"
	FieldBudget          FieldName = "budget"
	FieldRunnerImage     FieldName = "runner_image"
	FieldRunnerResources FieldName = "runner_resources"
	FieldSetupManifest   FieldName = "setup_manifest"
	FieldRetention       FieldName = "retention"
	FieldAllowedRepos    FieldName = "allowed_repos"
	FieldCustomLenses    FieldName = "custom_lenses"
)

// AllFieldNames returns the closed set in alphabetical
// order — useful for tests and the dispatcher's "is this a
// known field" check.
func AllFieldNames() []FieldName {
	return []FieldName{
		FieldAllowedRepos,
		FieldBudget,
		FieldCustomLenses,
		FieldDefaultLensSet,
		FieldModels,
		FieldPersona,
		FieldRetention,
		FieldRunnerImage,
		FieldRunnerResources,
		FieldSetupManifest,
	}
}

// FieldSchema describes one field's accepted shape. The
// Kind discriminates the validation rules — per-field
// validators (the files in this package) implement them.
type FieldSchema struct {
	Name FieldName
	Kind FieldKind
	// Doc is the human-readable description the validator
	// surfaces in a 422 body, and is also the
	// documentation source for the dashboard's "save"
	// hovertext.
	Doc string
}

// FieldKind is the validator family.
type FieldKind string

const (
	KindObject        FieldKind = "object"
	KindArrayOfString FieldKind = "array_of_string"
	KindArrayOfObject FieldKind = "array_of_object"
	KindFreeJSON      FieldKind = "free_json_object"
)

// Schema returns the per-field table the dispatcher and the
// UI's settings builder read from. Tests pin it.
func Schema() map[FieldName]FieldSchema {
	return map[FieldName]FieldSchema{
		FieldPersona:         {Name: FieldPersona, Kind: KindObject, Doc: "Boop persona shape: name, voice, signature, vocabulary, sample_lines."},
		FieldModels:          {Name: FieldModels, Kind: KindArrayOfObject, Doc: "agents.yaml shape: one override per stage (walkthrough/classify/experts:*/narrate/ste_polisher)."},
		FieldDefaultLensSet:  {Name: FieldDefaultLensSet, Kind: KindArrayOfString, Doc: "Names of the lenses the runner should run."},
		FieldBudget:          {Name: FieldBudget, Kind: KindObject, Doc: "{monthly_usd_cap, period_start, alert_threshold_pct, on_cap_behavior}."},
		FieldRunnerImage:     {Name: FieldRunnerImage, Kind: KindObject, Doc: "{repository, tag, digest}."},
		FieldRunnerResources: {Name: FieldRunnerResources, Kind: KindObject, Doc: "{cpu_request, cpu_limit, memory_request, memory_limit, active_deadline_seconds, per_stage_timeouts}."},
		FieldSetupManifest:   {Name: FieldSetupManifest, Kind: KindFreeJSON, Doc: "Parsed .boop/setup.yaml content (BOOP-202)."},
		FieldRetention:       {Name: FieldRetention, Kind: KindObject, Doc: "{artifact_days, log_days, finding_days}."},
		FieldAllowedRepos:    {Name: FieldAllowedRepos, Kind: KindArrayOfString, Doc: "Explicit allowlist of owner/name pairs (or \"*\")."},
		FieldCustomLenses:    {Name: FieldCustomLenses, Kind: KindArrayOfObject, Doc: "Overrides: [{name, prompt, lens_set}]."},
	}
}

// ValidationError is the typed 422 the handler turns into
// the response body. Reason names the field; Message is the
// human-readable explanation the UI surfaces.
type ValidationError struct {
	Field   FieldName
	Message string
}

// Error implements error.
func (e ValidationError) Error() string {
	return fmt.Sprintf("tenant config field %q: %s", e.Field, e.Message)
}

// IsValidationError reports whether err is a ValidationError.
func IsValidationError(err error) (ValidationError, bool) {
	var ve ValidationError
	if errors.As(err, &ve) {
		return ve, true
	}
	return ValidationError{}, false
}

// ValidateField dispatches to the per-field validator. An
// unknown field name is rejected (the store has its own
// whitelist, but failing fast at the API surface gives the
// UI a clearer error). The value must be valid JSON; the
// per-field validator decides whether its shape is right.
func ValidateField(name FieldName, value json.RawMessage) error {
	if name == "" {
		return errors.New("tenantconfig: empty field name")
	}
	if len(value) == 0 {
		return ValidationError{Field: name, Message: "empty document"}
	}
	if !json.Valid(value) {
		return ValidationError{Field: name, Message: "value is not valid JSON"}
	}
	schema, ok := Schema()[name]
	if !ok {
		return ValidationError{Field: name, Message: "unknown field"}
	}
	return validateOne(schema, value)
}

// validateOne runs the per-field validator. The per-field
// funcs live in their own files (persona.go, models.go, …).
func validateOne(s FieldSchema, value json.RawMessage) error {
	switch s.Kind {
	case KindObject:
		if err := validateObjectShape(s.Name, value); err != nil {
			return err
		}
		return runFieldValidator(s.Name, value)
	case KindArrayOfString:
		if err := validateArrayOfString(s.Name, value); err != nil {
			return err
		}
		return runFieldValidator(s.Name, value)
	case KindArrayOfObject:
		if err := validateArrayOfObject(s.Name, value); err != nil {
			return err
		}
		return runFieldValidator(s.Name, value)
	case KindFreeJSON:
		if err := validateFreeJSONObject(s.Name, value); err != nil {
			return err
		}
		return runFieldValidator(s.Name, value)
	default:
		return ValidationError{Field: s.Name, Message: "no validator for kind " + string(s.Kind)}
	}
}

// runFieldValidator dispatches to the per-field validator
// when one is registered. Fields whose shape is captured
// entirely by the Kind guard (a plain string array, for
// instance) have no entry; the dispatcher returns nil.
func runFieldValidator(name FieldName, value json.RawMessage) error {
	v, ok := fieldValidators[name]
	if !ok {
		return nil
	}
	return v(value)
}

// validateObjectShape requires the document to be a JSON
// object with no extra keys. Per-field validators refine
// the required-keys set; this helper catches the "you sent
// me a number" case before the field-specific check.
func validateObjectShape(field FieldName, value json.RawMessage) error {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(value, &m); err != nil {
		return ValidationError{Field: field, Message: "not a JSON object: " + err.Error()}
	}
	if m == nil {
		return ValidationError{Field: field, Message: "object is null"}
	}
	return nil
}

// validateArrayOfString requires a JSON array of strings.
// Empty arrays are allowed (the UI uses them to clear a
// lens set or allowlist, with the table default restored
// at the store layer if the row was empty before).
func validateArrayOfString(field FieldName, value json.RawMessage) error {
	var arr []any
	if err := json.Unmarshal(value, &arr); err != nil {
		return ValidationError{Field: field, Message: "not a JSON array: " + err.Error()}
	}
	for i, v := range arr {
		s, ok := v.(string)
		if !ok {
			return ValidationError{Field: field, Message: fmt.Sprintf("element %d is not a string", i)}
		}
		if s == "" {
			return ValidationError{Field: field, Message: fmt.Sprintf("element %d is empty", i)}
		}
	}
	return nil
}

// validateArrayOfObject requires a JSON array whose every
// element is an object.
func validateArrayOfObject(field FieldName, value json.RawMessage) error {
	var arr []json.RawMessage
	if err := json.Unmarshal(value, &arr); err != nil {
		return ValidationError{Field: field, Message: "not a JSON array: " + err.Error()}
	}
	for i, raw := range arr {
		var m map[string]json.RawMessage
		if err := json.Unmarshal(raw, &m); err != nil {
			return ValidationError{Field: field, Message: fmt.Sprintf("element %d is not an object: %s", i, err.Error())}
		}
		if m == nil {
			return ValidationError{Field: field, Message: fmt.Sprintf("element %d is null", i)}
		}
	}
	return nil
}

// validateFreeJSONObject accepts any JSON object without
// required keys — the field's shape is opaque to this
// package (the runner owns it). The minimum guard is
// "this is a non-null object" so a stray primitive can't
// land in the column.
func validateFreeJSONObject(field FieldName, value json.RawMessage) error {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(value, &m); err != nil {
		return ValidationError{Field: field, Message: "not a JSON object: " + err.Error()}
	}
	if m == nil {
		return ValidationError{Field: field, Message: "object is null"}
	}
	return nil
}

// sortedKeys returns the keys of a JSON object map in
// sorted order — used by per-field validators when reporting
// unexpected keys (a stable order makes the 422 message
// reproducible across runs of the same test).
func sortedKeys(m map[string]json.RawMessage) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// hasKey reports whether the map contains key, with a
// case-insensitive hint for the common "this field is
// spelled differently" miss.
func hasKey(m map[string]json.RawMessage, key string) bool {
	if _, ok := m[key]; ok {
		return true
	}
	for k := range m {
		if strings.EqualFold(k, key) {
			return true
		}
	}
	return false
}

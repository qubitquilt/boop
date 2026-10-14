package tenantconfig

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"
)

// validateModels: the agents.yaml shape — one entry per
// stage. The shape is intentionally simple today (just the
// stage name + a per-stage block) because the runner's
// agents.yaml is the canonical schema source; the receiver
// mirrors its top-level keys. The validator accepts any
// stage name the UI sends; the runner rejects unknown
// stages downstream with a clearer error than a 422 would.
func validateModels(value json.RawMessage) error {
	var arr []map[string]json.RawMessage
	if err := json.Unmarshal(value, &arr); err != nil {
		return ValidationError{Field: FieldModels, Message: "not a JSON array of objects: " + err.Error()}
	}
	for i, entry := range arr {
		if _, ok := entry["stage"]; !ok {
			return ValidationError{Field: FieldModels, Message: fmt.Sprintf("element %d missing required key \"stage\"", i)}
		}
		var s string
		if err := json.Unmarshal(entry["stage"], &s); err != nil || s == "" {
			return ValidationError{Field: FieldModels, Message: fmt.Sprintf("element %d: \"stage\" must be a non-empty string", i)}
		}
	}
	return nil
}

// validateDefaultSkillSet is a list of lens names. Empty
// array is legal (clear the override, runner defaults win).
func validateDefaultSkillSet(value json.RawMessage) error {
	return validateArrayOfString(FieldDefaultSkillSet, value)
}

// validateBudget: the spend-cap document.
// {monthly_usd_cap, period_start, alert_threshold_pct,
//
//	on_cap_behavior}. on_cap_behavior is the only string
//
// enum (the rest are numbers / dates).
func validateBudget(value json.RawMessage) error {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(value, &m); err != nil {
		return ValidationError{Field: FieldBudget, Message: "not a JSON object: " + err.Error()}
	}
	if m == nil {
		return ValidationError{Field: FieldBudget, Message: "object is null"}
	}
	if raw, ok := m["monthly_usd_cap"]; ok {
		var n float64
		if err := json.Unmarshal(raw, &n); err != nil || n < 0 {
			return ValidationError{Field: FieldBudget, Message: "\"monthly_usd_cap\" must be a non-negative number"}
		}
	}
	if raw, ok := m["period_start"]; ok {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil || s == "" {
			return ValidationError{Field: FieldBudget, Message: "\"period_start\" must be an ISO-8601 string"}
		}
	}
	if raw, ok := m["alert_threshold_pct"]; ok {
		var n float64
		if err := json.Unmarshal(raw, &n); err != nil || n < 0 || n > 100 {
			return ValidationError{Field: FieldBudget, Message: "\"alert_threshold_pct\" must be a number in [0, 100]"}
		}
	}
	if raw, ok := m["on_cap_behavior"]; ok {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return ValidationError{Field: FieldBudget, Message: "\"on_cap_behavior\" must be a string"}
		}
		switch s {
		case "pause", "continue", "continue_bill_overage":
		default:
			return ValidationError{Field: FieldBudget, Message: "\"on_cap_behavior\" must be one of pause|continue|continue_bill_overage"}
		}
	}
	allowed := map[string]bool{"monthly_usd_cap": true, "period_start": true, "alert_threshold_pct": true, "on_cap_behavior": true}
	for k := range m {
		if !allowed[k] {
			return ValidationError{Field: FieldBudget, Message: fmt.Sprintf("unexpected key %q", k)}
		}
	}
	return nil
}

// validateRunnerImage: {repository, tag, digest}. Tag
// MUST be non-empty (digest-only or "latest" is the
// runner's resolve rule; missing tag means "unset").
func validateRunnerImage(value json.RawMessage) error {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(value, &m); err != nil {
		return ValidationError{Field: FieldRunnerImage, Message: "not a JSON object: " + err.Error()}
	}
	if m == nil {
		return ValidationError{Field: FieldRunnerImage, Message: "object is null"}
	}
	if raw, ok := m["tag"]; ok {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil || s == "" {
			return ValidationError{Field: FieldRunnerImage, Message: "\"tag\" must be a non-empty string"}
		}
	}
	allowed := map[string]bool{"repository": true, "tag": true, "digest": true}
	for k := range m {
		if !allowed[k] {
			return ValidationError{Field: FieldRunnerImage, Message: fmt.Sprintf("unexpected key %q", k)}
		}
	}
	return nil
}

// validateRunnerResources: the runner pod's resource
// envelope. K8s quantity strings are opaque to the receiver
// (the runner validates them at submit time); we only
// require a non-null object with the expected keys.
func validateRunnerResources(value json.RawMessage) error {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(value, &m); err != nil {
		return ValidationError{Field: FieldRunnerResources, Message: "not a JSON object: " + err.Error()}
	}
	if m == nil {
		return ValidationError{Field: FieldRunnerResources, Message: "object is null"}
	}
	for _, key := range []string{"cpu_request", "cpu_limit", "memory_request", "memory_limit", "active_deadline_seconds", "per_stage_timeouts"} {
		if _, ok := m[key]; !ok {
			// Optional: the runner's defaults cover missing
			// fields, so a UI "leave blank" is fine. We
			// reject extras, not omissions.
			continue
		}
	}
	allowed := map[string]bool{"cpu_request": true, "cpu_limit": true, "memory_request": true, "memory_limit": true, "active_deadline_seconds": true, "per_stage_timeouts": true}
	for k := range m {
		if !allowed[k] {
			return ValidationError{Field: FieldRunnerResources, Message: fmt.Sprintf("unexpected key %q", k)}
		}
	}
	return nil
}

// validateSetupManifest: the parsed .boop/setup.yaml
// content. Shape is owned by the runner (BOOP-8); the
// receiver only requires a non-null object.
func validateSetupManifest(value json.RawMessage) error {
	return validateFreeJSONObject(FieldSetupManifest, value)
}

// validateRetention: {artifact_days, log_days,
// finding_days}. All three optional; the runner's
// defaults cover them. We reject extras.
func validateRetention(value json.RawMessage) error {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(value, &m); err != nil {
		return ValidationError{Field: FieldRetention, Message: "not a JSON object: " + err.Error()}
	}
	if m == nil {
		return ValidationError{Field: FieldRetention, Message: "object is null"}
	}
	for _, key := range []string{"artifact_days", "log_days", "finding_days"} {
		if raw, ok := m[key]; ok {
			var n float64
			if err := json.Unmarshal(raw, &n); err != nil || n < 0 {
				return ValidationError{Field: FieldRetention, Message: fmt.Sprintf("\"%s\" must be a non-negative number", key)}
			}
		}
	}
	allowed := map[string]bool{"artifact_days": true, "log_days": true, "finding_days": true}
	for k := range m {
		if !allowed[k] {
			return ValidationError{Field: FieldRetention, Message: fmt.Sprintf("unexpected key %q", k)}
		}
	}
	return nil
}

// validateAllowedRepos: array of "owner/name" strings, or
// the single wildcard "*". "*" alone clears all
// restrictions; per-repo entries pin individual PRs.
func validateAllowedRepos(value json.RawMessage) error {
	var arr []any
	if err := json.Unmarshal(value, &arr); err != nil {
		return ValidationError{Field: FieldAllowedRepos, Message: "not a JSON array: " + err.Error()}
	}
	if len(arr) == 0 {
		return ValidationError{Field: FieldAllowedRepos, Message: "array must not be empty (use [\"*\"] for the wildcard)"}
	}
	for i, v := range arr {
		s, ok := v.(string)
		if !ok || s == "" {
			return ValidationError{Field: FieldAllowedRepos, Message: fmt.Sprintf("element %d must be a non-empty string", i)}
		}
		if s != "*" {
			// Exactly one "/" separator — owner/name, not
			// "owner/name/extra" or "owner" alone.
			parts := strings.Split(s, "/")
			if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
				return ValidationError{Field: FieldAllowedRepos, Message: fmt.Sprintf("element %d must be \"owner/name\" or \"*\", got %q", i, s)}
			}
		}
	}
	return nil
}

// MaxCustomLenses bounds how many lenses one tenant may
// author. The per-review dispatch ceiling is enforced by the
// runner (BOOP-341: authored lenses count against the tier
// quota), so this cap is a storage bound, not a spend bound —
// it stops one tenant's document from growing without limit
// while staying well above any realistic panel (the Enterprise
// quota is 12).
//
// Naming: the wire field and the DB column are `custom_skills`
// (and `FieldCustomSkills`) and stay that way — renaming them
// would break every stored tenant. Every identifier introduced
// by BOOP-341 says "lens", because that is what the tenant is
// authoring. So: `custom_skills` on the wire, "lens" in the
// new code and in every message the tenant reads.
const MaxCustomLenses = 25

// MaxCustomLensNameChars bounds the lens name, counted in
// Unicode code points so it means the same thing on the Go side
// and in the zod mirror. Byte length would reject a name the
// console accepts.
const MaxCustomLensNameChars = 64

// customLensKeys is the v2 entry shape. Unknown keys are
// rejected, matching every other object field (budget,
// runner_image, retention, persona) rather than custom_skills'
// pre-BOOP-341 leniency.
var customLensKeys = map[string]bool{
	"name": true, "prompt": true, "model": true, "temperature": true,
}

// validateCustomSkills: array of tenant-authored review lenses.
// BOOP-341 made `prompt` required — the runner has always
// skipped a prompt-less entry, so accepting one produced a
// lens the tenant could see saved and never dispatch, with no
// error anywhere. It added first-class `model` and
// `temperature`, dropped the dead `skill_set` key, and closed
// the unknown-key, duplicate-name, and unbounded-count gaps.
//
// The model id is shape-checked only, never resolved against a
// catalog: the receiver has no static allowlist (an id is
// proven by the live `models/test` probe), which is the same
// posture validateModels takes for a stage's model.
func validateCustomSkills(value json.RawMessage) error {
	var arr []map[string]json.RawMessage
	if err := json.Unmarshal(value, &arr); err != nil {
		return ValidationError{Field: FieldCustomSkills, Message: "not a JSON array of objects: " + err.Error()}
	}
	if len(arr) > MaxCustomLenses {
		return ValidationError{Field: FieldCustomSkills, Message: fmt.Sprintf("%d lenses, max %d", len(arr), MaxCustomLenses)}
	}
	seen := make(map[string]int, len(arr))
	for i, entry := range arr {
		for k := range entry {
			if !customLensKeys[k] {
				return ValidationError{Field: FieldCustomSkills, Message: fmt.Sprintf("element %d: unexpected key %q", i, k)}
			}
		}
		var name string
		if raw, ok := entry["name"]; !ok {
			return ValidationError{Field: FieldCustomSkills, Message: fmt.Sprintf("element %d missing required key \"name\"", i)}
		} else if err := json.Unmarshal(raw, &name); err != nil || strings.TrimSpace(name) == "" {
			return ValidationError{Field: FieldCustomSkills, Message: fmt.Sprintf("element %d: \"name\" must be a non-empty string", i)}
		}
		// The name is the dispatch key and the telemetry `lens`
		// value, so a stored name that differs from its trimmed form
		// would make the row the tenant sees disagree with the row
		// the run reports. Reject rather than normalize: a padded
		// name is a mistake worth surfacing, and migrateV34 already
		// trimmed every stored row (so nothing legitimate is padded).
		// The console trims before it sends, so only a direct API
		// client can reach this.
		if trimmed := strings.TrimSpace(name); trimmed != name {
			return ValidationError{Field: FieldCustomSkills, Message: fmt.Sprintf("element %d: \"name\" %q has leading or trailing whitespace", i, name)}
		}
		if utf8.RuneCountInString(name) > MaxCustomLensNameChars {
			return ValidationError{Field: FieldCustomSkills, Message: fmt.Sprintf("element %d: \"name\" is capped at %d chars", i, MaxCustomLensNameChars)}
		}
		if first, dup := seen[name]; dup {
			return ValidationError{Field: FieldCustomSkills, Message: fmt.Sprintf("element %d: duplicate name %q (first seen at element %d)", i, name, first)}
		}
		seen[name] = i
		// The prompt is the lens. Without one the runner skips
		// the entry entirely (parseCustomSkillsDoc), so a
		// prompt-less lens is a lens that silently never runs.
		var prompt string
		if raw, ok := entry["prompt"]; !ok {
			return ValidationError{Field: FieldCustomSkills, Message: fmt.Sprintf("element %d (%s) missing required key \"prompt\"", i, name)}
		} else if err := json.Unmarshal(raw, &prompt); err != nil || strings.TrimSpace(prompt) == "" {
			return ValidationError{Field: FieldCustomSkills, Message: fmt.Sprintf("element %d (%s): \"prompt\" must be a non-empty string", i, name)}
		}
		if raw, ok := entry["model"]; ok {
			var model string
			if err := json.Unmarshal(raw, &model); err != nil || strings.TrimSpace(model) == "" {
				return ValidationError{Field: FieldCustomSkills, Message: fmt.Sprintf("element %d (%s): \"model\" must be a non-empty string", i, name)}
			}
		}
		if raw, ok := entry["temperature"]; ok {
			// `null` decodes into a float64 without error and leaves
			// it zero, so it would slip through as a valid 0. The zod
			// mirror rejects it; say no here too or the two disagree.
			if isJSONNull(raw) {
				return ValidationError{Field: FieldCustomSkills, Message: fmt.Sprintf("element %d (%s): \"temperature\" must be a number in [0, 2]", i, name)}
			}
			var t float64
			if err := json.Unmarshal(raw, &t); err != nil || t < 0 || t > 2 {
				// The same [0, 2] band the runner's agents.yaml
				// loader enforces (loadAgentSettings).
				return ValidationError{Field: FieldCustomSkills, Message: fmt.Sprintf("element %d (%s): \"temperature\" must be a number in [0, 2]", i, name)}
			}
		}
	}
	return nil
}

// isJSONNull reports whether a raw JSON value is the `null`
// literal. json.Unmarshal treats null as "leave the target
// alone" for every type, so a null is otherwise indistinguishable
// from an absent key.
func isJSONNull(raw json.RawMessage) bool {
	return strings.TrimSpace(string(raw)) == "null"
}

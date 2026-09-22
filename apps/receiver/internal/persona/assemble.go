// Package persona assembles the persona bundle a review Job
// runs under (BOOP-291d): the platform persona body plus the
// tenant's organization-specific addendum, resolved into the
// final prompt document the runner consumes via
// BOOP_PERSONA_JSON.
//
// The four-step addendum algorithm (per the ticket):
//
//  1. vocabulary_overrides → soft_rules sentences
//     ("Use 'X' instead of 'Y' unless quoting user text.")
//  2. forbidden terms/behaviors → addendum_constraints
//     (the runner reads them verbatim)
//  3. tone_sliders → guidance notes with named levels
//  4. naming_conventions/notes → addendum_guidance
//     ("honor, but it does not override the hard_rules")
//
// The persona's hard_rules survive every mutation (291g):
// the assembled document carries them verbatim in the
// hard_rules list, and the runner feeds them as a dedicated
// <hard_rules> block the LLM is told to honor above all
// other context.
package persona

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// DefaultPersonaSlug is what a NULL persona_id resolves to
// (the direct voice — the current homelab behavior).
const DefaultPersonaSlug = "direct"

// Addendum is the tenant-side persona_addendum document
// (BOOP-291i's validation lives in ValidateAddendum).
type Addendum struct {
	VocabularyOverrides []map[string]string `json:"vocabulary_overrides,omitempty"`
	ForbiddenTerms      []string            `json:"forbidden_terms,omitempty"`
	ForbiddenBehaviors  []string            `json:"forbidden_behaviors,omitempty"`
	ToneSliders         map[string]int      `json:"tone_sliders,omitempty"`
	NamingConventions   string              `json:"naming_conventions,omitempty"`
	Notes               string              `json:"notes,omitempty"`
}

// Bundle is the assembled persona the Job env carries.
type Bundle struct {
	// Slug is the resolved persona id (the picker shows
	// what the runner ran against).
	Slug string `json:"slug"`
	// Body is the persona document (hard/soft rules,
	// slots, sample lines) — the base of the resolution.
	Body json.RawMessage `json:"body"`
	// Addendum is the raw tenant addendum, separately
	// visible to the runner for logging.
	Addendum json.RawMessage `json:"addendum,omitempty"`
	// Resolved is the final prompt document: body with the
	// honored addendum slots filled in.
	Resolved json.RawMessage `json:"resolved"`
}

// personaDoc mirrors the persona body's JSONB shape (the
// fields assembly mutates).
type personaDoc struct {
	Name          string   `json:"name"`
	Voice         string   `json:"voice,omitempty"`
	Signature     string   `json:"signature,omitempty"`
	Vocabulary    []string `json:"vocabulary,omitempty"`
	SampleLines   map[string][]string `json:"sample_lines,omitempty"`
	HardRules     []string `json:"hard_rules,omitempty"`
	SoftRules     []string `json:"soft_rules,omitempty"`
	AddendumSlots map[string]bool `json:"addendum_slots,omitempty"`

	// Assembly outputs (absent in the stored body).
	AddendumConstraints []string `json:"addendum_constraints,omitempty"`
	AddendumGuidance    []string `json:"addendum_guidance,omitempty"`
}

// Assemble resolves the persona bundle for one tenant:
// persona row + addendum → final prompt document. A missing
// persona_id falls back to DefaultPersonaSlug; an unknown
// slug surfaces store.ErrUnknownPersona (the jobbuilder maps
// that to the default rather than failing the review).
func Assemble(ctx context.Context, st *store.Store, tenantID, slug string) (Bundle, error) {
	if slug == "" {
		slug = DefaultPersonaSlug
	}
	p, err := st.GetPersona(ctx, slug)
	if err != nil {
		return Bundle{}, fmt.Errorf("persona: load %q: %w", slug, err)
	}
	var doc personaDoc
	if err := json.Unmarshal(p.Body, &doc); err != nil {
		return Bundle{}, fmt.Errorf("persona: decode body %q: %w", slug, err)
	}

	cfg, err := st.GetTenantConfig(ctx, tenantID)
	if err != nil && err != store.ErrUnknownTenantConfig {
		return Bundle{}, fmt.Errorf("persona: load config: %w", err)
	}
	addendum := cfg.PersonaAddendum

	resolved := doc
	if len(addendum) > 0 {
		var a Addendum
		if err := json.Unmarshal(addendum, &a); err != nil {
			return Bundle{}, fmt.Errorf("persona: decode addendum: %w", err)
		}
		applyAddendum(&resolved, a)
	}

	out, err := json.Marshal(resolved)
	if err != nil {
		return Bundle{}, fmt.Errorf("persona: encode resolved: %w", err)
	}
	return Bundle{
		Slug:     slug,
		Body:     p.Body,
		Addendum: addendum,
		Resolved: out,
	}, nil
}

// applyAddendum mutates the resolved document per the
// four-step algorithm. Only slots the persona honors are
// applied — a direct persona's addendum notes land, its
// tone sliders do not.
func applyAddendum(d *personaDoc, a Addendum) {
	slots := d.AddendumSlots
	honors := func(k string) bool { return slots[k] }

	if honors("vocabulary_overrides") {
		for _, v := range a.VocabularyOverrides {
			from, to := v["from"], v["to"]
			if from == "" || to == "" {
				continue
			}
			d.SoftRules = append(d.SoftRules,
				fmt.Sprintf("Use '%s' instead of '%s' unless quoting user text.", to, from))
		}
	}
	if honors("forbidden_terms") || honors("forbidden_behaviors") {
		d.AddendumConstraints = append(d.AddendumConstraints, a.ForbiddenTerms...)
		d.AddendumConstraints = append(d.AddendumConstraints, a.ForbiddenBehaviors...)
	}
	if honors("tone_sliders") && len(a.ToneSliders) > 0 {
		if v, ok := a.ToneSliders["humor"]; ok {
			d.AddendumGuidance = append(d.AddendumGuidance, "Humor: "+humorLabel(v))
		}
		if v, ok := a.ToneSliders["formality"]; ok {
			d.AddendumGuidance = append(d.AddendumGuidance, "Formality: "+sliderLabel(v, []string{"very casual", "casual", "neutral", "formal", "very formal"}))
		}
		if v, ok := a.ToneSliders["verbosity"]; ok {
			d.AddendumGuidance = append(d.AddendumGuidance, "Verbosity: "+sliderLabel(v, []string{"terse", "concise", "standard", "detailed", "very detailed"}))
		}
	}
	var guidance []string
	if honors("naming_conventions") && strings.TrimSpace(a.NamingConventions) != "" {
		guidance = append(guidance, "Naming conventions: "+a.NamingConventions)
	}
	if honors("notes") && strings.TrimSpace(a.Notes) != "" {
		guidance = append(guidance, "Notes: "+a.Notes)
	}
	d.AddendumGuidance = append(d.AddendumGuidance, guidance...)
}

// humorLabel names the humor slider's levels (0..2).
func humorLabel(v int) string {
	switch v {
	case 0:
		return "0 (off; do not make jokes)"
	case 1:
		return "1 (light; dad jokes permitted)"
	case 2:
		return "2 (on; dad jokes explicitly allowed)"
	default:
		return fmt.Sprintf("%d", v)
	}
}

// sliderLabel names a -2..2 slider against its level words.
func sliderLabel(v int, levels []string) string {
	idx := v + 2
	if idx < 0 {
		idx = 0
	}
	if idx >= len(levels) {
		idx = len(levels) - 1
	}
	return fmt.Sprintf("%d (%s)", v, levels[idx])
}

// HardRules extracts the persona's hard rules for the
// runner's <hard_rules> block (291g).
func HardRules(body json.RawMessage) ([]string, error) {
	var doc personaDoc
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, err
	}
	return doc.HardRules, nil
}

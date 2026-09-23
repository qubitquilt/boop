package persona

// Tests for the BOOP-291 assembly + validation (291j).

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// fixture map mirrors personas.FS's shape without the embed
// (the store seed test covers the embed path).
func fixtures(t *testing.T) map[string][]byte {
	t.Helper()
	return map[string][]byte{
		"direct": []byte(`{
			"name": "Boop", "voice": "terse", "signature": "Boop",
			"hard_rules": ["Every finding names a path and a line.", "No humor."],
			"soft_rules": ["Short sentences."],
			"addendum_slots": {"naming_conventions": true, "notes": true}
		}`),
		"lighthearted": []byte(`{
			"name": "Boop", "voice": "warm",
			"hard_rules": ["Every finding names a path and a line."],
			"soft_rules": ["Light humor is on by default."],
			"addendum_slots": {"vocabulary_overrides": true, "forbidden_terms": true,
				"forbidden_behaviors": true, "tone_sliders": true,
				"naming_conventions": true, "notes": true}
		}`),
		"formal": []byte(`{
			"name": "Boop", "voice": "neutral",
			"hard_rules": ["Every finding names a path and a line."],
			"soft_rules": ["No contractions."],
			"addendum_slots": {"vocabulary_overrides": true, "naming_conventions": true, "notes": true}
		}`),
	}
}

func newPersonaStore(t *testing.T) *store.Store {
	t.Helper()
	s := storetest.Open(t)
	if err := s.SeedPersonas(context.Background(), fixtures(t)); err != nil {
		t.Fatalf("seed personas: %v", err)
	}
	return s
}

// A direct persona + empty addendum resolves to the body
// verbatim (no slots fired, no assembly outputs).
func TestAssemble_DirectVerbatim(t *testing.T) {
	s := newPersonaStore(t)
	if _, err := s.UpsertTenant(context.Background(), store.Tenant{ID: "acme", DisplayName: "acme", Plan: store.PlanSolo, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	b, err := Assemble(context.Background(), s, "acme", "")
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}
	if b.Slug != DefaultPersonaSlug {
		t.Errorf("slug = %q, want %q", b.Slug, DefaultPersonaSlug)
	}
	var doc personaDoc
	if err := json.Unmarshal(b.Resolved, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.AddendumConstraints) != 0 || len(doc.AddendumGuidance) != 0 {
		t.Errorf("empty addendum must not mutate the body: %+v", doc)
	}
	if len(doc.HardRules) != 2 {
		t.Errorf("hard rules = %v", doc.HardRules)
	}
}

// The exit-criterion case: lighthearted + humor 1 vs humor 0
// flips the guidance; forbidden behaviors land in
// addendum_constraints; hard rules survive.
func TestAssemble_LightheartedAddendum(t *testing.T) {
	s := newPersonaStore(t)
	if _, err := s.UpsertTenant(context.Background(), store.Tenant{ID: "acme", DisplayName: "acme", Plan: store.PlanSolo, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}

	resolve := func(humor int) personaDoc {
		t.Helper()
		add, _ := json.Marshal(Addendum{
			ForbiddenBehaviors: []string{"dad jokes"},
			ToneSliders:        map[string]int{"humor": humor},
		})
		cfg := store.DefaultTenantConfig("acme")
		cfg.PersonaID = "lighthearted"
		cfg.PersonaAddendum = add
		if _, err := s.UpsertTenantConfig(context.Background(), cfg); err != nil {
			t.Fatalf("config: %v", err)
		}
		b, err := Assemble(context.Background(), s, "acme", "lighthearted")
		if err != nil {
			t.Fatalf("assemble: %v", err)
		}
		var doc personaDoc
		if err := json.Unmarshal(b.Resolved, &doc); err != nil {
			t.Fatal(err)
		}
		return doc
	}

	on := resolve(1)
	off := resolve(0)

	if !containsPrefix(on.AddendumGuidance, "Humor: 1") {
		t.Errorf("humor 1 guidance = %v", on.AddendumGuidance)
	}
	if !containsPrefix(off.AddendumGuidance, "Humor: 0") {
		t.Errorf("humor 0 guidance = %v", off.AddendumGuidance)
	}
	if !contains(off.AddendumConstraints, "dad jokes") {
		t.Errorf("constraints = %v, want dad jokes", off.AddendumConstraints)
	}
	// The humor flip must not touch the hard rules.
	if len(on.HardRules) != 1 || on.HardRules[0] != "Every finding names a path and a line." {
		t.Errorf("hard rules mutated: %v", on.HardRules)
	}
}

// Formal + naming convention lands in addendum_guidance.
func TestAssemble_FormalNamingConvention(t *testing.T) {
	s := newPersonaStore(t)
	if _, err := s.UpsertTenant(context.Background(), store.Tenant{ID: "acme", DisplayName: "acme", Plan: store.PlanSolo, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	add, _ := json.Marshal(Addendum{NamingConventions: "use `service-name` not `svc`"})
	cfg := store.DefaultTenantConfig("acme")
	cfg.PersonaID = "formal"
	cfg.PersonaAddendum = add
	if _, err := s.UpsertTenantConfig(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	b, err := Assemble(context.Background(), s, "acme", "formal")
	if err != nil {
		t.Fatal(err)
	}
	var doc personaDoc
	if err := json.Unmarshal(b.Resolved, &doc); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, g := range doc.AddendumGuidance {
		if strings.Contains(g, "service-name") {
			found = true
		}
	}
	if !found {
		t.Errorf("guidance = %v, want the naming convention", doc.AddendumGuidance)
	}
}

// Slots gate the addendum: direct ignores tone sliders.
func TestAssemble_SlotsGateAddendum(t *testing.T) {
	s := newPersonaStore(t)
	if _, err := s.UpsertTenant(context.Background(), store.Tenant{ID: "acme", DisplayName: "acme", Plan: store.PlanSolo, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	add, _ := json.Marshal(Addendum{ToneSliders: map[string]int{"humor": 2}, Notes: "always mention the linter"})
	cfg := store.DefaultTenantConfig("acme")
	cfg.PersonaID = "direct"
	cfg.PersonaAddendum = add
	if _, err := s.UpsertTenantConfig(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	b, err := Assemble(context.Background(), s, "acme", "direct")
	if err != nil {
		t.Fatal(err)
	}
	var doc personaDoc
	if err := json.Unmarshal(b.Resolved, &doc); err != nil {
		t.Fatal(err)
	}
	for _, g := range doc.AddendumGuidance {
		if strings.HasPrefix(g, "Humor:") {
			t.Errorf("direct persona must ignore tone sliders: %v", doc.AddendumGuidance)
		}
	}
	if !contains(doc.AddendumGuidance, "Notes: always mention the linter") {
		t.Errorf("direct persona honors notes: %v", doc.AddendumGuidance)
	}
}

// The tier gate: a solo tenant cannot pick a team persona.
func TestValidatePersonaChoice_TierGate(t *testing.T) {
	if err := ValidatePersonaChoice("solo", "solo"); err != nil {
		t.Errorf("solo on solo: %v", err)
	}
	if err := ValidatePersonaChoice("team", "solo"); err == nil {
		t.Error("solo tenant picking a team persona must 422")
	}
	if err := ValidatePersonaChoice("team", "enterprise"); err != nil {
		t.Errorf("enterprise picking team: %v", err)
	}
}

// The addendum validator's caps and ranges.
func TestValidateAddendum(t *testing.T) {
	if err := ValidateAddendum(json.RawMessage(`{}`)); err != nil {
		t.Errorf("empty addendum: %v", err)
	}
	bad := `{"tone_sliders": {"humor": 5}}`
	if err := ValidateAddendum(json.RawMessage(bad)); err == nil {
		t.Error("humor 5 must be rejected")
	}
	bad = `{"unexpected": true}`
	if err := ValidateAddendum(json.RawMessage(bad)); err == nil {
		t.Error("unknown key must be rejected")
	}
	long := strings.Repeat("x", MaxNotesChars+1)
	bad = `{"notes": "` + long + `"}`
	if err := ValidateAddendum(json.RawMessage(bad)); err == nil {
		t.Error("notes over 2000 chars must be rejected")
	}
	many := make([]string, MaxForbiddenTerms+1)
	for i := range many {
		many[i] = "term"
	}
	raw, _ := json.Marshal(map[string][]string{"forbidden_terms": many})
	if err := ValidateAddendum(raw); err == nil {
		t.Error("over 200 forbidden terms must be rejected")
	}
}

func contains(list []string, want string) bool {
	for _, s := range list {
		if s == want {
			return true
		}
	}
	return false
}

func containsPrefix(list []string, prefix string) bool {
	for _, s := range list {
		if strings.HasPrefix(s, prefix) {
			return true
		}
	}
	return false
}

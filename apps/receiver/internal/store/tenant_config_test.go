package store

// BOOP-270: the tenant_config store tests. The exit
// criterion lives here: the seed row reads back, a
// single-field patch replaces its subtree without touching
// the rest of the row, and the audit trail records the
// actor + diff.

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

// seedConfigTenant writes the tenants row the FK needs.
func seedConfigTenant(t *testing.T, s *Store, id string) {
	t.Helper()
	if _, err := s.UpsertTenant(context.Background(), Tenant{
		ID: id, DisplayName: id, Plan: PlanSolo, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant %s: %v", id, err)
	}
}

// BOOP-270: a missing row is the unknown sentinel, not an
// error-shaped default — callers decide whether to build
// one via DefaultTenantConfig.
func TestTenantConfig_GetUnknown(t *testing.T) {
	s := newTestStore(t)
	if _, err := s.GetTenantConfig(context.Background(), "ghost"); !errors.Is(err, ErrUnknownTenantConfig) {
		t.Fatalf("err = %v, want ErrUnknownTenantConfig", err)
	}
}

// BOOP-270: the default row round-trips — the Boop persona
// parses, the allowlist is the wildcard, and every override
// document is present-but-empty so the runner's built-ins
// win.
func TestTenantConfig_DefaultRoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedConfigTenant(t, s, "acme")

	got, err := s.UpsertTenantConfig(ctx, DefaultTenantConfig("acme"))
	if err != nil {
		t.Fatalf("upsert default: %v", err)
	}
	if got.TenantID != "acme" {
		t.Errorf("tenant_id = %q", got.TenantID)
	}
	var persona struct {
		Name        string `json:"name"`
		Voice       string `json:"voice"`
		SampleLines struct {
			TLDROpeners []string `json:"tldr_openers"`
		} `json:"sample_lines"`
	}
	if err := json.Unmarshal(got.Persona, &persona); err != nil {
		t.Fatalf("persona decode: %v", err)
	}
	if persona.Name != "Boop" || len(persona.SampleLines.TLDROpeners) == 0 {
		t.Errorf("persona = %s", got.Persona)
	}
	if len(got.AllowedRepos) != 1 || got.AllowedRepos[0] != "*" {
		t.Errorf("allowed_repos = %v, want [\"*\"]", got.AllowedRepos)
	}
	var budget map[string]any
	if err := json.Unmarshal(got.Budget, &budget); err != nil || len(budget) != 0 {
		t.Errorf("budget = %s (err=%v), want {}", got.Budget, err)
	}
	if got.UpdatedBy != "system" {
		t.Errorf("updated_by = %q, want system", got.UpdatedBy)
	}
	if got.UpdatedAt.IsZero() {
		t.Error("updated_at not stamped")
	}

	// Get reads the same row back.
	again, err := s.GetTenantConfig(ctx, "acme")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if string(again.Persona) != string(got.Persona) {
		t.Errorf("persona mismatch after get: %s vs %s", again.Persona, got.Persona)
	}
}

// BOOP-270 exit criterion: a patch on one field replaces
// that subtree and nothing else, and the audit row records
// the actor + the old/new diff.
func TestTenantConfig_PatchField(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedConfigTenant(t, s, "acme")
	if _, err := s.UpsertTenantConfig(ctx, DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}
	before, err := s.GetTenantConfig(ctx, "acme")
	if err != nil {
		t.Fatalf("get before: %v", err)
	}

	newPersona := json.RawMessage(`{
		"name": "Boop",
		"voice": "deadpan terrier: dry one-liners, zero flourishes",
		"signature": "— B.",
		"vocabulary": ["dry", "terse"],
		"sample_lines": {"tldr_openers": ["Noted."]}
	}`)
	got, err := s.PatchTenantConfigField(ctx, "acme", FieldPersona, newPersona, "alice", "")
	if err != nil {
		t.Fatalf("patch: %v", err)
	}

	// The persona subtree is replaced...
	var persona struct {
		Name  string `json:"name"`
		Voice string `json:"voice"`
	}
	if err := json.Unmarshal(got.Persona, &persona); err != nil {
		t.Fatalf("decode patched persona: %v", err)
	}
	if persona.Voice != "deadpan terrier: dry one-liners, zero flourishes" {
		t.Errorf("persona.voice = %q, patch did not land", persona.Voice)
	}
	// ...and the rest of the row is untouched.
	if string(got.Budget) != string(before.Budget) {
		t.Errorf("budget changed by a persona patch: %s -> %s", before.Budget, got.Budget)
	}
	if string(got.Models) != string(before.Models) {
		t.Errorf("models changed by a persona patch")
	}
	if len(got.AllowedRepos) != 1 || got.AllowedRepos[0] != "*" {
		t.Errorf("allowed_repos changed: %v", got.AllowedRepos)
	}
	if got.UpdatedBy != "alice" {
		t.Errorf("updated_by = %q, want alice", got.UpdatedBy)
	}
	if !got.UpdatedAt.After(before.UpdatedAt) && got.UpdatedAt.Equal(before.UpdatedAt) {
		t.Errorf("updated_at = %v, want stamped after the patch", got.UpdatedAt)
	}

	// The audit row: action, actor, target, and the old/new
	// diff (old carries the seeded Boop persona, new the
	// terrier).
	events, err := s.ListAuditEvents(ctx, 10)
	if err != nil {
		t.Fatalf("list audit: %v", err)
	}
	var found *AuditEvent
	for i := range events {
		if events[i].Action == "config.persona.update" {
			found = &events[i]
			break
		}
	}
	if found == nil {
		t.Fatal("no config.persona.update audit row")
	}
	if found.Actor != "alice" || found.TargetID != "acme" {
		t.Errorf("audit actor/target = %q/%q, want alice/acme", found.Actor, found.TargetID)
	}
	var details struct {
		Field string            `json:"field"`
		Patch []json.RawMessage `json:"patch"`
		IP    string            `json:"ip"`
	}
	if err := json.Unmarshal([]byte(found.Details), &details); err != nil {
		t.Fatalf("decode audit details: %v", err)
	}
	if details.Field != "persona" {
		t.Errorf("audit field = %q", details.Field)
	}
	if len(details.Patch) == 0 {
		t.Errorf("audit patch = [], want at least one RFC 6902 op")
	}
	// Every op is either a "remove" of a key the new doc
	// omits (voice / signature / vocabulary / sample_lines
	// disappear in the terrier patch) or an "add" / "replace"
	// carrying the new value.
	for _, raw := range details.Patch {
		var op struct {
			Op string `json:"op"`
		}
		if err := json.Unmarshal(raw, &op); err != nil {
			t.Errorf("audit op decode: %v", err)
		}
		switch op.Op {
		case "add", "remove", "replace":
		default:
			t.Errorf("audit op = %q, want add|remove|replace", op.Op)
		}
	}
}

// BOOP-270: object fields MERGE — a patch that names one
// key keeps the rest of the document. (The full-replace
// gesture is UpsertTenantConfig; the patch is a merge.)
func TestTenantConfig_PatchMergesObjects(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedConfigTenant(t, s, "acme")
	if _, err := s.UpsertTenantConfig(ctx, DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}

	if _, err := s.PatchTenantConfigField(ctx, "acme", FieldBudget,
		json.RawMessage(`{"monthly_usd_cap": 250, "on_cap_behavior": "pause"}`), "bob", ""); err != nil {
		t.Fatalf("patch budget: %v", err)
	}
	// A second patch on a different key of the same
	// document must not lose the first write.
	if _, err := s.PatchTenantConfigField(ctx, "acme", FieldBudget,
		json.RawMessage(`{"alert_threshold_pct": 80}`), "bob", ""); err != nil {
		t.Fatalf("patch budget again: %v", err)
	}

	got, err := s.GetTenantConfig(ctx, "acme")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	var budget map[string]any
	if err := json.Unmarshal(got.Budget, &budget); err != nil {
		t.Fatalf("decode budget: %v", err)
	}
	for _, key := range []string{"monthly_usd_cap", "on_cap_behavior", "alert_threshold_pct"} {
		if _, ok := budget[key]; !ok {
			t.Errorf("budget missing %q after two patches: %s", key, got.Budget)
		}
	}
}

// Array fields replace wholesale (merge-patch semantics for
// arrays) — the UI's "save this list" gesture.
func TestTenantConfig_PatchReplacesArrays(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedConfigTenant(t, s, "acme")
	if _, err := s.UpsertTenantConfig(ctx, DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}

	got, err := s.PatchTenantConfigField(ctx, "acme", FieldAllowedRepos,
		json.RawMessage(`["acme/boop", "acme/infra"]`), "carol", "")
	if err != nil {
		t.Fatalf("patch allowed_repos: %v", err)
	}
	if len(got.AllowedRepos) != 2 || got.AllowedRepos[0] != "acme/boop" {
		t.Errorf("allowed_repos = %v, want the replacement list", got.AllowedRepos)
	}
}

// A PATCH on a tenant with no config row yet creates the row
// from the table defaults and applies the patch — the
// update is never lost to a missing row.
func TestTenantConfig_PatchCreatesMissingRow(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedConfigTenant(t, s, "acme")

	got, err := s.PatchTenantConfigField(ctx, "acme", FieldDefaultSkillSet,
		json.RawMessage(`["code-quality", "regression-hunter"]`), "dave", "")
	if err != nil {
		t.Fatalf("patch: %v", err)
	}
	if len(got.DefaultSkillSet) != 2 {
		t.Errorf("default_skill_set = %v, want the patched list", got.DefaultSkillSet)
	}
	// The untouched columns carry the table defaults.
	var persona map[string]any
	if err := json.Unmarshal(got.Persona, &persona); err != nil || len(persona) != 0 {
		t.Errorf("persona = %s, want the {} default", got.Persona)
	}
	if len(got.AllowedRepos) != 1 || got.AllowedRepos[0] != "*" {
		t.Errorf("allowed_repos = %v, want the [\"*\"] default", got.AllowedRepos)
	}
}

// BOOP-270: the PATCH path's guards — unknown fields,
// malformed JSON, non-array writes to array fields, missing
// actors, unknown tenants.
func TestTenantConfig_PatchRejects(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedConfigTenant(t, s, "acme")
	if _, err := s.UpsertTenantConfig(ctx, DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}

	cases := []struct {
		name  string
		field TenantConfigField
		value json.RawMessage
		actor string
	}{
		{"unknown field", TenantConfigField("secrets"), json.RawMessage(`{}`), "alice"},
		{"invalid json", FieldPersona, json.RawMessage(`{nope`), "alice"},
		{"empty value", FieldPersona, nil, "alice"},
		{"object into array field", FieldDefaultSkillSet, json.RawMessage(`{"a":1}`), "alice"},
		{"empty actor", FieldPersona, json.RawMessage(`{}`), ""},
	}
	for _, tc := range cases {
		if _, err := s.PatchTenantConfigField(ctx, "acme", tc.field, tc.value, tc.actor, ""); err == nil {
			t.Errorf("%s: patch should fail", tc.name)
		}
	}

	// Unknown tenant: the FK rejects the insert.
	if _, err := s.PatchTenantConfigField(ctx, "ghost", FieldPersona, json.RawMessage(`{}`), "alice", ""); err == nil {
		t.Error("patch for unknown tenant should fail on the FK")
	}
}

// UpsertTenantConfig validates documents before writing.
func TestTenantConfig_UpsertRejectsInvalid(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedConfigTenant(t, s, "acme")

	def := DefaultTenantConfig("acme")
	def.Persona = json.RawMessage(`{broken`)
	if _, err := s.UpsertTenantConfig(ctx, def); err == nil {
		t.Error("invalid persona JSON should fail")
	}

	def = DefaultTenantConfig("acme")
	def.TenantID = ""
	if _, err := s.UpsertTenantConfig(ctx, def); err == nil {
		t.Error("empty tenant_id should fail")
	}

	// A nil array normalizes to [] rather than failing —
	// Go zero values are the caller's most likely shape.
	def = DefaultTenantConfig("acme")
	def.DefaultSkillSet = nil
	got, err := s.UpsertTenantConfig(ctx, def)
	if err != nil {
		t.Fatalf("nil lens set should normalize: %v", err)
	}
	if got.DefaultSkillSet == nil || len(got.DefaultSkillSet) != 0 {
		t.Errorf("default_skill_set = %v, want empty non-nil", got.DefaultSkillSet)
	}
}

// Concurrent patches on different fields both land — the
// atomic upsert-patch means neither write is lost.
func TestTenantConfig_ParallelPatches(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedConfigTenant(t, s, "acme")
	if _, err := s.UpsertTenantConfig(ctx, DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}

	done := make(chan error, 2)
	go func() {
		_, err := s.PatchTenantConfigField(ctx, "acme", FieldPersona, json.RawMessage(`{"name":"A"}`), "p1", "")
		done <- err
	}()
	go func() {
		_, err := s.PatchTenantConfigField(ctx, "acme", FieldBudget, json.RawMessage(`{"monthly_usd_cap": 10}`), "p2", "")
		done <- err
	}()
	for i := 0; i < 2; i++ {
		if err := <-done; err != nil {
			t.Errorf("parallel patch: %v", err)
		}
	}
	got, err := s.GetTenantConfig(ctx, "acme")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if !strings.Contains(string(got.Persona), `"A"`) {
		t.Errorf("persona patch lost: %s", got.Persona)
	}
	if !strings.Contains(string(got.Budget), "10") {
		t.Errorf("budget patch lost: %s", got.Budget)
	}
}

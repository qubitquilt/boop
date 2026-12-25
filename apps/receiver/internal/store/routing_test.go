package store

import (
	"context"
	"errors"
	"testing"
)

// TestRouting_MigrationV73SeedsDefaults verifies that migration v73
// creates routing_rules and seeds the platform default rows matching
// the receiver's canonical event switch.
func TestRouting_MigrationV73SeedsDefaults(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	rules, err := s.ListRoutingRules(ctx, "")
	if err != nil {
		t.Fatalf("list platform routing rules: %v", err)
	}
	want := map[string]struct {
		profile string
		enabled bool
	}{
		"pull_request":              {profile: ProfileReview, enabled: true},
		"issue_comment":             {profile: ProfileReview, enabled: true},
		"issues":                    {profile: ProfileTriage, enabled: true},
		"installation":              {profile: "", enabled: false},
		"installation_repositories": {profile: "", enabled: false},
		"push":                      {profile: ProfileLearning, enabled: true},
	}
	if len(rules) != len(want) {
		t.Fatalf("seeded routing rules = %d, want %d: %+v", len(rules), len(want), rules)
	}
	for _, r := range rules {
		exp, ok := want[r.EventType]
		if !ok {
			t.Errorf("unexpected seeded routing rule %q: %+v", r.EventType, r)
			continue
		}
		if r.TenantID != "" {
			t.Errorf("rule %q tenant_id = %q, want empty", r.EventType, r.TenantID)
		}
		if r.ProfileName != exp.profile || r.Enabled != exp.enabled {
			t.Errorf("rule %q = (%q, enabled=%v), want (%q, enabled=%v)",
				r.EventType, r.ProfileName, r.Enabled, exp.profile, exp.enabled)
		}
	}
	if err := s.ValidateRoutingTable(ctx); err != nil {
		t.Fatalf("validate seeded routing table: %v", err)
	}
}

// TestRouting_UnknownProfileFailsClosedOnSaveAndLoad proves that:
//   - Saving an enabled row naming a missing profile returns ErrUnknownProfile.
//   - Saving a disabled row naming a not-yet-created profile succeeds.
//   - Enabling that row while the profile still does not exist returns ErrUnknownProfile.
//   - Loading an enabled row whose profile is missing from profiles (e.g.
//     corrupted or deleted) returns ErrUnknownProfile across Get, Resolve,
//     List, and ValidateRoutingTable.
func TestRouting_UnknownProfileFailsClosedOnSaveAndLoad(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	// 1. Saving an enabled row with an unknown profile is refused.
	//    (every facet is seeded since v82, so the case names a profile the platform does not ship.)
	if _, err := s.UpsertRoutingRule(ctx, RoutingRule{
		EventType:   "deployment",
		ProfileName: "no-such-profile",
		Enabled:     true,
	}); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("upsert enabled unknown profile = %v, want ErrUnknownProfile", err)
	}
	if _, err := s.GetRoutingRule(ctx, "", "deployment"); !errors.Is(err, ErrUnknownRoutingRule) {
		t.Fatalf("rejected upsert left a row behind: %v", err)
	}

	// 2. Saving an enabled row with an empty profile name is refused.
	if _, err := s.UpsertRoutingRule(ctx, RoutingRule{
		EventType:   "deployment",
		ProfileName: "",
		Enabled:     true,
	}); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("upsert enabled empty profile = %v, want ErrUnknownProfile", err)
	}

	// 3. Seeding an enabled rule with an unknown profile is refused.
	if err := s.SeedRoutingRules(ctx, []RoutingRule{{
		EventType:   "deployment",
		ProfileName: "no-such-profile",
		Enabled:     true,
	}}); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("seed enabled unknown profile = %v, want ErrUnknownProfile", err)
	}

	// 4. Saving a disabled row for a not-yet-created profile succeeds.
	saved, err := s.UpsertRoutingRule(ctx, RoutingRule{
		EventType:   "deployment",
		ProfileName: "no-such-profile",
		Enabled:     false,
	})
	if err != nil {
		t.Fatalf("upsert disabled future profile: %v", err)
	}
	if saved.Enabled || saved.ProfileName != "no-such-profile" {
		t.Fatalf("saved disabled rule = %+v", saved)
	}

	// Loading and validating the disabled row succeeds.
	got, err := s.ResolveRoutingRule(ctx, "acme", "deployment")
	if err != nil {
		t.Fatalf("resolve disabled rule: %v", err)
	}
	if got.Enabled || got.ProfileName != "no-such-profile" {
		t.Fatalf("resolved disabled rule = %+v", got)
	}
	if err := s.ValidateRoutingTable(ctx); err != nil {
		t.Fatalf("validate table with disabled unknown profile: %v", err)
	}

	// 5. Enabling that row while its profile still does not exist
	if _, err := s.UpsertRoutingRule(ctx, RoutingRule{
		EventType:   "deployment",
		ProfileName: "no-such-profile",
		Enabled:     true,
	}); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("enable unknown profile = %v, want ErrUnknownProfile", err)
	}

	// 6. Load-time validation: if an enabled row in the DB points at a
	// profile that no longer exists in profiles, every read path fails
	// closed with ErrUnknownProfile.
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO routing_rules (tenant_id, event_type, profile_name, enabled)
		VALUES ('', 'check_suite', 'nonexistent-profile', TRUE)
	`); err != nil {
		t.Fatalf("inject dangling enabled row: %v", err)
	}
	if _, err := s.GetRoutingRule(ctx, "", "check_suite"); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("GetRoutingRule dangling = %v, want ErrUnknownProfile", err)
	}
	if _, err := s.ResolveRoutingRule(ctx, "acme", "check_suite"); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("ResolveRoutingRule dangling = %v, want ErrUnknownProfile", err)
	}
	if _, err := s.ListRoutingRules(ctx, ""); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("ListRoutingRules dangling = %v, want ErrUnknownProfile", err)
	}
	if err := s.ValidateRoutingTable(ctx); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("ValidateRoutingTable dangling = %v, want ErrUnknownProfile", err)
	}
}

// TestRouting_TenantOverridePrecedence verifies that a tenant-scoped
// override wins over the platform default for that tenant without
// affecting other tenants, and that SeedRoutingRules preserves
// existing operator edits.
func TestRouting_TenantOverridePrecedence(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	// Disable pull_request for tenant "acme" only.
	if _, err := s.UpsertRoutingRule(ctx, RoutingRule{
		TenantID:    "acme",
		EventType:   "pull_request",
		ProfileName: ProfileReview,
		Enabled:     false,
	}); err != nil {
		t.Fatalf("upsert acme override: %v", err)
	}

	// Override pull_request to review-autofix for tenant "beta" is refused.
	if _, err := s.UpsertRoutingRule(ctx, RoutingRule{
		TenantID:    "beta",
		EventType:   "pull_request",
		ProfileName: ProfileReviewAutofix,
		Enabled:     true,
	}); !errors.Is(err, ErrRoutingBoundViolation) {
		t.Fatalf("upsert beta repoint override = %v, want ErrRoutingBoundViolation", err)
	}

	// acme sees disabled override.
	acmeRule, err := s.ResolveRoutingRule(ctx, "acme", "pull_request")
	if err != nil {
		t.Fatalf("resolve acme: %v", err)
	}
	if acmeRule.TenantID != "acme" || acmeRule.Enabled {
		t.Fatalf("acme rule = %+v, want disabled tenant override", acmeRule)
	}

	// beta has no stored override and falls back to the platform default.
	betaRule, err := s.ResolveRoutingRule(ctx, "beta", "pull_request")
	if err != nil {
		t.Fatalf("resolve beta: %v", err)
	}
	if betaRule.TenantID != "" || !betaRule.Enabled || betaRule.ProfileName != ProfileReview {
		t.Fatalf("beta rule = %+v, want enabled platform default review", betaRule)
	}

	// gamma has no override and falls back to the platform default.
	gammaRule, err := s.ResolveRoutingRule(ctx, "gamma", "pull_request")
	if err != nil {
		t.Fatalf("resolve gamma: %v", err)
	}
	if gammaRule.TenantID != "" || !gammaRule.Enabled || gammaRule.ProfileName != ProfileReview {
		t.Fatalf("gamma rule = %+v, want enabled platform default review", gammaRule)
	}

	// SeedRoutingRules is idempotent and does not overwrite operator edits.
	if _, err := s.UpsertRoutingRule(ctx, RoutingRule{
		TenantID:    "",
		EventType:   "issue_comment",
		ProfileName: ProfileReviewAutofix,
		Enabled:     true,
	}); err != nil {
		t.Fatalf("update platform issue_comment: %v", err)
	}
	if err := s.SeedRoutingRules(ctx, []RoutingRule{{
		TenantID:    "",
		EventType:   "issue_comment",
		ProfileName: ProfileReview,
		Enabled:     true,
	}}); err != nil {
		t.Fatalf("re-seed routing rules: %v", err)
	}
	after, err := s.GetRoutingRule(ctx, "", "issue_comment")
	if err != nil {
		t.Fatalf("get issue_comment after re-seed: %v", err)
	}
	if after.ProfileName != ProfileReviewAutofix {
		t.Fatalf("re-seed overwrote operator edit: got %q, want %q", after.ProfileName, ProfileReviewAutofix)
	}
}

// TestBOOP563_TenantRoutingBounds proves that tenant-scoped writes to
// routing_rules may disable a platform-enabled row (normalizing an empty
// profile name) and may re-enable it on the same profile, while repointing
// profiles, overriding platform-owned app-management events, enabling
// platform-disabled rows, or adding unknown event routes all fail closed
// with ErrRoutingBoundViolation.
func TestBOOP563_TenantRoutingBounds(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	// Stage a platform-disabled rule (issues -> triage disabled by platform)
	// to verify a tenant cannot enable a platform-disabled route.
	if _, err := s.UpsertRoutingRule(ctx, RoutingRule{
		TenantID:    "",
		EventType:   "issues",
		ProfileName: ProfileTriage,
		Enabled:     false,
	}); err != nil {
		t.Fatalf("disable platform issues default: %v", err)
	}

	// Disabling pull_request with an empty ProfileName normalizes to the
	// platform default's profile instead of drifting it to "".
	disabled, err := s.UpsertRoutingRule(ctx, RoutingRule{
		TenantID:    "acme",
		EventType:   "pull_request",
		ProfileName: "",
		Enabled:     false,
	})
	if err != nil {
		t.Fatalf("tenant disable pull_request with empty profile: %v", err)
	}
	if disabled.Enabled || disabled.ProfileName != ProfileReview {
		t.Fatalf("disabled rule = %+v, want enabled=false profile=%q", disabled, ProfileReview)
	}

	// Re-enabling on the same platform profile succeeds.
	reenabled, err := s.UpsertRoutingRule(ctx, RoutingRule{
		TenantID:    "acme",
		EventType:   "pull_request",
		ProfileName: ProfileReview,
		Enabled:     true,
	})
	if err != nil {
		t.Fatalf("tenant re-enable pull_request: %v", err)
	}
	if !reenabled.Enabled || reenabled.ProfileName != ProfileReview {
		t.Fatalf("re-enabled rule = %+v, want enabled=true profile=%q", reenabled, ProfileReview)
	}

	// Forbidden tenant overrides.
	badCases := []struct {
		name string
		rule RoutingRule
	}{
		{
			name: "repoint pull_request to review-autofix",
			rule: RoutingRule{TenantID: "acme", EventType: "pull_request", ProfileName: ProfileReviewAutofix, Enabled: true},
		},
		{
			name: "repoint disabled pull_request to triage",
			rule: RoutingRule{TenantID: "acme", EventType: "pull_request", ProfileName: ProfileTriage, Enabled: false},
		},
		{
			name: "enable platform-disabled issues",
			rule: RoutingRule{TenantID: "acme", EventType: "issues", ProfileName: ProfileTriage, Enabled: true},
		},
		{
			name: "enable platform-owned installation",
			rule: RoutingRule{TenantID: "acme", EventType: "installation", ProfileName: ProfileReview, Enabled: true},
		},
		{
			name: "override platform-owned installation disabled",
			rule: RoutingRule{TenantID: "acme", EventType: "installation", ProfileName: "", Enabled: false},
		},
		{
			name: "add unknown event route",
			rule: RoutingRule{TenantID: "acme", EventType: "deployment", ProfileName: ProfileReview, Enabled: true},
		},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := s.UpsertRoutingRule(ctx, tc.rule); !errors.Is(err, ErrRoutingBoundViolation) {
				t.Fatalf("%s: got %v, want ErrRoutingBoundViolation", tc.name, err)
			}
		})
	}

	// Rejected writes must not create tenant rows for untouched events.
	for _, ev := range []string{"issues", "installation", "deployment"} {
		if _, err := s.GetRoutingRule(ctx, "acme", ev); !errors.Is(err, ErrUnknownRoutingRule) {
			t.Errorf("rejected upsert left row for (acme, %q): %v", ev, err)
		}
	}
}

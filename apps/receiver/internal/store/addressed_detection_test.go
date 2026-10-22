package store

import (
	"context"
	"fmt"
	"testing"
)

func seedBOOP318Tenant(t *testing.T, s *Store, tenant string) {
	t.Helper()
	installID := int64(12345)
	if _, err := s.UpsertTenant(context.Background(), Tenant{
		ID: tenant, DisplayName: tenant, Plan: PlanSolo,
		GitHubAppID: &installID, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant %s: %v", tenant, err)
	}
}

func seedBOOP318Run(t *testing.T, s *Store, id, tenant string) Run {
	t.Helper()
	ctx := context.Background()
	seedBOOP318Tenant(t, s, tenant)
	run := Run{
		ID:             id,
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       7,
		CommitSHA:      "aaaaaaa111111111111111111111111111111111",
		BaseRef:        "main",
		ReviewNumber:   1,
		Reason:         "pull_request.opened",
		InstallationID: 12345,
		TenantID:       tenant,
		Status:         StatusRunning,
	}
	if _, err := s.UpsertRun(ctx, run); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	return run
}

func TestBOOP318_ClassificationBumpsAddressedAndIgnored(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	run := seedBOOP318Run(t, s, "boop-acme-boop-7-aaaaaaa", "acme")

	row, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID:    "acme",
		Owner:       "acme",
		Repo:        "boop",
		PRNumber:    7,
		Fingerprint: PRFindingFingerprint("naming-clarity", "a.ts", 4, "name it"),
		Lens:        "naming-clarity",
		Severity:    "optional",
		Path:        "a.ts",
		Line:        4,
		Headline:    "name it",
		Rationale:   "the name hides the unit",
	})
	if err != nil {
		t.Fatalf("seed finding: %v", err)
	}

	// fixed → addressed_count 1.
	if err := s.RecordPriorFindingsWithTransitions(ctx, run.ID,
		[]PriorFinding{{RunID: run.ID, FindingID: "F1", Status: PriorStatusFixed}},
		[]PriorFindingTransition{{FindingID: "F1", Fingerprint: row.Fingerprint, Status: PriorStatusFixed}},
	); err != nil {
		t.Fatalf("record fixed: %v", err)
	}
	got, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, row.Fingerprint)
	if err != nil {
		t.Fatalf("get after fixed: %v", err)
	}
	if got.AddressedCount != 1 || got.IgnoredCount != 0 {
		t.Errorf("after fixed: addressed=%d ignored=%d, want 1/0", got.AddressedCount, got.IgnoredCount)
	}

	// still-open → ignored_count 1, and it reopens a resolved row.
	if err := s.RecordPriorFindingsWithTransitions(ctx, run.ID,
		[]PriorFinding{{RunID: run.ID, FindingID: "F2", Status: PriorStatusStillOpen}},
		[]PriorFindingTransition{{FindingID: "F2", Fingerprint: row.Fingerprint, Status: PriorStatusStillOpen}},
	); err != nil {
		t.Fatalf("record still-open: %v", err)
	}
	got, err = s.GetPRFinding(ctx, "acme", "acme", "boop", 7, row.Fingerprint)
	if err != nil {
		t.Fatalf("get after still-open: %v", err)
	}
	if got.AddressedCount != 1 || got.IgnoredCount != 1 {
		t.Errorf("after still-open: addressed=%d ignored=%d, want 1/1", got.AddressedCount, got.IgnoredCount)
	}
	if got.State != PRFindingOpen {
		t.Errorf("state = %q, want open", got.State)
	}
}

func TestBOOP318_SuppressedTypesExcludeHardAndAreTenantScoped(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	// The pr_findings FK needs a PR row per tenant; the run seed
	// provides it.
	seedBOOP318Run(t, s, "boop-acme-boop-7-acme", "acme")
	seedBOOP318Run(t, s, "boop-acme-boop-7-other", "other")
	add := func(tenant, lens, severity string, addressed, ignored int, hard bool) {
		t.Helper()
		f, err := s.UpsertPRFinding(ctx, PRFinding{
			TenantID:    tenant,
			Owner:       "acme",
			Repo:        "boop",
			PRNumber:    7,
			Fingerprint: PRFindingFingerprint(lens, "a.ts", int64(ignored+1), lens+" "+severity),
			Lens:        lens,
			Severity:    severity,
			Path:        "a.ts",
			Line:        int64(ignored + 1),
			Headline:    lens,
			Rationale:   "x",
		})
		if err != nil {
			t.Fatalf("seed %s/%s: %v", tenant, lens, err)
		}
		if _, err := s.db.ExecContext(ctx, `UPDATE pr_findings
			SET addressed_count = $1, ignored_count = $2, hard_category = $3
			WHERE tenant_id = $4 AND fingerprint = $5`,
			addressed, ignored, hard, tenant, f.Fingerprint); err != nil {
			t.Fatalf("set counters: %v", err)
		}
	}
	// Suppressible: 4 ignores, 1 resolve.
	add("acme", "naming-clarity", "optional", 1, 4, false)
	// Not enough ignores.
	add("acme", "magic-values", "optional", 0, 2, false)
	// Hard category (security lens).
	add("acme", "security", "follow-up", 1, 9, true)
	// Blocking severity is always hard.
	add("acme", "clarity-patterns", "blocking", 0, 9, false)
	// Another tenant's habit stays separate.
	add("other", "naming-clarity", "optional", 0, 9, false)

	acme, err := s.SuppressedFindingTypes(ctx, "acme")
	if err != nil {
		t.Fatalf("acme signal: %v", err)
	}
	if len(acme) != 1 || acme[0].Lens != "naming-clarity" {
		t.Fatalf("acme signal = %+v, want only naming-clarity", acme)
	}
	if acme[0].Ignored != 4 || acme[0].Addressed != 1 || !acme[0].Suppressed {
		t.Errorf("acme counts = %+v", acme[0])
	}
	other, err := s.SuppressedFindingTypes(ctx, "other")
	if err != nil {
		t.Fatalf("other signal: %v", err)
	}
	if len(other) != 1 || other[0].Lens != "naming-clarity" || other[0].Ignored != 9 {
		t.Fatalf("other signal = %+v, want its own naming-clarity row", other)
	}
	empty, err := s.SuppressedFindingTypes(ctx, "")
	if err != nil {
		t.Fatalf("empty tenant: %v", err)
	}
	if len(empty) != 0 {
		t.Errorf("empty tenant signal = %+v, want none", empty)
	}
}

func TestBOOP318_HardCategoryPredicate(t *testing.T) {
	cases := []struct {
		name     string
		lens     string
		severity string
		headline string
		body     string
		want     bool
	}{
		{"blocking always hard", "naming-clarity", "blocking", "x", "", true},
		{"security lens", "security", "optional", "x", "", true},
		{"unhandled failures lens", "unhandled-failures", "optional", "x", "", true},
		{"memory leak text", "clarity-patterns", "optional", "leaks memory", "a memory leak in the loop", true},
		{"nil pointer text", "clarity-patterns", "follow-up", "nil pointer deref", "", true},
		{"data loss text", "naming-clarity", "optional", "data loss", "", true},
		{"ordinary style finding", "naming-clarity", "optional", "rename variable", "the name hides the unit", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := IsHardFindingCategory(c.lens, c.severity, c.headline, c.body); got != c.want {
				t.Errorf("IsHardFindingCategory(%q,%q,%q,%q) = %v, want %v",
					c.lens, c.severity, c.headline, c.body, got, c.want)
			}
		})
	}
}

func TestBOOP318_UpsertStampsHardCategoryAndNeverRescindsIt(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedBOOP318Run(t, s, "boop-acme-boop-7-hard", "acme")

	hard, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: PRFindingFingerprint("security", "a.ts", 1, "x"),
		Lens:        "security", Severity: "optional", Path: "a.ts", Line: 1,
		Headline: "x", Rationale: "x",
	})
	if err != nil {
		t.Fatalf("upsert hard: %v", err)
	}
	if !hard.HardCategory {
		t.Fatalf("a security-lens row must be stamped hard")
	}

	soft, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: PRFindingFingerprint("naming-clarity", "a.ts", 2, "y"),
		Lens:        "naming-clarity", Severity: "optional", Path: "a.ts", Line: 2,
		Headline: "rename it", Rationale: "the name hides the unit",
	})
	if err != nil {
		t.Fatalf("upsert soft: %v", err)
	}
	if soft.HardCategory {
		t.Fatalf("an ordinary style row must not be stamped hard")
	}

	// A keyed re-report with rewording softens nothing: once hard, the
	// conflict clause keeps it hard.
	keyed := PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: PRFindingFingerprint("security", "b.ts", 3, "z"),
		FindingKey:  "k2:hard-stays-hard",
		Lens:        "security", Severity: "optional", Path: "b.ts", Line: 3,
		Headline: "security issue", Rationale: "x",
	}
	if _, err := s.UpsertPRFinding(ctx, keyed); err != nil {
		t.Fatalf("upsert keyed hard: %v", err)
	}
	keyed.Lens = "naming-clarity"
	keyed.Headline = "rename it"
	keyed.Rationale = "the name hides the unit"
	got, err := s.UpsertPRFinding(ctx, keyed)
	if err != nil {
		t.Fatalf("upsert keyed reword: %v", err)
	}
	if !got.HardCategory {
		t.Fatalf("a reworded re-report rescinded hard_category")
	}
}

func TestBOOP318_FingerprintPathNeverRescindsHardCategory(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedBOOP318Run(t, s, "boop-acme-boop-7-fp-hard", "acme")
	fp := PRFindingFingerprint("security", "a.ts", 1, "x")
	hard := func(severity string) PRFinding {
		// Same fingerprint fields: lens, path, line, headline. Only the
		// severity changes, and the fingerprint path must keep hard true.
		return PRFinding{
			TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
			Fingerprint: fp, Lens: "security", Severity: severity,
			Path: "a.ts", Line: 1, Headline: "x", Rationale: "x",
		}
	}
	if _, err := s.UpsertPRFinding(ctx, hard("blocking")); err != nil {
		t.Fatalf("upsert blocking: %v", err)
	}
	got, err := s.UpsertPRFinding(ctx, hard("optional"))
	if err != nil {
		t.Fatalf("upsert reworded: %v", err)
	}
	if !got.HardCategory {
		t.Fatalf("the fingerprint conflict path rescinded hard_category")
	}
}

func TestBOOP318_HardCategoryBackfillMatchesTheGoPredicate(t *testing.T) {
	// migrateV47's backfill and IsHardFindingCategory are two spellings
	// of one gate: the SQL one classifies rows that predate the
	// counters, the Go one classifies every upsert since. A fixture
	// table runs the migration's actual statement and compares each
	// row with the Go verdict. The boundary traps are where a
	// boundary-less substring match drifts from the Go word-boundary
	// regex: `insecurity` and `cybersecurity` must not match
	// `security`, and `secrets` must not match `secret`.
	//
	// This pin is the evolution policy hardFindingTextSQL documents:
	// while v47 is unlanded the pair moves together; once it has
	// landed, a Go predicate change fails here on purpose — the fix is
	// a new migration with a new const pairing, never an edit to the
	// landed migration and never dropping the pin.
	s := newTestStore(t)
	ctx := context.Background()
	seedBOOP318Run(t, s, "boop-acme-boop-7-backfill", "acme")

	type fixture struct {
		lens, severity, headline, rationale string
	}
	cases := []fixture{
		// Every Go alternative, split across headline and rationale.
		{"naming-clarity", "optional", "hardcoded security token", ""},
		{"naming-clarity", "optional", "", "a vulnerability in the parser"},
		{"naming-clarity", "optional", "a SQL injection vector", ""},
		{"naming-clarity", "optional", "cross-site scripting (xss)", ""},
		{"naming-clarity", "optional", "missing CSRF token", ""},
		{"naming-clarity", "optional", "", "an SSRF in the fetcher"},
		{"naming-clarity", "optional", "hardcoded credential", ""},
		{"naming-clarity", "optional", "a memory leak in the cache", ""},
		{"naming-clarity", "optional", "use-after-free on close", ""},
		{"naming-clarity", "optional", "double free of the buffer", ""},
		{"naming-clarity", "optional", "nil pointer dereference", ""},
		{"naming-clarity", "optional", "", "a null pointer unwrap"},
		{"naming-clarity", "optional", "an NPE on empty input", ""},
		{"naming-clarity", "optional", "panic on malformed row", ""},
		{"naming-clarity", "optional", "this loses data", "silent data loss"},
		{"naming-clarity", "optional", "a race condition on shutdown", ""},
		// Boundary traps: substring hits that must stay soft.
		{"naming-clarity", "optional", "insecurity about the API shape", ""},
		{"naming-clarity", "optional", "cybersecurity posture", ""},
		{"naming-clarity", "optional", "the secrets live in CI vars", ""},
		{"naming-clarity", "optional", "credentials expired", ""},
		{"naming-clarity", "optional", "a memory leaky abstraction", ""},
		{"naming-clarity", "optional", "dataloss without a space", ""},
		// `panic` as a standalone word must match.
		{"naming-clarity", "optional", "the panic button UI", ""},
		// Non-text gates.
		{"security", "optional", "x", ""},
		{"unhandled-failures", "optional", "x", ""},
		{"naming-clarity", "blocking", "x", ""},
		{"naming-clarity", "optional", "rename variable", "the name hides the unit"},
	}

	for i, c := range cases {
		if _, err := s.UpsertPRFinding(ctx, PRFinding{
			TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
			Fingerprint: PRFindingFingerprint(c.lens, "f.ts", int64(i+1), fmt.Sprintf("fixture %d", i)),
			Lens:        c.lens, Severity: c.severity,
			Path: "f.ts", Line: int64(i + 1),
			Headline: c.headline, Rationale: c.rationale,
		}); err != nil {
			t.Fatalf("seed fixture %d: %v", i, err)
		}
	}
	// UpsertPRFinding stamps hard_category through the Go predicate
	// already; reset the column so the backfill's WHERE clause sees the
	// raw state and the SQL predicate alone decides.
	if _, err := s.db.ExecContext(ctx, `UPDATE pr_findings SET hard_category = false WHERE owner = 'acme'`); err != nil {
		t.Fatalf("reset hard_category: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, hardCategoryBackfillSQL); err != nil {
		t.Fatalf("run backfill: %v", err)
	}

	rows, err := s.db.QueryContext(ctx, `
		SELECT lens, severity, headline, rationale, hard_category
		FROM pr_findings WHERE owner = 'acme'
	`)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	defer rows.Close()
	matched := 0
	for rows.Next() {
		var c fixture
		var hard bool
		if err := rows.Scan(&c.lens, &c.severity, &c.headline, &c.rationale, &hard); err != nil {
			t.Fatalf("scan: %v", err)
		}
		want := IsHardFindingCategory(c.lens, c.severity, c.headline, c.rationale)
		if hard != want {
			t.Errorf("backfill(%q,%q,%q,%q) = %v, Go predicate says %v",
				c.lens, c.severity, c.headline, c.rationale, hard, want)
		}
		if hard {
			matched++
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("rows: %v", err)
	}
	if matched == 0 {
		t.Fatalf("the backfill matched nothing; the fixture table is broken")
	}
}

func TestBOOP318_RedeliveryCountsEachVerdictOnce(t *testing.T) {
	// A retried POST of the same batch must not double-count on either
	// path, while a DIFFERENT run's still-open verdict is a new verdict
	// and must count: three separate re-reviews are the suppression
	// floor (SuppressionIgnoredFloor).
	s := newTestStore(t)
	ctx := context.Background()
	run := seedBOOP318Run(t, s, "boop-acme-boop-7-aaaaaaa", "acme")

	row, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: PRFindingFingerprint("naming-clarity", "a.ts", 4, "name it"),
		Lens:        "naming-clarity", Severity: "optional",
		Path: "a.ts", Line: 4, Headline: "name it", Rationale: "the name hides the unit",
	})
	if err != nil {
		t.Fatalf("seed finding: %v", err)
	}
	fp := row.Fingerprint
	fixedBatch := func() error {
		return s.RecordPriorFindingsWithTransitions(ctx, run.ID,
			[]PriorFinding{{RunID: run.ID, FindingID: "F1", Status: PriorStatusFixed}},
			[]PriorFindingTransition{{FindingID: "F1", Fingerprint: fp, Status: PriorStatusFixed}})
	}
	stillOpenBatch := func(runID string) error {
		return s.RecordPriorFindingsWithTransitions(ctx, runID,
			[]PriorFinding{{RunID: runID, FindingID: "F2", Status: PriorStatusStillOpen}},
			[]PriorFindingTransition{{FindingID: "F2", Fingerprint: fp, Status: PriorStatusStillOpen}})
	}
	counts := func() (addressed, ignored int64) {
		t.Helper()
		got, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp)
		if err != nil {
			t.Fatalf("get finding: %v", err)
		}
		return got.AddressedCount, got.IgnoredCount
	}

	if err := fixedBatch(); err != nil {
		t.Fatalf("record fixed: %v", err)
	}
	if err := fixedBatch(); err != nil {
		t.Fatalf("redeliver fixed: %v", err)
	}
	if addressed, ignored := counts(); addressed != 1 || ignored != 0 {
		t.Errorf("after a redelivered fixed: addressed=%d ignored=%d, want 1/0", addressed, ignored)
	}

	if err := stillOpenBatch(run.ID); err != nil {
		t.Fatalf("record still-open: %v", err)
	}
	if err := stillOpenBatch(run.ID); err != nil {
		t.Fatalf("redeliver still-open: %v", err)
	}
	if addressed, ignored := counts(); addressed != 1 || ignored != 1 {
		t.Errorf("after a redelivered still-open: addressed=%d ignored=%d, want 1/1", addressed, ignored)
	}

	// A different run's still-open verdict is a separate report.
	run2 := seedBOOP318Run(t, s, "boop-acme-boop-7-bbbbbbb", "acme")
	if err := stillOpenBatch(run2.ID); err != nil {
		t.Fatalf("record still-open from run 2: %v", err)
	}
	if addressed, ignored := counts(); addressed != 1 || ignored != 2 {
		t.Errorf("after run 2's still-open: addressed=%d ignored=%d, want 1/2", addressed, ignored)
	}
}

func TestBOOP318_RepeatedFindingInsideOnePayloadCountsOnce(t *testing.T) {
	// The same finding twice in one payload is ONE verdict. The claim
	// gate enforces that on both paths; before it, the still-open
	// counter had no dedupe at all.
	s := newTestStore(t)
	ctx := context.Background()
	run := seedBOOP318Run(t, s, "boop-acme-boop-7-ccccccc", "acme")

	row, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: PRFindingFingerprint("naming-clarity", "a.ts", 4, "name it"),
		Lens:        "naming-clarity", Severity: "optional",
		Path: "a.ts", Line: 4, Headline: "name it", Rationale: "the name hides the unit",
	})
	if err != nil {
		t.Fatalf("seed finding: %v", err)
	}
	fp := row.Fingerprint
	if err := s.RecordPriorFindingsWithTransitions(ctx, run.ID,
		[]PriorFinding{
			{RunID: run.ID, FindingID: "F1", Status: PriorStatusStillOpen},
			{RunID: run.ID, FindingID: "F1", Status: PriorStatusStillOpen},
		},
		[]PriorFindingTransition{
			{FindingID: "F1", Fingerprint: fp, Status: PriorStatusStillOpen},
			{FindingID: "F1", Fingerprint: fp, Status: PriorStatusStillOpen},
		},
	); err != nil {
		t.Fatalf("record duplicated still-open: %v", err)
	}
	got, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp)
	if err != nil {
		t.Fatalf("get finding: %v", err)
	}
	if got.IgnoredCount != 1 {
		t.Errorf("ignored_count = %d, want 1 for one verdict", got.IgnoredCount)
	}
}

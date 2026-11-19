package store

// BOOP-559: a run names the subject it is about. The pull request
// becomes one possible anchor rather than the only one, and its
// column becomes nullable. These tests pin the write boundary, the
// round trip, the closed list and the composite FK that must keep
// holding for the rows that still have a PR.

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

func anchorSeedTenant(t *testing.T, s *Store) {
	t.Helper()
	if _, err := s.UpsertTenant(context.Background(), Tenant{ID: "acme", DisplayName: "Acme", Plan: PlanSolo}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
}

// A run with no pull request is insertable and survives a round trip:
// pr_number is NULL in the database and reads back as the zero value,
// while both anchor columns keep their values.
func TestBOOP559_RunWithoutAPRRoundTrips(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	anchorSeedTenant(t, s)

	in := Run{
		ID:         "boop-planning-acme-boop-0a1b2c3d4e",
		TenantID:   "acme",
		Owner:      "acme",
		Repo:       "boop",
		PRNumber:   0,
		AnchorType: string(AnchorTypeTicket),
		AnchorRef:  "BOOP-559",
		Facet:      ProfilePlanning,
		CommitSHA:  "abc1234",
		BaseRef:    "main",
		Status:     StatusPending,
		StartedAt:  time.Now().UTC(),
	}
	written, err := s.UpsertRun(ctx, in)
	if err != nil {
		t.Fatalf("upsert run without a PR: %v", err)
	}
	if written.PRNumber != 0 {
		t.Errorf("pr_number = %d, want 0", written.PRNumber)
	}
	if written.AnchorType != string(AnchorTypeTicket) || written.AnchorRef != "BOOP-559" {
		t.Errorf("anchor = (%q, %q), want (ticket, BOOP-559)", written.AnchorType, written.AnchorRef)
	}
	if written.Facet != ProfilePlanning {
		t.Errorf("facet = %q, want %q", written.Facet, ProfilePlanning)
	}

	got, err := s.GetRun(ctx, in.ID)
	if err != nil {
		t.Fatalf("get run: %v", err)
	}
	if got.PRNumber != 0 || got.AnchorType != string(AnchorTypeTicket) || got.AnchorRef != "BOOP-559" {
		t.Errorf("round trip = (pr %d, %q, %q), want (0, ticket, BOOP-559)", got.PRNumber, got.AnchorType, got.AnchorRef)
	}

	// A list read goes through the same scanner, so it sees the
	// same shape as the point read.
	page, err := s.ListRuns(ctx, ListRunsFilter{TenantID: "acme"})
	if err != nil {
		t.Fatalf("list runs: %v", err)
	}
	if len(page.Runs) != 1 || page.Runs[0].AnchorRef != "BOOP-559" {
		t.Fatalf("list runs = %+v, want the one ticket-anchored run", page.Runs)
	}

	var prIsNull bool
	if err := s.db.QueryRowContext(ctx, `SELECT pr_number IS NULL FROM runs WHERE id = $1`, in.ID).Scan(&prIsNull); err != nil {
		t.Fatalf("probe pr_number: %v", err)
	}
	if !prIsNull {
		t.Error("pr_number was written as a value, want NULL")
	}
}

// A review writes both halves of the anchor and keeps the PR number
// on the row, so the existing PR-scoped queries keep working.
func TestBOOP559_ReviewWritesAnchorAndPRNumber(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	anchorSeedTenant(t, s)

	got, err := s.UpsertRun(ctx, Run{
		ID:         "boop-review-acme-boop-42-0a1b2c3d4e",
		TenantID:   "acme",
		Owner:      "acme",
		Repo:       "boop",
		PRNumber:   42,
		AnchorType: string(AnchorTypePR),
		AnchorRef:  "42",
		Facet:      ProfileReview,
		CommitSHA:  "abc1234",
		Status:     StatusSucceeded,
		StartedAt:  time.Now().UTC(),
	})
	if err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	if got.PRNumber != 42 || got.AnchorType != string(AnchorTypePR) || got.AnchorRef != "42" {
		t.Errorf("review = (pr %d, %q, %q), want (42, pr, 42)", got.PRNumber, got.AnchorType, got.AnchorRef)
	}
	count, err := s.CountRunsForCoordinate(ctx, "acme", "acme", "boop", 42, ProfileReview)
	if err != nil {
		t.Fatalf("count PR runs: %v", err)
	}
	if count != 1 {
		t.Errorf("PR-scoped count = %d, want 1", count)
	}
	page, err := s.ListRuns(ctx, ListRunsFilter{TenantID: "acme", PRNumber: 42})
	if err != nil {
		t.Fatalf("list by PR: %v", err)
	}
	if len(page.Runs) != 1 {
		t.Errorf("PR-scoped list = %d rows, want 1", len(page.Runs))
	}
}

// The closed list is enforced at the store boundary: an unknown type
// is rejected before any SQL runs, on both write paths.
func TestBOOP559_UnknownAnchorTypeIsRejectedByTheStore(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	anchorSeedTenant(t, s)

	base := Run{
		ID:         "boop-review-acme-boop-1-0a1b2c3d4e",
		TenantID:   "acme",
		Owner:      "acme",
		Repo:       "boop",
		PRNumber:   1,
		AnchorType: "issue",
		AnchorRef:  "1",
		CommitSHA:  "abc1234",
		Status:     StatusPending,
		StartedAt:  time.Now().UTC(),
	}
	if _, err := s.UpsertRun(ctx, base); err == nil || !strings.Contains(err.Error(), "invalid anchor_type") {
		t.Fatalf("UpsertRun with anchor_type=issue: err = %v, want a store rejection", err)
	}
	base.ID = "boop-review-acme-boop-2-0a1b2c3d4e"
	if _, err := s.CreateRerun(ctx, base, "missing-prior"); err == nil || !strings.Contains(err.Error(), "invalid anchor_type") {
		t.Fatalf("CreateRerun with anchor_type=issue: err = %v, want a store rejection", err)
	}
}

// Legacy callers that set only a PR number get the migration's
// defaults: a "pr" anchor whose reference is the PR number.
func TestBOOP559_LegacyCallersDefaultToThePRAnchor(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	anchorSeedTenant(t, s)

	got, err := s.UpsertRun(ctx, Run{
		ID:        "boop-review-acme-boop-7-0a1b2c3d4e",
		TenantID:  "acme",
		Owner:     "acme",
		Repo:      "boop",
		PRNumber:  7,
		CommitSHA: "abc1234",
		Status:    StatusPending,
		StartedAt: time.Now().UTC(),
	})
	if err != nil {
		t.Fatalf("upsert legacy-shaped run: %v", err)
	}
	if got.AnchorType != string(AnchorTypePR) || got.AnchorRef != "7" {
		t.Errorf("anchor = (%q, %q), want (pr, 7)", got.AnchorType, got.AnchorRef)
	}
}

// A row written before migration 68 has anchor_ref = ”. Reading it
// back must still report the PR anchor: the number is on the row, and
// the API describes anchor_ref as the PR number for a pr anchor.
func TestBOOP559_LegacyRowReadsWithThePRAnchorRef(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	anchorSeedTenant(t, s)
	// The FK is live for new rows, so the PR the legacy run names has
	// to exist even though the run row itself bypasses the store.
	if err := s.EnsurePR(ctx, "acme", "acme", "boop", 31); err != nil {
		t.Fatalf("seed pr 31: %v", err)
	}

	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO runs (id, owner, repo, pr_number, commit_sha, status, started_at, created_at, updated_at, tenant_id)
		VALUES ('boop-review-acme-boop-31-legacy', 'acme', 'boop', 31, 'abc1234', 'succeeded', now(), now(), now(), 'acme')
	`); err != nil {
		t.Fatalf("plant pre-migration row: %v", err)
	}
	var storedType, storedRef string
	if err := s.db.QueryRowContext(ctx, `SELECT anchor_type, anchor_ref FROM runs WHERE id = 'boop-review-acme-boop-31-legacy'`).Scan(&storedType, &storedRef); err != nil {
		t.Fatalf("read raw anchor: %v", err)
	}
	if storedType != string(AnchorTypePR) || storedRef != "" {
		t.Fatalf("planted row = (%q, %q), want the migration defaults (pr, '')", storedType, storedRef)
	}

	got, err := s.GetRun(ctx, "boop-review-acme-boop-31-legacy")
	if err != nil {
		t.Fatalf("get legacy row: %v", err)
	}
	if got.AnchorType != string(AnchorTypePR) || got.AnchorRef != "31" {
		t.Errorf("anchor read back = (%q, %q), want (pr, 31)", got.AnchorType, got.AnchorRef)
	}
}

// The composite FK is untouched by the migration. It still exists as
// NOT VALID (no revalidation), it still rejects a row whose PR row is
// missing, and a NULL pr_number does not make it check.
func TestBOOP559_ThePRForeignKeyStillHolds(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	anchorSeedTenant(t, s)

	var exists, convalidated bool
	if err := s.db.QueryRowContext(ctx, `
		SELECT true, convalidated FROM pg_constraint
		WHERE conname = 'runs_pr_fkey' AND conrelid = 'runs'::regclass
	`).Scan(&exists, &convalidated); err != nil {
		t.Fatalf("probe runs_pr_fkey: %v", err)
	}
	if !exists {
		t.Fatal("runs_pr_fkey is missing")
	}
	if convalidated {
		t.Error("runs_pr_fkey was validated; the migration must not revalidate it")
	}

	if _, err := s.UpsertRun(ctx, Run{
		ID:         "boop-review-acme-boop-9-0a1b2c3d4e",
		TenantID:   "acme",
		Owner:      "acme",
		Repo:       "boop",
		PRNumber:   9,
		AnchorType: string(AnchorTypePR),
		AnchorRef:  "9",
		CommitSHA:  "abc1234",
		Status:     StatusPending,
		StartedAt:  time.Now().UTC(),
	}); err != nil {
		t.Fatalf("upsert PR run: %v", err)
	}
	var prs int
	if err := s.db.QueryRowContext(ctx, `SELECT count(*) FROM prs WHERE tenant_id='acme' AND owner='acme' AND repo='boop' AND pr_number=9`).Scan(&prs); err != nil {
		t.Fatalf("count prs: %v", err)
	}
	if prs != 1 {
		t.Fatalf("ensurePR created %d prs rows, want 1", prs)
	}

	// Removing the parent row while a child references it must fail
	// with a foreign-key violation.
	_, err := s.db.ExecContext(ctx, `DELETE FROM prs WHERE tenant_id='acme' AND owner='acme' AND repo='boop' AND pr_number=9`)
	if err == nil {
		t.Fatal("deleting a referenced PR row succeeded, want a foreign-key violation")
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code != "23503" {
		t.Errorf("delete error SQLSTATE = %s, want 23503", pgErr.Code)
	}

	// A run without a PR is accepted (the MATCH SIMPLE NULL escape)
	// and creates no prs row.
	if _, err := s.UpsertRun(ctx, Run{
		ID:         "boop-triage-acme-boop-0a1b2c3d4f",
		TenantID:   "acme",
		Owner:      "acme",
		Repo:       "boop",
		PRNumber:   0,
		AnchorType: string(AnchorTypeRepo),
		AnchorRef:  "acme/boop",
		CommitSHA:  "abc1234",
		Status:     StatusPending,
		StartedAt:  time.Now().UTC(),
	}); err != nil {
		t.Fatalf("upsert run without a PR: %v", err)
	}
	if err := s.db.QueryRowContext(ctx, `SELECT count(*) FROM prs WHERE tenant_id='acme' AND owner='acme' AND repo='boop' AND pr_number=0`).Scan(&prs); err != nil {
		t.Fatalf("count prs for pr=0: %v", err)
	}
	if prs != 0 {
		t.Errorf("ensurePR created %d prs rows for a run with no PR, want 0", prs)
	}
}

// The migration is additive: a bare INSERT that omits every new
// column still succeeds, with the PR default and an empty reference,
// and pr_number nullable. The schema ledger reaches 68.
func TestBOOP559_MigrationDefaultsAreAdditive(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	var version int
	if err := s.db.QueryRowContext(ctx, `SELECT max(version) FROM schema_migrations`).Scan(&version); err != nil {
		t.Fatalf("read schema version: %v", err)
	}
	if version != currentSchemaVersion {
		t.Errorf("schema version = %d, want %d", version, currentSchemaVersion)
	}

	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO runs (id, owner, repo, commit_sha, status, started_at, created_at, updated_at)
		VALUES ('boop-legacy-0000000000', 'acme', 'boop', 'abc1234', 'pending', now(), now(), now())
	`); err != nil {
		t.Fatalf("bare legacy-shaped INSERT: %v", err)
	}
	var anchorType, anchorRef string
	var prIsNull bool
	if err := s.db.QueryRowContext(ctx, `
		SELECT anchor_type, anchor_ref, pr_number IS NULL FROM runs WHERE id = 'boop-legacy-0000000000'
	`).Scan(&anchorType, &anchorRef, &prIsNull); err != nil {
		t.Fatalf("read migrated defaults: %v", err)
	}
	if anchorType != string(AnchorTypePR) || anchorRef != "" || !prIsNull {
		t.Errorf("defaults = (%q, %q, pr NULL %v), want (pr, '', true)", anchorType, anchorRef, prIsNull)
	}
}

// A non-PR run's attempt count must see runs of that anchor. The PR
// count keys on pr_number, which is NULL for these rows, so it cannot
// tell two tickets apart — and would answer zero for both.
func TestBOOP559_CountRunsForAnchorSeparatesNonPRAnchors(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	anchorSeedTenant(t, s)

	for _, ref := range []string{"BOOP-559", "BOOP-560"} {
		if _, err := s.UpsertRun(ctx, Run{
			ID:         "boop-planning-acme-boop-" + ref + "-0a1b2c",
			TenantID:   "acme",
			Owner:      "acme",
			Repo:       "boop",
			PRNumber:   0,
			AnchorType: string(AnchorTypeTicket),
			AnchorRef:  ref,
			Facet:      ProfilePlanning,
			CommitSHA:  "abc1234",
			Status:     StatusPending,
			StartedAt:  time.Now().UTC(),
		}); err != nil {
			t.Fatalf("upsert %s: %v", ref, err)
		}
	}

	for ref, want := range map[string]int{"BOOP-559": 1, "BOOP-560": 1, "BOOP-999": 0} {
		got, err := s.CountRunsForAnchor(ctx, "acme", "acme", "boop", string(AnchorTypeTicket), ref, ProfilePlanning)
		if err != nil {
			t.Fatalf("count %s: %v", ref, err)
		}
		if got != want {
			t.Errorf("count for %s = %d, want %d", ref, got, want)
		}
	}
	got, err := s.CountRunsForCoordinate(ctx, "acme", "acme", "boop", 0, ProfilePlanning)
	if err != nil {
		t.Fatalf("PR count: %v", err)
	}
	if got != 0 {
		t.Errorf("PR count for a no-PR coordinate = %d, want 0", got)
	}
}

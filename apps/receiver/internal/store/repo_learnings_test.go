package store

// BOOP-299 tests: the repo_learnings document — the missing-row
// sentinel, the create-then-update revision ladder, and the
// optimistic-concurrency rejection that keeps two concurrent runs
// on one repo from clobbering each other.

import (
	"context"
	"errors"
	"testing"
)

func TestRepoLearnings_UnknownThenCreateThenUpdate(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	if _, err := s.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "Acme", Plan: PlanSolo, StorageQuotaGB: 10,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	_, err := s.GetRepoLearnings(ctx, "acme", "qubitquilt", "boop")
	if !errors.Is(err, ErrUnknownRepoLearnings) {
		t.Fatalf("first read err = %v, want ErrUnknownRepoLearnings", err)
	}

	created, err := s.UpsertRepoLearnings(ctx, RepoLearnings{
		TenantID: "acme", Owner: "qubitquilt", Repo: "boop",
		Body: "# Build & test\n\n- pnpm test\n", UpdatedRunID: "run-1",
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	// A first write lands at revision 1 and reads its own row back
	// rather than echoing the argument, so created_at/updated_at
	// come from the database.
	if created.Revision != 1 {
		t.Fatalf("created revision = %d, want 1", created.Revision)
	}
	if created.UpdatedRunID != "run-1" {
		t.Fatalf("created updated_run_id = %q, want run-1", created.UpdatedRunID)
	}
	if created.CreatedAt.IsZero() || created.UpdatedAt.IsZero() {
		t.Fatalf("created timestamps = %v / %v, want both set", created.CreatedAt, created.UpdatedAt)
	}

	updated, err := s.UpsertRepoLearnings(ctx, RepoLearnings{
		TenantID: "acme", Owner: "qubitquilt", Repo: "boop",
		Body:     "# Build & test\n\n- pnpm test\n- make -C apps/receiver test\n",
		Revision: created.Revision, UpdatedRunID: "run-2",
	})
	if err != nil {
		t.Fatalf("update: %v", err)
	}
	if updated.Revision != 2 {
		t.Fatalf("updated revision = %d, want 2", updated.Revision)
	}

	got, err := s.GetRepoLearnings(ctx, "acme", "qubitquilt", "boop")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.Body != updated.Body {
		t.Fatalf("stored body = %q, want %q", got.Body, updated.Body)
	}
	if got.CreatedAt != created.CreatedAt {
		t.Fatalf("created_at moved on update: %v -> %v", created.CreatedAt, got.CreatedAt)
	}
}

func TestRepoLearnings_StaleRevisionIsRejected(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	if _, err := s.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "Acme", Plan: PlanSolo, StorageQuotaGB: 10,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	base := RepoLearnings{
		TenantID: "acme", Owner: "qubitquilt", Repo: "boop",
		Body: "# Build\n\n- go build ./...\n",
	}
	read, err := s.UpsertRepoLearnings(ctx, base)
	if err != nil {
		t.Fatalf("create: %v", err)
	}

	// Two runs read the same revision; one writes first.
	winner, err := s.UpsertRepoLearnings(ctx, RepoLearnings{
		TenantID: base.TenantID, Owner: base.Owner, Repo: base.Repo,
		Body:     "# Build\n\n- go build ./...\n- go vet ./...\n",
		Revision: read.Revision, UpdatedRunID: "run-winner",
	})
	if err != nil {
		t.Fatalf("winner write: %v", err)
	}

	// The loser's body was derived from a document that no longer
	// exists. Rejecting it keeps the winner's curation; taking it
	// would be a silent lost update on durable shared state.
	_, err = s.UpsertRepoLearnings(ctx, RepoLearnings{
		TenantID: base.TenantID, Owner: base.Owner, Repo: base.Repo,
		Body:     "# Build\n\n- go build ./...\n- make test\n",
		Revision: read.Revision, UpdatedRunID: "run-loser",
	})
	if !errors.Is(err, ErrStaleLearnings) {
		t.Fatalf("stale write err = %v, want ErrStaleLearnings", err)
	}

	stored, err := s.GetRepoLearnings(ctx, base.TenantID, base.Owner, base.Repo)
	if err != nil {
		t.Fatalf("get after conflict: %v", err)
	}
	if stored.Body != winner.Body {
		t.Fatalf("stored body = %q, want the winner's %q", stored.Body, winner.Body)
	}
	if stored.Revision != winner.Revision {
		t.Fatalf("stored revision = %d, want %d", stored.Revision, winner.Revision)
	}
	if stored.UpdatedRunID != "run-winner" {
		t.Fatalf("stored updated_run_id = %q, want run-winner", stored.UpdatedRunID)
	}
}

func TestRepoLearnings_KeysAreScopedAndValidated(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	for _, tc := range []struct {
		name                string
		tenant, owner, repo string
	}{
		{"missing tenant", "", "qubitquilt", "boop"},
		{"missing owner", "acme", "", "boop"},
		{"missing repo", "acme", "qubitquilt", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := s.GetRepoLearnings(ctx, tc.tenant, tc.owner, tc.repo); !errors.Is(err, ErrUnknownRepoLearnings) {
				t.Fatalf("get err = %v, want ErrUnknownRepoLearnings", err)
			}
			_, err := s.UpsertRepoLearnings(ctx, RepoLearnings{
				TenantID: tc.tenant, Owner: tc.owner, Repo: tc.repo, Body: "x",
			})
			if err == nil {
				t.Fatal("upsert with an empty key succeeded, want a validation error")
			}
			if errors.Is(err, ErrUnknownRepoLearnings) || errors.Is(err, ErrStaleLearnings) {
				t.Fatalf("empty key surfaced as a sentinel (%v), want a plain validation error", err)
			}
		})
	}
}

func TestRepoLearnings_EmptyBodyIsStorable(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	if _, err := s.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "Acme", Plan: PlanSolo, StorageQuotaGB: 10,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	// The reflection turn is allowed to clear the document. An empty
	// body is a decision, not an absent write.
	saved, err := s.UpsertRepoLearnings(ctx, RepoLearnings{
		TenantID: "acme", Owner: "qubitquilt", Repo: "boop", Body: "",
	})
	if err != nil {
		t.Fatalf("upsert empty: %v", err)
	}
	got, err := s.GetRepoLearnings(ctx, "acme", "qubitquilt", "boop")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.Body != "" || got.Revision != saved.Revision {
		t.Fatalf("got = %+v, want empty body at revision %d", got, saved.Revision)
	}
}

func TestRepoLearnings_ForeignTenantIsRejected(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	// The FK to tenants is what keeps one tenant's document from
	// landing under another's key; the store does not pre-check it.
	_, err := s.UpsertRepoLearnings(ctx, RepoLearnings{
		TenantID: "ghost", Owner: "qubitquilt", Repo: "boop", Body: "# x\n",
	})
	if err == nil {
		t.Fatal("upsert for an unknown tenant succeeded, want a foreign-key failure")
	}
}

// SCOPE, stated plainly because the name once implied more: this
// pins the RETURNED-ROW contract only — that the caller receives the
// values the statement wrote, at the bumped revision, rather than an
// echo of the argument.
//
// It does NOT guard the round-trip hazard that motivated the rework
// (an upsert that commits and then fails its re-read, reporting a
// landed write as a 500). That hazard is removed by construction, not
// covered by a test: the upsert is a single statement with no
// post-commit operation, so there is no seam between the write and
// the reply at which a failure could be injected. Reverting to
// exec-then-re-read would leave this test green — a plain database
// handle cannot fail the second statement on demand, and this repo
// does not use a mocking library. Recorded here so nobody mistakes
// this for the guard it is not.
func TestRepoLearnings_UpsertReturnsTheValuesItWrote(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	if _, err := s.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "Acme", Plan: PlanSolo, StorageQuotaGB: 10,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	created, err := s.UpsertRepoLearnings(ctx, RepoLearnings{
		TenantID: "acme", Owner: "qubitquilt", Repo: "boop",
		Body: "# Build\n", UpdatedRunID: "run-1",
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if created.Revision != 1 || created.Body != "# Build\n" || created.UpdatedRunID != "run-1" {
		t.Fatalf("created = %+v, want revision 1 with its own body and run", created)
	}
	if created.CreatedAt.IsZero() || created.UpdatedAt.IsZero() {
		t.Fatalf("created timestamps missing: %+v", created)
	}

	// The returned row is the statement's own result, not an echo of
	// the argument: the update answer carries the bumped revision.
	updated, err := s.UpsertRepoLearnings(ctx, RepoLearnings{
		TenantID: "acme", Owner: "qubitquilt", Repo: "boop",
		Body: "# Build\n\n- go vet\n", Revision: created.Revision, UpdatedRunID: "run-2",
	})
	if err != nil {
		t.Fatalf("update: %v", err)
	}
	if updated.Revision != 2 {
		t.Fatalf("updated revision = %d, want 2", updated.Revision)
	}
	stored, err := s.GetRepoLearnings(ctx, "acme", "qubitquilt", "boop")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if stored.Revision != updated.Revision || stored.Body != updated.Body {
		t.Fatalf("returned row %+v does not match the stored row %+v", updated, stored)
	}
}

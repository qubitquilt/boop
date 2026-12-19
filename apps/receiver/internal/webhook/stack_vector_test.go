package webhook

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	k8sfake "k8s.io/client-go/kubernetes/fake"

	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

type fakeStackStalenessStore struct {
	descendants []store.StaleDescendant
	pending     map[int]store.PendingReview
	markCalls   int
	upsertCalls int
}

func (f *fakeStackStalenessStore) MarkDescendantsStaleForAncestor(
	_ context.Context,
	_, _, _ string,
	_ int,
	_, _ string,
) ([]store.StaleDescendant, error) {
	f.markCalls++
	return f.descendants, nil
}

func (f *fakeStackStalenessStore) GetPendingReview(_ context.Context, _, _ string, prNumber int) (store.PendingReview, error) {
	if p, ok := f.pending[prNumber]; ok {
		return p, nil
	}
	return store.PendingReview{}, store.ErrUnknownPendingReview
}

func (f *fakeStackStalenessStore) UpsertPendingReview(_ context.Context, p store.PendingReview) error {
	f.upsertCalls++
	if f.pending == nil {
		f.pending = map[int]store.PendingReview{}
	}
	f.pending[p.PRNumber] = p
	return nil
}

func TestBuildStackVectorAndJobEnv(t *testing.T) {
	plan := resolveStackPlan("acme/boop", "main", "feat/step-1", "alice", []StackPR{
		{
			Number:            10,
			State:             "open",
			HeadRef:           "feat/step-1",
			HeadSHA:           "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			HeadRepoFullName:  "acme/boop",
			BaseRef:           "main",
			BaseSHA:           "1111111111111111111111111111111111111111",
			AuthorLogin:       "alice",
			AuthorAssociation: "MEMBER",
			Title:             "Step 1",
		},
	})
	if plan.Status != StackPlanResolved {
		t.Fatalf("plan.Status = %q, want resolved", plan.Status)
	}
	vec := buildStackVector(plan)
	if vec.RootBaseRef != "main" || vec.RootBaseSHA != "1111111111111111111111111111111111111111" {
		t.Fatalf("unexpected root base: %+v", vec)
	}
	if len(vec.Rungs) != 1 || vec.Rungs[0].Number != 10 || vec.Rungs[0].HeadSHA != "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" {
		t.Fatalf("unexpected rungs: %+v", vec.Rungs)
	}
	if key := vec.StackRootKey("acme", "boop"); key != "acme/boop#10" {
		t.Fatalf("StackRootKey = %q, want acme/boop#10", key)
	}

	delta := store.StackAncestorDelta{
		AncestorPR: 10,
		BeforeSHA:  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		AfterSHA:   "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
	}

	// Non-stacked PR omits BOOP_STACK_VECTOR_JSON and BOOP_STACK_ANCESTOR_DELTA_JSON.
	plainJob, err := buildJob(templateVars{
		Owner:          "acme",
		Repo:           "boop",
		Number:         "99",
		SHA:            "cccccccccccccccccccccccccccccccccccccccc",
		SHA7:           "ccccccc",
		BaseRef:        "main",
		Image:          "ghcr.io/qubitquilt/boop-runner:latest",
		ReviewNumber:   "1",
		InstallationID: "42",
		JobName:        "boop-plain-99",
		JobTokenSecret: "test-job-token-secret",
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob plain: %v", err)
	}
	if got := jobEnvValue(*plainJob, "BOOP_STACK_VECTOR_JSON"); got != "" {
		t.Fatalf("BOOP_STACK_VECTOR_JSON must be omitted on non-stacked PR, got %q", got)
	}
	if got := jobEnvValue(*plainJob, "BOOP_STACK_ANCESTOR_DELTA_JSON"); got != "" {
		t.Fatalf("BOOP_STACK_ANCESTOR_DELTA_JSON must be omitted on non-stacked PR, got %q", got)
	}

	// Stacked PR stamps both env vars when present.
	stackedJob, err := buildJob(templateVars{
		Owner:                  "acme",
		Repo:                   "boop",
		Number:                 "11",
		SHA:                    "dddddddddddddddddddddddddddddddddddddddd",
		SHA7:                   "ddddddd",
		BaseRef:                "feat/step-1",
		StackPlanJSON:          marshalStackPlan(plan),
		StackVectorJSON:        vec.CanonicalJSON(),
		StackAncestorDeltaJSON: delta.CanonicalJSON(),
		Image:                  "ghcr.io/qubitquilt/boop-runner:latest",
		ReviewNumber:           "2",
		InstallationID:         "42",
		JobName:                "boop-stacked-11",
		JobTokenSecret:         "test-job-token-secret",
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob stacked: %v", err)
	}
	if got := jobEnvValue(*stackedJob, "BOOP_STACK_VECTOR_JSON"); got != vec.CanonicalJSON() {
		t.Fatalf("BOOP_STACK_VECTOR_JSON = %q, want %q", got, vec.CanonicalJSON())
	}
	if got := jobEnvValue(*stackedJob, "BOOP_STACK_ANCESTOR_DELTA_JSON"); got != delta.CanonicalJSON() {
		t.Fatalf("BOOP_STACK_ANCESTOR_DELTA_JSON = %q, want %q", got, delta.CanonicalJSON())
	}
}

func TestRepairStaleStackDescendants_CoalescesDeltaPerDescendant(t *testing.T) {
	fakeStore := &fakeStackStalenessStore{
		descendants: []store.StaleDescendant{
			{
				TenantID:       "acme",
				Owner:          "acme",
				Repo:           "boop",
				PRNumber:       11,
				HeadSHA:        "cccccccccccccccccccccccccccccccccccccccc",
				BaseRef:        "feat/step-1",
				InstallationID: 42,
				StaleRunIDs:    []string{"run-11-a"},
			},
			{
				TenantID:       "acme",
				Owner:          "acme",
				Repo:           "boop",
				PRNumber:       12,
				HeadSHA:        "dddddddddddddddddddddddddddddddddddddddd",
				BaseRef:        "feat/step-2",
				InstallationID: 42,
				StaleRunIDs:    []string{"run-12-a"},
			},
		},
	}

	h := &Handler{
		logger:                 slog.New(slog.NewTextHandler(io.Discard, nil)),
		kube:                   k8sfake.NewSimpleClientset(),
		cfg:                    Config{TargetNamespace: "dev-tools"},
		stackStalenessOverride: fakeStore,
	}

	// First push on ancestor PR #10: aaaa -> bbbb.
	n1 := h.repairStaleStackDescendants(context.Background(), "del-1", 42, "acme", prMeta{
		Action:    "synchronize",
		Owner:     "acme",
		Repo:      "boop",
		Number:    10,
		BeforeSHA: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		AfterSHA:  "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
	})
	if n1 != 2 {
		t.Fatalf("first repair enqueued %d descendants, want 2", n1)
	}
	if len(fakeStore.pending) != 2 {
		t.Fatalf("pending count = %d, want 2", len(fakeStore.pending))
	}
	p11 := fakeStore.pending[11]
	if p11.Reason != ancestorSynchronizeReason {
		t.Fatalf("p11.Reason = %q, want %q", p11.Reason, ancestorSynchronizeReason)
	}
	d1, ok := store.ParseStackAncestorDelta(p11.AncestorDeltaJSON)
	if !ok || d1.AncestorPR != 10 || d1.BeforeSHA != "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" || d1.AfterSHA != "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" {
		t.Fatalf("unexpected delta after first push: (%+v, %v)", d1, ok)
	}

	// Second push on ancestor PR #10 before drain: bbbb -> eeee.
	// Must coalesce to earliest before (aaaa) -> latest after (eeee).
	n2 := h.repairStaleStackDescendants(context.Background(), "del-2", 42, "acme", prMeta{
		Action:    "synchronize",
		Owner:     "acme",
		Repo:      "boop",
		Number:    10,
		BeforeSHA: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		AfterSHA:  "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
	})
	if n2 != 2 {
		t.Fatalf("second repair enqueued %d descendants, want 2", n2)
	}
	if len(fakeStore.pending) != 2 {
		t.Fatalf("pending count after coalesce = %d, want 2 (one per descendant)", len(fakeStore.pending))
	}
	d2, ok := store.ParseStackAncestorDelta(fakeStore.pending[11].AncestorDeltaJSON)
	if !ok || d2.BeforeSHA != "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" || d2.AfterSHA != "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" {
		t.Fatalf("coalesced delta = (%+v, %v), want before=aaaa after=eeee", d2, ok)
	}
}

func TestHandleSynchronizeCoalesce_NonStackedUnchangedAndStackedRepairedAck(t *testing.T) {
	h := &Handler{
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		kube:   k8sfake.NewSimpleClientset(),
		cfg:    Config{TargetNamespace: "dev-tools"},
	}

	// Non-stacked synchronize (0 repaired descendants) keeps ignored ack.
	rec := httptest.NewRecorder()
	h.handleSynchronizeCoalesce(context.Background(), rec, "del-plain", 42, "acme", prMeta{
		Action:  "synchronize",
		Owner:   "acme",
		Repo:    "boop",
		Number:  5,
		HeadSHA: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		BaseRef: "main",
	}, 0)
	if rec.Code != http.StatusAccepted || !strings.Contains(rec.Body.String(), `"status":"ignored"`) {
		t.Fatalf("non-stacked synchronize ack = %d %s, want 202 ignored", rec.Code, rec.Body.String())
	}

	// Ancestor synchronize with repaired descendants acks accepted.
	rec2 := httptest.NewRecorder()
	h.handleSynchronizeCoalesce(context.Background(), rec2, "del-anc", 42, "acme", prMeta{
		Action:  "synchronize",
		Owner:   "acme",
		Repo:    "boop",
		Number:  10,
		HeadSHA: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		BaseRef: "main",
	}, 2)
	if rec2.Code != http.StatusAccepted || !strings.Contains(rec2.Body.String(), `"status":"accepted"`) {
		t.Fatalf("ancestor synchronize ack = %d %s, want 202 accepted", rec2.Code, rec2.Body.String())
	}
}

func TestQueuedSubmitArgs_PropagatesAncestorDelta(t *testing.T) {
	deltaJSON := (store.StackAncestorDelta{
		AncestorPR: 10,
		BeforeSHA:  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		AfterSHA:   "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
	}).CanonicalJSON()

	args := queuedSubmitArgs(store.PendingReview{
		TenantID:          "acme",
		Owner:             "acme",
		Repo:              "boop",
		PRNumber:          11,
		HeadSHA:           "cccccccccccccccccccccccccccccccccccccccc",
		BaseRef:           "feat/step-1",
		InstallationID:    42,
		AncestorDeltaJSON: deltaJSON,
		Reason:            ancestorSynchronizeReason,
	}, &boopgithub.PullRequest{
		HeadSHA:       "cccccccccccccccccccccccccccccccccccccccc",
		BaseRef:       "feat/step-1",
		DefaultBranch: "main",
		Title:         "Step 2",
		AuthorLogin:   "alice",
	})

	if args.stackAncestorDeltaJSON != deltaJSON {
		t.Fatalf("stackAncestorDeltaJSON = %q, want %q", args.stackAncestorDeltaJSON, deltaJSON)
	}
	if args.reason != ancestorSynchronizeReason {
		t.Fatalf("reason = %q, want %q", args.reason, ancestorSynchronizeReason)
	}
}

func TestTenantRunResponse_ExposesStackVectorAndStaleness(t *testing.T) {
	staleAt := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	vecJSON := (store.StackVector{
		RootBaseRef: "main",
		RootBaseSHA: "1111111111111111111111111111111111111111",
		Rungs:       []store.StackVectorRung{{Number: 10, HeadSHA: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}},
	}).CanonicalJSON()

	resp := newTenantRunResponse(store.RunWithTelemetry{
		Run: store.Run{
			ID:          "run-1",
			Owner:       "acme",
			Repo:        "boop",
			PRNumber:    11,
			CommitSHA:   "cccccccccccccccccccccccccccccccccccccccc",
			Status:      store.StatusSucceeded,
			StackVector: vecJSON,
			Stale:       true,
			StaleAt:     &staleAt,
			StaleReason: "ancestor PR #10 moved (aaaaaaa -> bbbbbbb)",
		},
	})
	raw, err := json.Marshal(resp)
	if err != nil {
		t.Fatalf("marshal TenantRunResponse: %v", err)
	}
	s := string(raw)
	if !strings.Contains(s, `"stack_vector":`) || !strings.Contains(s, `"stale":true`) || !strings.Contains(s, `"stale_reason":"ancestor PR #10 moved`) {
		t.Fatalf("TenantRunResponse JSON missing stack vector/staleness fields: %s", s)
	}
}

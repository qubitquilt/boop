package webhook

// BOOP-559: the anchor is carried by the intent into the identity's
// hash, and the tenant's runs list is about reviews by default.

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// Both halves of the anchor reach the identity through the intent.
// A PR review and a ticket plan of the same SHA are two run ids.
func TestBOOP559_IntentCarriesTheAnchorIntoTheRunID(t *testing.T) {
	base := ReviewIntent{
		TenantID: "acme",
		Owner:    "qubitquilt",
		Repo:     "boop",
		PRNumber: 42,
		HeadSHA:  "f0674163ec69aefa32f4f0e85778bea42fd4df67",
		Profile:  store.ProfileReview,
	}
	review := base
	review.AnchorType = string(store.AnchorTypePR)
	review.AnchorRef = "42"
	planning := base
	planning.AnchorType = string(store.AnchorTypeTicket)
	planning.AnchorRef = "BOOP-559"
	otherTicket := base
	otherTicket.AnchorType = string(store.AnchorTypeTicket)
	otherTicket.AnchorRef = "BOOP-560"

	if review.JobName() == planning.JobName() {
		t.Errorf("a PR review and a ticket plan share the run id %q", review.JobName())
	}
	if planning.JobName() == otherTicket.JobName() {
		t.Errorf("two different tickets share the run id %q", planning.JobName())
	}
	// The wire form carries both fields for the enqueuer (BOOP-525).
	raw, err := json.Marshal(planning)
	if err != nil {
		t.Fatalf("marshal intent: %v", err)
	}
	if !strings.Contains(string(raw), `"anchor_type":"ticket"`) || !strings.Contains(string(raw), `"anchor_ref":"BOOP-559"`) {
		t.Errorf("the intent's wire form is missing the anchor: %s", raw)
	}
}

// The tenant runs list defaults to the review facet. A planning run
// does not appear in it, but ?facet=planning finds it; an unknown
// facet is a named 400.
func TestBOOP559_TenantRunsFilterToTheReviewFacet(t *testing.T) {
	srv, st := newTenantAPIFixture(t)
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	member := sessionToken(t, sessions, "acme", 777, store.RoleMember)

	ctx := context.Background()
	started := time.Now().UTC().Add(-time.Minute)
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:         "boop-planning-acme-boop-0a1b2c3d4e",
		TenantID:   "acme",
		Owner:      "acme",
		Repo:       "boop",
		PRNumber:   0,
		AnchorType: string(store.AnchorTypeTicket),
		AnchorRef:  "BOOP-559",
		Facet:      store.ProfilePlanning,
		CommitSHA:  "abc1234",
		Status:     store.StatusPending,
		StartedAt:  started,
	}); err != nil {
		t.Fatalf("seed planning run: %v", err)
	}

	// The default page has the two review runs from the fixture but
	// not the planning run.
	status, body := tenantAPIGet(t, srv, member, "/api/tenants/acme/runs")
	if status != http.StatusOK {
		t.Fatalf("default list: status = %d, body = %s", status, body)
	}
	var page TenantRunsResponse
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatalf("decode default list: %v", err)
	}
	for _, run := range page.Runs {
		if run.ID == "boop-planning-acme-boop-0a1b2c3d4e" {
			t.Error("a planning run appeared in the default review list")
		}
	}
	if len(page.Runs) != 2 {
		t.Errorf("default list = %d runs, want the fixture's 2 review runs", len(page.Runs))
	}

	// An explicit facet names the planning run and the anchor it
	// carries on the wire.
	status, body = tenantAPIGet(t, srv, member, "/api/tenants/acme/runs?facet=planning")
	if status != http.StatusOK {
		t.Fatalf("planning list: status = %d, body = %s", status, body)
	}
	page = TenantRunsResponse{}
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatalf("decode planning list: %v", err)
	}
	if len(page.Runs) != 1 || page.Runs[0].ID != "boop-planning-acme-boop-0a1b2c3d4e" {
		t.Fatalf("planning list = %+v, want the one planning run", page.Runs)
	}
	if page.Runs[0].AnchorType != string(store.AnchorTypeTicket) || page.Runs[0].AnchorRef != "BOOP-559" {
		t.Errorf("anchor on the wire = (%q, %q), want (ticket, BOOP-559)", page.Runs[0].AnchorType, page.Runs[0].AnchorRef)
	}

	// An unknown facet is a 400 naming the parameter.
	status, body = tenantAPIGet(t, srv, member, "/api/tenants/acme/runs?facet=issue")
	if status != http.StatusBadRequest {
		t.Fatalf("unknown facet: status = %d, want 400; body = %s", status, body)
	}
	if !strings.Contains(body, "facet") {
		t.Errorf("the 400 does not name the facet parameter: %s", body)
	}
}

// A run written before migration 68 has an empty anchor_ref on the
// row. The member-facing projection fills it from the PR number, so
// the API never serves an empty reference for a PR run.
func TestBOOP559_TenantResponseFillsTheLegacyAnchorRef(t *testing.T) {
	got := newTenantRunResponse(store.RunWithTelemetry{Run: store.Run{
		ID:       "boop-review-acme-boop-31-legacy",
		PRNumber: 31,
	}})
	if got.AnchorType != string(store.AnchorTypePR) || got.AnchorRef != "31" {
		t.Errorf("anchor on the wire = (%q, %q), want (pr, 31)", got.AnchorType, got.AnchorRef)
	}
}

// A ticket run has no PR, so its rerun's attempt comes from the anchor
// count, not the PR count. Drive one through the rerun resolver and the
// run-row write: the name the row is keyed by and the anchor columns
// must be one identity. The Job build itself still requires a positive
// PR number and is out of this ticket's scope.
func TestBOOP559_TicketRerunKeepsOneIdentity(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	h := newSubmitCoreTestHandler(st, kubefake.NewSimpleClientset())

	prior := store.Run{
		ID:         "boop-planning-acme-boop-0a1b2c3d4e",
		TenantID:   "acme",
		Owner:      "acme",
		Repo:       "boop",
		PRNumber:   0,
		AnchorType: string(store.AnchorTypeTicket),
		AnchorRef:  "BOOP-559",
		// Only the review profile is seeded in this fixture; the
		// anchor, not the facet, is what this test exercises.
		Facet:          store.ProfileReview,
		CommitSHA:      "aaaaaaa",
		BaseRef:        "main",
		ReviewNumber:   1,
		InstallationID: 12345,
		Status:         store.StatusSucceeded,
		StartedAt:      time.Now().UTC(),
	}
	if _, err := st.UpsertRun(ctx, prior); err != nil {
		t.Fatalf("seed ticket run: %v", err)
	}

	resolved, err := h.resolveIntentFromPriorRun(ctx, prior, "replan", RerunTarget{})
	if err != nil {
		t.Fatalf("resolveIntentFromPriorRun: %v", err)
	}
	intent := resolved.Intent
	if intent.Attempt != 1 {
		t.Errorf("attempt = %d, want 1 (the ticket anchor already has one run)", intent.Attempt)
	}
	if intent.AnchorType != string(store.AnchorTypeTicket) || intent.AnchorRef != "BOOP-559" {
		t.Errorf("intent anchor = (%q, %q), want (ticket, BOOP-559)", intent.AnchorType, intent.AnchorRef)
	}
	if intent.JobName() == prior.ID {
		t.Errorf("rerun reused the prior run id %q", prior.ID)
	}

	// This is the run row submitIntent would write for the intent.
	row, err := st.CreateRerun(ctx, store.Run{
		ID:          intent.JobName(),
		TenantID:    intent.TenantID,
		Owner:       intent.Owner,
		Repo:        intent.Repo,
		PRNumber:    intent.PRNumber,
		AnchorType:  intent.AnchorType,
		AnchorRef:   intent.AnchorRef,
		Facet:       intent.Profile,
		CommitSHA:   intent.HeadSHA,
		BaseRef:     intent.BaseRef,
		Status:      store.StatusPending,
		StartedAt:   time.Now().UTC(),
		ParentRunID: intent.ParentRunID,
		Attempt:     intent.Attempt,
	}, prior.ID)
	if err != nil {
		t.Fatalf("write the rerun row: %v", err)
	}
	if row.AnchorType != string(store.AnchorTypeTicket) || row.AnchorRef != "BOOP-559" || row.Attempt != 1 || row.PRNumber != 0 {
		t.Errorf("persisted run = (anchor %q/%q, attempt %d, pr %d), want (ticket/BOOP-559, 1, 0)",
			row.AnchorType, row.AnchorRef, row.Attempt, row.PRNumber)
	}
}

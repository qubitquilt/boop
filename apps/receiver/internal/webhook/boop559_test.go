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

package store

// The webhook event log (BOOP-536).
//
// The table is the receiver's durable record of what it accepted, and
// its delivery id is the dedupe key. These tests pin the three things
// that matter: the row round trips, the dedupe answers on the
// completion, and the payload's window prunes the body and nothing
// else.

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

// TestBOOP536_TheEventRowRoundTrips pins the row's shape.
func TestBOOP536_TheEventRowRoundTrips(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	number := 7

	written, claimed, err := s.ClaimWebhookEvent(ctx, WebhookEvent{
		ID:             "delivery-1",
		EventType:      "pull_request",
		TenantID:       "acme",
		InstallationID: 12345,
		SubjectType:    "pull_request",
		SubjectRef:     "7",
		PRNumber:       &number,
		HeadSHA:        "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		HMACOutcome:    WebhookHMACVerified,
		Payload:        `{"action":"opened"}`,
	})
	if err != nil {
		t.Fatalf("ClaimWebhookEvent: %v", err)
	}
	if !claimed {
		t.Fatal("the first delivery did not get the claim")
	}
	if written.Outcome != WebhookEventAccepted {
		t.Errorf("the outcome = %q, want %q", written.Outcome, WebhookEventAccepted)
	}
	if written.PayloadExpiresAt.IsZero() {
		t.Error("the payload expiry is zero; the window was not applied")
	}

	read, err := s.GetWebhookEvent(ctx, "delivery-1")
	if err != nil {
		t.Fatalf("GetWebhookEvent: %v", err)
	}
	if read.EventType != "pull_request" {
		t.Errorf("the event type = %q, want pull_request", read.EventType)
	}
	if read.TenantID != "acme" {
		t.Errorf("the tenant = %q, want acme", read.TenantID)
	}
	if read.InstallationID != 12345 {
		t.Errorf("the installation = %d, want 12345", read.InstallationID)
	}
	if read.SubjectType != "pull_request" || read.SubjectRef != "7" {
		t.Errorf("the subject = %q/%q, want pull_request/7", read.SubjectType, read.SubjectRef)
	}
	if read.PRNumber == nil || *read.PRNumber != 7 {
		t.Errorf("the pull request number = %v, want 7", read.PRNumber)
	}
	if read.HeadSHA != "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" {
		t.Errorf("the head = %q, want the SHA", read.HeadSHA)
	}
	if read.HMACOutcome != WebhookHMACVerified {
		t.Errorf("the hmac outcome = %q, want %q", read.HMACOutcome, WebhookHMACVerified)
	}
	if read.Outcome != WebhookEventAccepted {
		t.Errorf("the outcome = %q, want %q", read.Outcome, WebhookEventAccepted)
	}
	if read.Payload != `{"action":"opened"}` {
		t.Errorf("the payload = %q, want the body", read.Payload)
	}
	if read.ReceivedAt.IsZero() {
		t.Error("the received time is zero")
	}

	// An unknown delivery id is the sentinel, not an empty row.
	_, err = s.GetWebhookEvent(ctx, "delivery-nope")
	if !errors.Is(err, ErrUnknownWebhookEvent) {
		t.Errorf("the error = %v, want ErrUnknownWebhookEvent", err)
	}
}

// TestBOOP536_TheDedupeAnswersOnTheCompletion is the load-bearing
// one.
//
// A delivery whose handler finished is a duplicate when it arrives
// again. A delivery whose handler did not finish is a retry GitHub is
// allowed to make: swallowing it would lose the work.
func TestBOOP536_TheDedupeAnswersOnTheCompletion(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	// A delivery nobody has seen is not a duplicate.
	completed, err := s.WebhookEventCompleted(ctx, "delivery-1")
	if err != nil {
		t.Fatalf("WebhookEventCompleted: %v", err)
	}
	if completed {
		t.Error("an unseen delivery was read as a duplicate")
	}

	if _, claimed, err := s.ClaimWebhookEvent(ctx, WebhookEvent{
		ID:          "delivery-1",
		EventType:   "pull_request",
		HMACOutcome: WebhookHMACVerified,
	}); err != nil {
		t.Fatalf("ClaimWebhookEvent: %v", err)
	} else if !claimed {
		t.Fatal("the first delivery did not get the claim")
	}

	// Accepted but not completed: not a duplicate yet.
	completed, err = s.WebhookEventCompleted(ctx, "delivery-1")
	if err != nil {
		t.Fatalf("WebhookEventCompleted: %v", err)
	}
	if completed {
		t.Error("an accepted delivery was read as a duplicate")
	}

	if err := s.CompleteWebhookEvent(ctx, "delivery-1", WebhookEventCompleted); err != nil {
		t.Fatalf("CompleteWebhookEvent: %v", err)
	}
	completed, err = s.WebhookEventCompleted(ctx, "delivery-1")
	if err != nil {
		t.Fatalf("WebhookEventCompleted: %v", err)
	}
	if !completed {
		t.Error("a completed delivery was not read as a duplicate")
	}

	// Completing a delivery nobody recorded is an error, not a
	// silent no-op.
	if err := s.CompleteWebhookEvent(ctx, "delivery-nope", WebhookEventCompleted); !errors.Is(err, ErrUnknownWebhookEvent) {
		t.Errorf("the error = %v, want ErrUnknownWebhookEvent", err)
	}
	// An outcome nothing reads is refused: a row with an outcome the
	// dedupe cannot answer on is a row the dedupe is silent about.
	if err := s.CompleteWebhookEvent(ctx, "delivery-1", "whatever"); err == nil {
		t.Error("the writer accepted an outcome outside the vocabulary")
	}
}

// TestBOOP536_TheClaimIsHeldByOneDelivery is the concurrency
// guarantee.
//
// Two deliveries of the same id can arrive at the same moment. The
// claim is atomic, so exactly one of them holds it: the other is told
// the delivery is a duplicate and does no work.
func TestBOOP536_TheClaimIsHeldByOneDelivery(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	ev := WebhookEvent{
		ID:          "delivery-1",
		EventType:   "pull_request",
		HMACOutcome: WebhookHMACVerified,
	}

	var (
		wg       sync.WaitGroup
		start    = make(chan struct{})
		claimed  = make([]bool, 2)
		failures = make([]error, 2)
	)
	for i := range claimed {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			_, ok, err := s.ClaimWebhookEvent(ctx, ev)
			claimed[i] = ok
			failures[i] = err
		}(i)
	}
	close(start)
	wg.Wait()

	for i, err := range failures {
		if err != nil {
			t.Fatalf("the claim %d failed: %v", i, err)
		}
	}
	held := 0
	for _, ok := range claimed {
		if ok {
			held++
		}
	}
	if held != 1 {
		t.Errorf("%d deliveries held the claim, want exactly 1", held)
	}
}

// TestBOOP536_TheClaimAnswersOnTheRowsOutcome pins what the claim
// takes over and what it does not.
//
// A delivery nobody has seen is claimable. A delivery that failed is
// claimable: GitHub's retry of it is processed rather than swallowed.
// A delivery that finished is not (it is a duplicate), and a delivery
// the receiver is holding is not either: that is what stops two
// concurrent deliveries from doing the work twice.
func TestBOOP536_TheClaimAnswersOnTheRowsOutcome(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	ev := WebhookEvent{
		ID:          "delivery-1",
		EventType:   "pull_request",
		TenantID:    "acme",
		HMACOutcome: WebhookHMACVerified,
		Payload:     "first",
	}
	if _, claimed, err := s.ClaimWebhookEvent(ctx, ev); err != nil {
		t.Fatalf("ClaimWebhookEvent: %v", err)
	} else if !claimed {
		t.Fatal("the first delivery did not get the claim")
	}

	// The delivery is held: it is not claimable.
	if _, claimed, err := s.ClaimWebhookEvent(ctx, ev); err != nil {
		t.Fatalf("ClaimWebhookEvent: %v", err)
	} else if claimed {
		t.Error("a delivery the receiver is holding was claimed twice")
	}

	// The handler finished: it is a duplicate, not claimable.
	if err := s.CompleteWebhookEvent(ctx, "delivery-1", WebhookEventCompleted); err != nil {
		t.Fatalf("CompleteWebhookEvent: %v", err)
	}
	if _, claimed, err := s.ClaimWebhookEvent(ctx, ev); err != nil {
		t.Fatalf("ClaimWebhookEvent: %v", err)
	} else if claimed {
		t.Error("a finished delivery was claimed again")
	}

	// The handler failed: the retry is claimable, and it carries the
	// newer facts.
	if err := s.CompleteWebhookEvent(ctx, "delivery-1", WebhookEventFailed); err != nil {
		t.Fatalf("CompleteWebhookEvent: %v", err)
	}
	ev.Payload = "second"
	if _, claimed, err := s.ClaimWebhookEvent(ctx, ev); err != nil {
		t.Fatalf("ClaimWebhookEvent: %v", err)
	} else if !claimed {
		t.Error("the retry of a failed delivery did not get the claim")
	}

	// A claim whose lease ran out is claimable again: a receiver that
	// died holding it must not swallow the delivery for the rest of
	// the row's life.
	if _, err := s.db.ExecContext(ctx, `
		UPDATE webhook_events SET updated_at = $2 WHERE id = $1
	`, "delivery-1", time.Now().UTC().Add(-2*DefaultWebhookEventClaimLease).Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("age the claim: %v", err)
	}
	if _, claimed, err := s.ClaimWebhookEvent(ctx, ev); err != nil {
		t.Fatalf("ClaimWebhookEvent: %v", err)
	} else if !claimed {
		t.Error("a claim whose lease ran out was not claimable")
	}

	read, err := s.GetWebhookEvent(ctx, "delivery-1")
	if err != nil {
		t.Fatalf("GetWebhookEvent: %v", err)
	}
	if read.Payload != "second" {
		t.Errorf("the payload = %q, want the retry's payload", read.Payload)
	}
	if read.Outcome != WebhookEventAccepted {
		t.Errorf("the outcome = %q, want %q (the retry has not finished)", read.Outcome, WebhookEventAccepted)
	}
	completed, err := s.WebhookEventCompleted(ctx, "delivery-1")
	if err != nil {
		t.Fatalf("WebhookEventCompleted: %v", err)
	}
	if completed {
		t.Error("the retry was read as a duplicate")
	}

	// One row, not two.
	rows, err := s.ListWebhookEvents(ctx, "acme", 10)
	if err != nil {
		t.Fatalf("ListWebhookEvents: %v", err)
	}
	if len(rows) != 1 {
		t.Errorf("the tenant's events = %d, want 1", len(rows))
	}
}

// TestBOOP536_TheRowWindowDeletesTheOldRows pins the retention
// policy.
//
// A row per delivery is unbounded growth, so the row has a window.
// The window is the dedupe's horizon and the graph importer's lag, and
// it is written down in the store; this test says the rows outside it
// go and the rows inside it stay.
func TestBOOP536_TheRowWindowDeletesTheOldRows(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	old := time.Now().UTC().Add(-DefaultWebhookEventRowWindow - time.Hour)
	recent := time.Now().UTC().Add(-DefaultWebhookEventRowWindow + time.Hour)

	if _, claimed, err := s.ClaimWebhookEvent(ctx, WebhookEvent{
		ID: "delivery-old", EventType: "pull_request", TenantID: "acme",
		HMACOutcome: WebhookHMACVerified, ReceivedAt: old,
	}); err != nil {
		t.Fatalf("ClaimWebhookEvent: %v", err)
	} else if !claimed {
		t.Fatal("the old delivery did not get the claim")
	}
	if _, claimed, err := s.ClaimWebhookEvent(ctx, WebhookEvent{
		ID: "delivery-recent", EventType: "pull_request", TenantID: "acme",
		HMACOutcome: WebhookHMACVerified, ReceivedAt: recent,
	}); err != nil {
		t.Fatalf("ClaimWebhookEvent: %v", err)
	} else if !claimed {
		t.Fatal("the recent delivery did not get the claim")
	}

	cutoff := time.Now().UTC().Add(-DefaultWebhookEventRowWindow)
	pruned, err := s.PruneWebhookEventRows(ctx, cutoff, 0)
	if err != nil {
		t.Fatalf("PruneWebhookEventRows: %v", err)
	}
	if pruned != 1 {
		t.Errorf("pruned = %d, want 1 (the row outside the window)", pruned)
	}

	if _, err := s.GetWebhookEvent(ctx, "delivery-old"); !errors.Is(err, ErrUnknownWebhookEvent) {
		t.Errorf("the error = %v, want ErrUnknownWebhookEvent (the row is outside the window)", err)
	}
	if _, err := s.GetWebhookEvent(ctx, "delivery-recent"); err != nil {
		t.Errorf("the row inside the window was deleted: %v", err)
	}

	// The delete is bounded: one pass removes at most the batch.
	if _, claimed, err := s.ClaimWebhookEvent(ctx, WebhookEvent{
		ID: "delivery-old-2", EventType: "pull_request", TenantID: "acme",
		HMACOutcome: WebhookHMACVerified, ReceivedAt: old,
	}); err != nil {
		t.Fatalf("ClaimWebhookEvent: %v", err)
	} else if !claimed {
		t.Fatal("the second old delivery did not get the claim")
	}
	pruned, err = s.PruneWebhookEventRows(ctx, cutoff, 1)
	if err != nil {
		t.Fatalf("PruneWebhookEventRows: %v", err)
	}
	if pruned != 1 {
		t.Errorf("pruned = %d, want 1 (the batch is one row)", pruned)
	}
}

// TestBOOP536_ThePayloadWindowPrunesTheBodyAndKeepsTheFacts pins
// the retention split.
//
// The payload is the short-lived part. The facts around it live with
// the row, and the row has its own window; this test says the body
// goes first and the facts stay until the row's window closes.
func TestBOOP536_ThePayloadWindowPrunesTheBodyAndKeepsTheFacts(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	number := 7

	if _, _, err := s.ClaimWebhookEvent(ctx, WebhookEvent{
		ID:               "delivery-1",
		EventType:        "pull_request",
		TenantID:         "acme",
		SubjectType:      "pull_request",
		SubjectRef:       "7",
		PRNumber:         &number,
		HeadSHA:          "aaaaaaa",
		HMACOutcome:      WebhookHMACVerified,
		Payload:          `{"action":"opened"}`,
		PayloadExpiresAt: time.Now().UTC().Add(time.Hour),
	}); err != nil {
		t.Fatalf("ClaimWebhookEvent: %v", err)
	}

	// Before the window closes, nothing is pruned.
	pruned, err := s.PruneWebhookEventPayloads(ctx, time.Now().UTC())
	if err != nil {
		t.Fatalf("PruneWebhookEventPayloads: %v", err)
	}
	if pruned != 0 {
		t.Errorf("pruned = %d, want 0 (the window has not closed)", pruned)
	}

	// After it closes, the body goes and the row stays.
	pruned, err = s.PruneWebhookEventPayloads(ctx, time.Now().UTC().Add(2*time.Hour))
	if err != nil {
		t.Fatalf("PruneWebhookEventPayloads: %v", err)
	}
	if pruned != 1 {
		t.Errorf("pruned = %d, want 1", pruned)
	}

	read, err := s.GetWebhookEvent(ctx, "delivery-1")
	if err != nil {
		t.Fatalf("GetWebhookEvent: %v", err)
	}
	if read.Payload != "" {
		t.Errorf("the payload = %q, want it pruned", read.Payload)
	}
	if read.EventType != "pull_request" {
		t.Errorf("the event type = %q, want it kept", read.EventType)
	}
	if read.PRNumber == nil || *read.PRNumber != 7 {
		t.Errorf("the pull request number = %v, want it kept", read.PRNumber)
	}
	if read.HeadSHA != "aaaaaaa" {
		t.Errorf("the head = %q, want it kept", read.HeadSHA)
	}
	if read.TenantID != "acme" {
		t.Errorf("the tenant = %q, want it kept", read.TenantID)
	}
}

// TestBOOP536_TheEventsAreListedPerTenant pins the reader's scope.
//
// The events are the tenant's, so the reader is tenant-scoped. The
// legacy path's deliveries belong to no tenant, and they are read
// under the empty tenant id.
func TestBOOP536_TheEventsAreListedPerTenant(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	for _, ev := range []WebhookEvent{
		{ID: "delivery-1", EventType: "pull_request", TenantID: "acme", HMACOutcome: WebhookHMACVerified},
		{ID: "delivery-2", EventType: "issue_comment", TenantID: "acme", HMACOutcome: WebhookHMACVerified},
		{ID: "delivery-3", EventType: "pull_request", TenantID: "globex", HMACOutcome: WebhookHMACVerified},
		{ID: "delivery-4", EventType: "pull_request", TenantID: "", HMACOutcome: WebhookHMACLegacy},
	} {
		if _, _, err := s.ClaimWebhookEvent(ctx, ev); err != nil {
			t.Fatalf("ClaimWebhookEvent %s: %v", ev.ID, err)
		}
	}

	rows, err := s.ListWebhookEvents(ctx, "acme", 10)
	if err != nil {
		t.Fatalf("ListWebhookEvents: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("acme's events = %d, want 2", len(rows))
	}
	for _, row := range rows {
		if row.TenantID != "acme" {
			t.Errorf("the reader returned a row for %q", row.TenantID)
		}
	}

	legacy, err := s.ListWebhookEvents(ctx, "", 10)
	if err != nil {
		t.Fatalf("ListWebhookEvents (the legacy path): %v", err)
	}
	if len(legacy) != 1 || legacy[0].ID != "delivery-4" {
		t.Errorf("the legacy path's events = %v, want delivery-4", legacy)
	}
}

// TestBOOP536_TheEventRowRefusesAnEmptyIdentity pins the writer's
// guards.
func TestBOOP536_TheEventRowRefusesAnEmptyIdentity(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	cases := []struct {
		name string
		ev   WebhookEvent
	}{
		{name: "no delivery id", ev: WebhookEvent{EventType: "pull_request", HMACOutcome: WebhookHMACVerified}},
		{name: "no event type", ev: WebhookEvent{ID: "delivery-1", HMACOutcome: WebhookHMACVerified}},
		{name: "no hmac outcome", ev: WebhookEvent{ID: "delivery-1", EventType: "pull_request"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, err := s.ClaimWebhookEvent(ctx, tc.ev); err == nil {
				t.Error("the writer accepted an event with no identity")
			}
		})
	}
}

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
	"testing"
	"time"
)

// TestBOOP536_TheEventRowRoundTrips pins the row's shape.
func TestBOOP536_TheEventRowRoundTrips(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	number := 7

	written, err := s.RecordWebhookEvent(ctx, WebhookEvent{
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
		t.Fatalf("RecordWebhookEvent: %v", err)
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

	if _, err := s.RecordWebhookEvent(ctx, WebhookEvent{
		ID:          "delivery-1",
		EventType:   "pull_request",
		HMACOutcome: WebhookHMACVerified,
	}); err != nil {
		t.Fatalf("RecordWebhookEvent: %v", err)
	}

	// Accepted but not completed: not a duplicate yet.
	completed, err = s.WebhookEventCompleted(ctx, "delivery-1")
	if err != nil {
		t.Fatalf("WebhookEventCompleted: %v", err)
	}
	if completed {
		t.Error("an accepted delivery was read as a duplicate")
	}

	if err := s.CompleteWebhookEvent(ctx, "delivery-1"); err != nil {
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
	if err := s.CompleteWebhookEvent(ctx, "delivery-nope"); !errors.Is(err, ErrUnknownWebhookEvent) {
		t.Errorf("the error = %v, want ErrUnknownWebhookEvent", err)
	}
}

// TestBOOP536_ARecordedDeliveryUpdatesItsRow pins the retry's
// behaviour.
//
// GitHub's retry of a delivery that failed carries the same delivery
// id. The row is updated rather than duplicated, and its outcome goes
// back to "accepted": this attempt has not finished either.
func TestBOOP536_ARecordedDeliveryUpdatesItsRow(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	if _, err := s.RecordWebhookEvent(ctx, WebhookEvent{
		ID: "delivery-1", EventType: "pull_request", TenantID: "acme",
		HMACOutcome: WebhookHMACVerified, Payload: "first",
	}); err != nil {
		t.Fatalf("RecordWebhookEvent: %v", err)
	}
	if err := s.CompleteWebhookEvent(ctx, "delivery-1"); err != nil {
		t.Fatalf("CompleteWebhookEvent: %v", err)
	}

	if _, err := s.RecordWebhookEvent(ctx, WebhookEvent{
		ID: "delivery-1", EventType: "pull_request", TenantID: "acme",
		HMACOutcome: WebhookHMACVerified, Payload: "second",
	}); err != nil {
		t.Fatalf("RecordWebhookEvent (the retry): %v", err)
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

// TestBOOP536_ThePayloadWindowPrunesTheBodyAndKeepsTheFacts pins
// the retention split.
//
// The payload is the short-lived part. The facts around it are what
// the routing table and the graph are built from, and they do not
// expire.
func TestBOOP536_ThePayloadWindowPrunesTheBodyAndKeepsTheFacts(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	number := 7

	if _, err := s.RecordWebhookEvent(ctx, WebhookEvent{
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
		t.Fatalf("RecordWebhookEvent: %v", err)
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
		if _, err := s.RecordWebhookEvent(ctx, ev); err != nil {
			t.Fatalf("RecordWebhookEvent %s: %v", ev.ID, err)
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
			if _, err := s.RecordWebhookEvent(ctx, tc.ev); err == nil {
				t.Error("the writer accepted an event with no identity")
			}
		})
	}
}

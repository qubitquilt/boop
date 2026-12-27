package webhook

// The event vocabulary, the event recorder and the durable dedupe
// (BOOP-536).
//
// Three things are pinned here:
//
//   - the vocabulary and the subject rules agree, in both directions;
//   - a delivery is recorded with the facts the graph needs;
//   - a redelivery after a receiver restart is a redelivery, and a
//     delivery that failed stays retryable.

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// TestBOOP536_TheVocabularyAndTheSubjectRulesAgree is the contract
// test.
//
// The routing table's default rows are checked against the event
// vocabulary, and the vocabulary is checked against the subject rules:
// an event type the receiver accepts with no subject rule has no
// subject, and a rule for an event type the receiver never accepts is
// a rule for an event that never arrives.
//
// The routing table itself lands with BOOP-562; until then this
// vocabulary and these rules are what it will be checked against.
func TestBOOP536_TheVocabularyAndTheSubjectRulesAgree(t *testing.T) {
	seen := map[string]bool{}
	for _, event := range webhookEventTypes {
		if seen[event] {
			t.Errorf("the vocabulary names %q twice", event)
		}
		seen[event] = true
		if _, ok := subjectRules[event]; !ok {
			t.Errorf("the vocabulary names %q and no subject rule reads it", event)
		}
	}
	for event := range subjectRules {
		if !seen[event] {
			t.Errorf("a subject rule reads %q, which the vocabulary does not name", event)
		}
	}
	// The vocabulary is the receiver's dispatch, so a type the
	// dispatch does not handle is a drift.
	for _, event := range webhookEventTypes {
		switch event {
		case eventPullRequest, eventIssueComment, eventIssues, eventInstallation, eventInstallationRepositories, eventPush:
		default:
			t.Errorf("the vocabulary names %q, which the dispatch does not handle", event)
		}
	}
}

// TestBOOP536_TheSubjectIsReadFromThePayload pins the coordinates the
// graph needs.
//
// A pull request event carries the pull request's number and the head
// it is about; a comment event carries the comment and the issue or
// pull request it hangs off.
func TestBOOP536_TheSubjectIsReadFromThePayload(t *testing.T) {
	const (
		owner  = "acme"
		repo   = "boop"
		number = 99
		sha    = "7e895631f15f6ba1a542b5cbf68d7dc8d887de82"
	)

	prBody := pullRequestBody(t, owner, repo, number, sha, "main", "opened", nil)
	subject := eventSubjectFor(eventPullRequest, []byte(prBody))
	if subject.Type != "pull_request" {
		t.Errorf("the subject type = %q, want pull_request", subject.Type)
	}
	if subject.Ref != "99" {
		t.Errorf("the subject ref = %q, want 99", subject.Ref)
	}
	if subject.PRNumber == nil || *subject.PRNumber != number {
		t.Errorf("the pull request number = %v, want %d", subject.PRNumber, number)
	}
	if subject.HeadSHA != sha {
		t.Errorf("the head = %q, want %q", subject.HeadSHA, sha)
	}

	commentBody := issueCommentBody(t, owner, repo, number, "carol", "@BoopPr review")
	comment := eventSubjectFor(eventIssueComment, []byte(commentBody))
	if comment.Type != "comment" {
		t.Errorf("the subject type = %q, want comment", comment.Type)
	}
	if comment.Ref == "" || comment.Ref == "0" {
		t.Errorf("the subject ref = %q, want the comment's id", comment.Ref)
	}
	if comment.CommentParent != "99" {
		t.Errorf("the comment's parent = %q, want 99", comment.CommentParent)
	}

	issueBody := `{"action":"opened","issue":{"number":123,"title":"Bug report","state":"open"},"repository":{"name":"boop","owner":{"login":"acme"}},"sender":{"login":"carol"}}`
	issue := eventSubjectFor(eventIssues, []byte(issueBody))
	if issue.Type != "issue" {
		t.Errorf("the subject type = %q, want issue", issue.Type)
	}
	if issue.Ref != "123" {
		t.Errorf("the subject ref = %q, want 123", issue.Ref)
	}
	if issue.PRNumber != nil {
		t.Errorf("the issue PRNumber = %v, want nil", issue.PRNumber)
	}

	// An event type with no rule has no subject. It is not an
	// error: the vocabulary's types all have rules.
	if unknown := eventSubjectFor("some_other_event", []byte(prBody)); unknown.Type != "" {
		t.Errorf("an unknown event type read a subject: %+v", unknown)
	}
}

// eventLogHandler builds a handler that can take a real delivery:
// a store, a tenant with a webhook secret, a fake kube and the
// recording GitHub client.
func eventLogHandler(t *testing.T, st *store.Store, kube *fake.Clientset) *Handler {
	t.Helper()
	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 99,
		prHeadSHA: "7e895631f15f6ba1a542b5cbf68d7dc8d887de82", prBaseRef: "main",
	})
	h := newHandlerWithKubeAndGH(t, kube, mgr)
	h.store = st
	h.kmsProvider = kms.NewNoop()
	return h
}

// seedEventTenant writes the tenant a tenant-path delivery verifies
// against.
func seedEventTenant(t *testing.T, st *store.Store) {
	t.Helper()
	appID := int64(12345)
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID:               "acme",
		DisplayName:      "Acme",
		Plan:             store.PlanTeam,
		GitHubAppID:      &appID,
		WebhookSecretEnc: []byte("tenant-secret"),
	}); err != nil {
		t.Fatalf("seed the tenant: %v", err)
	}
}

// deliverTenant posts a signed delivery on the tenant path.
func deliverTenant(t *testing.T, h *Handler, event, deliveryID, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", bytes.NewReader([]byte(body)))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Event", event)
	req.Header.Set("X-GitHub-Delivery", deliveryID)
	req.Header.Set("X-GitHub-Installation-ID", "12345")
	req.Header.Set("X-Hub-Signature-256", signedPayload("tenant-secret", []byte(body)))
	w := httptest.NewRecorder()
	h.HandleTenantWebhook(w, req)
	return w
}

// TestBOOP536_TheDeliveryIsRecorded pins the recorded row.
//
// The row is written before the dispatch, so it exists even when the
// dispatch fails, and it carries the facts the graph is built from.
func TestBOOP536_TheDeliveryIsRecorded(t *testing.T) {
	st := storetest.Open(t)
	seedEventTenant(t, st)
	kube := fake.NewSimpleClientset()
	h := eventLogHandler(t, st, kube)

	const sha = "7e895631f15f6ba1a542b5cbf68d7dc8d887de82"
	body := pullRequestBody(t, "acme", "boop", 99, sha, "main", "opened", nil)
	w := deliverTenant(t, h, eventPullRequest, "delivery-1", body)
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}

	row, err := st.GetWebhookEvent(context.Background(), "delivery-1")
	if err != nil {
		t.Fatalf("the delivery was not recorded: %v", err)
	}
	if row.EventType != eventPullRequest {
		t.Errorf("the event type = %q, want %q", row.EventType, eventPullRequest)
	}
	if row.TenantID != "acme" {
		t.Errorf("the tenant = %q, want acme", row.TenantID)
	}
	if row.InstallationID != 12345 {
		t.Errorf("the installation = %d, want 12345", row.InstallationID)
	}
	if row.HMACOutcome != store.WebhookHMACVerified {
		t.Errorf("the hmac outcome = %q, want %q", row.HMACOutcome, store.WebhookHMACVerified)
	}
	if row.SubjectType != "pull_request" || row.SubjectRef != "99" {
		t.Errorf("the subject = %q/%q, want pull_request/99", row.SubjectType, row.SubjectRef)
	}
	if row.PRNumber == nil || *row.PRNumber != 99 {
		t.Errorf("the pull request number = %v, want 99", row.PRNumber)
	}
	if row.HeadSHA != sha {
		t.Errorf("the head = %q, want %q", row.HeadSHA, sha)
	}
	if row.Payload == "" {
		t.Error("the payload was not recorded")
	}
	// The delivery answered 202, so it finished.
	if row.Outcome != store.WebhookEventCompleted {
		t.Errorf("the outcome = %q, want %q", row.Outcome, store.WebhookEventCompleted)
	}
}

// TestBOOP536_TheLegacyPathRecordsTheLegacyOutcome pins the HMAC
// outcome's two values.
//
// A delivery that verified against the platform's own webhook secret
// is "legacy"; one that verified against a tenant's secret is
// "verified", whichever path it arrived on.
func TestBOOP536_TheLegacyPathRecordsTheLegacyOutcome(t *testing.T) {
	st := storetest.Open(t)
	kube := fake.NewSimpleClientset()
	h := eventLogHandler(t, st, kube)
	// The platform's secret, and no tenant for the installation: the
	// legacy fallback (BOOP-112, opt-in).
	h.cfg.WebhookSecret = "platform-secret"

	const sha = "7e895631f15f6ba1a542b5cbf68d7dc8d887de82"
	body := pullRequestBody(t, "acme", "boop", 99, sha, "main", "opened", nil)
	req := httptest.NewRequest(http.MethodPost, "/webhook/legacy", bytes.NewReader([]byte(body)))
	req.Header.Set("X-GitHub-Event", eventPullRequest)
	req.Header.Set("X-GitHub-Delivery", "delivery-legacy")
	req.Header.Set("X-GitHub-Installation-ID", "99999")
	req.Header.Set("X-Hub-Signature-256", signedPayload("platform-secret", []byte(body)))
	w := httptest.NewRecorder()
	h.HandleWebhook(w, req)

	row, err := st.GetWebhookEvent(context.Background(), "delivery-legacy")
	if err != nil {
		t.Fatalf("the legacy delivery was not recorded: %v", err)
	}
	if row.HMACOutcome != store.WebhookHMACLegacy {
		t.Errorf("the hmac outcome = %q, want %q", row.HMACOutcome, store.WebhookHMACLegacy)
	}
	if row.TenantID != "" {
		t.Errorf("the tenant = %q, want none (the legacy path belongs to no tenant)", row.TenantID)
	}
}

// TestBOOP536_ARedeliveryAfterARestartIsADuplicate is the ticket's
// promise.
//
// The in-memory ring is gone when the pod restarts, so the redelivery
// used to be a first-time event. The table is the authority, so the
// redelivery is a duplicate and no second Job is created.
func TestBOOP536_ARedeliveryAfterARestartIsADuplicate(t *testing.T) {
	st := storetest.Open(t)
	seedEventTenant(t, st)
	kube := fake.NewSimpleClientset()
	h := eventLogHandler(t, st, kube)

	const sha = "7e895631f15f6ba1a542b5cbf68d7dc8d887de82"
	body := pullRequestBody(t, "acme", "boop", 99, sha, "main", "opened", nil)

	if w := deliverTenant(t, h, eventPullRequest, "delivery-1", body); w.Code != http.StatusAccepted {
		t.Fatalf("the first delivery: status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("the first delivery created %d Jobs, want 1", len(jobs.Items))
	}

	// The receiver restarts: the in-memory ring is gone, the table
	// is not.
	h.dedup = newDeliveryDedup(4096)

	w := deliverTenant(t, h, eventPullRequest, "delivery-1", body)
	if !strings.Contains(w.Body.String(), "duplicate") {
		t.Fatalf("the redelivery: body = %s, want the duplicate ack", w.Body.String())
	}
	jobs, err = kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Errorf("the redelivery created %d Jobs, want 1 (no second Job)", len(jobs.Items))
	}
}

// TestBOOP536_AFailedDeliveryStaysRetryable pins the other arm.
//
// A delivery whose handler failed is not finished, so GitHub's retry
// is processed rather than swallowed as a duplicate. The row says
// "failed", and the ring does not hold the delivery: a ring entry
// would answer the retry as a duplicate before the table was
// consulted.
func TestBOOP536_AFailedDeliveryStaysRetryable(t *testing.T) {
	st := storetest.Open(t)
	seedEventTenant(t, st)
	kube := fake.NewSimpleClientset()
	kube.PrependReactor("create", "jobs", func(_ ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("simulated kube outage")
	})
	h := eventLogHandler(t, st, kube)

	const sha = "7e895631f15f6ba1a542b5cbf68d7dc8d887de82"
	body := pullRequestBody(t, "acme", "boop", 99, sha, "main", "opened", nil)

	w := deliverTenant(t, h, eventPullRequest, "delivery-1", body)
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("the delivery: status = %d, want 500; body = %s", w.Code, w.Body.String())
	}
	row, err := st.GetWebhookEvent(context.Background(), "delivery-1")
	if err != nil {
		t.Fatalf("the failed delivery was not recorded: %v", err)
	}
	if row.Outcome != store.WebhookEventFailed {
		t.Errorf("the outcome = %q, want %q (the handler failed)", row.Outcome, store.WebhookEventFailed)
	}
	// The ring is a cache of the deliveries that finished. A failed
	// delivery is not one of them: a ring entry would answer the
	// retry as a duplicate before the table was consulted.
	if h.dedup.contains("delivery-1") {
		t.Error("the ring holds a delivery whose handler failed")
	}
	completed, err := st.WebhookEventCompleted(context.Background(), "delivery-1")
	if err != nil {
		t.Fatalf("WebhookEventCompleted: %v", err)
	}
	if completed {
		t.Fatal("the failed delivery was read as a duplicate; the retry would be swallowed")
	}
}

// TestBOOP536_TheRetryOfAFailedDeliveryIsProcessed pins the retry.
//
// The failed delivery is retryable, so GitHub's retry is processed:
// it takes the claim again and the work happens.
func TestBOOP536_TheRetryOfAFailedDeliveryIsProcessed(t *testing.T) {
	st := storetest.Open(t)
	seedEventTenant(t, st)
	kube := fake.NewSimpleClientset()
	var attempts int32
	kube.PrependReactor("create", "jobs", func(_ ktesting.Action) (bool, runtime.Object, error) {
		if atomic.AddInt32(&attempts, 1) == 1 {
			return true, nil, errors.New("simulated kube outage")
		}
		return false, nil, nil
	})
	h := eventLogHandler(t, st, kube)

	const sha = "7e895631f15f6ba1a542b5cbf68d7dc8d887de82"
	body := pullRequestBody(t, "acme", "boop", 99, sha, "main", "opened", nil)

	if w := deliverTenant(t, h, eventPullRequest, "delivery-1", body); w.Code != http.StatusInternalServerError {
		t.Fatalf("the first delivery: status = %d, want 500; body = %s", w.Code, w.Body.String())
	}

	// The retry: the same delivery id, the receiver still up.
	w := deliverTenant(t, h, eventPullRequest, "delivery-1", body)
	if w.Code != http.StatusAccepted {
		t.Fatalf("the retry: status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Errorf("the retry created %d Jobs, want 1", len(jobs.Items))
	}
}

// TestBOOP536_TwoConcurrentDeliveriesDoTheWorkOnce is the claim's
// guarantee.
//
// Two deliveries of the same id can arrive at the same moment. The
// claim is atomic, so one of them holds it and does the work, and the
// other is answered as a duplicate: one Job, not two.
func TestBOOP536_TwoConcurrentDeliveriesDoTheWorkOnce(t *testing.T) {
	st := storetest.Open(t)
	seedEventTenant(t, st)
	kube := fake.NewSimpleClientset()
	h := eventLogHandler(t, st, kube)

	const sha = "7e895631f15f6ba1a542b5cbf68d7dc8d887de82"
	body := pullRequestBody(t, "acme", "boop", 99, sha, "main", "opened", nil)

	var wg sync.WaitGroup
	responses := make([]*httptest.ResponseRecorder, 2)
	for i := range responses {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			responses[i] = deliverTenant(t, h, eventPullRequest, "delivery-1", body)
		}(i)
	}
	wg.Wait()

	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Errorf("the two deliveries created %d Jobs, want 1 (the claim is atomic)", len(jobs.Items))
	}
	duplicates := 0
	for i, w := range responses {
		if w == nil {
			t.Fatalf("the delivery %d did not answer", i)
		}
		if strings.Contains(w.Body.String(), "duplicate") {
			duplicates++
		}
	}
	if duplicates != 1 {
		t.Errorf("%d deliveries were answered as duplicates, want 1", duplicates)
	}
}

// TestBOOP536_ThePayloadIsBounded pins the payload's cap.
//
// A delivery's body is kept for a stated window, and it is capped in
// size so one delivery cannot dominate the table. The row says
// whether the body it holds is the whole one.
func TestBOOP536_ThePayloadIsBounded(t *testing.T) {
	st := storetest.Open(t)
	seedEventTenant(t, st)
	kube := fake.NewSimpleClientset()
	h := eventLogHandler(t, st, kube)

	// A body larger than the cap, still a valid pull_request
	// payload (the padding rides in the title).
	padding := strings.Repeat("x", webhookEventPayloadCap+1024)
	body := pullRequestBody(t, "acme", "boop", 99, "7e895631f15f6ba1a542b5cbf68d7dc8d887de82", "main", "opened", nil)
	body = strings.Replace(body, `"labels": []`, `"labels": [], "padding": "`+padding+`"`, 1)

	w := deliverTenant(t, h, eventPullRequest, "delivery-1", body)
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	row, err := st.GetWebhookEvent(context.Background(), "delivery-1")
	if err != nil {
		t.Fatalf("GetWebhookEvent: %v", err)
	}
	if !row.PayloadTruncated {
		t.Error("the row does not say its payload was cut")
	}
	if len(row.Payload) != webhookEventPayloadCap {
		t.Errorf("the payload is %d bytes, want the cap (%d)", len(row.Payload), webhookEventPayloadCap)
	}
}

// TestBOOP536_TheRingIsACacheInFrontOfTheTable pins the ring's role.
//
// The ring answers in memory; the table answers across a restart. It
// holds the deliveries that finished, and it is written only once
// the table has answered: a ring entry written first would swallow a
// delivery whose table lookup failed, because the retry would find
// the ring's entry and be answered as a duplicate.
func TestBOOP536_TheRingIsACacheInFrontOfTheTable(t *testing.T) {
	st := storetest.Open(t)
	seedEventTenant(t, st)
	kube := fake.NewSimpleClientset()
	h := eventLogHandler(t, st, kube)

	// A delivery nobody has seen is not a duplicate.
	seen, err := h.deliveryAlreadySeen(context.Background(), "delivery-1")
	if err != nil {
		t.Fatalf("deliveryAlreadySeen: %v", err)
	}
	if seen {
		t.Error("an unseen delivery was read as a duplicate")
	}

	// The ring records the delivery, and the ring answers next.
	h.markDeliverySeen("delivery-1")
	seen, err = h.deliveryAlreadySeen(context.Background(), "delivery-1")
	if err != nil {
		t.Fatalf("deliveryAlreadySeen: %v", err)
	}
	if !seen {
		t.Error("the ring did not answer for a delivery it holds")
	}

	// The ring's lookup does not record: a delivery the table has
	// never seen stays unseen after a lookup.
	if h.dedup.contains("delivery-2") {
		t.Error("the ring's lookup recorded a delivery")
	}
	if _, err := h.deliveryAlreadySeen(context.Background(), "delivery-2"); err != nil {
		t.Fatalf("deliveryAlreadySeen: %v", err)
	}
	if h.dedup.contains("delivery-2") {
		t.Error("the lookup recorded the delivery in the ring; the table has to answer first")
	}
}

// TestBOOP536_AnEventTypeTheVocabularyNamesButTheDispatchDoesNotHandleIsAnError
// drives the drift branch.
//
// The vocabulary and the dispatch have to agree. An event type the
// vocabulary names but the dispatch does not handle is a drift, and it
// is an error rather than a silent "ignored": the vocabulary is what
// the routing table's rows are checked against, and a row for an event
// the receiver never acts on is a routing rule that never fires.
func TestBOOP536_AnEventTypeTheVocabularyNamesButTheDispatchDoesNotHandleIsAnError(t *testing.T) {
	var logs bytes.Buffer
	h := &Handler{
		cfg:    Config{TargetNamespace: "dev-tools"},
		logger: slog.New(slog.NewJSONHandler(&logs, nil)),
	}
	webhookEventTypes = append(webhookEventTypes, "drifted_event")
	defer func() { webhookEventTypes = webhookEventTypes[:len(webhookEventTypes)-1] }()

	w := httptest.NewRecorder()
	h.dispatchWebhookEvent(context.Background(), w, "delivery-1", 12345, "acme", "acme", "drifted_event", nil)

	if !strings.Contains(logs.String(), "vocabulary drift") {
		t.Errorf("the drift was not logged: %s", logs.String())
	}
	if !strings.Contains(w.Body.String(), "ignored") {
		t.Errorf("the body = %s, want the ignored ack", w.Body.String())
	}
}

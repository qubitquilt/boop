package webhook

// The event vocabulary and the event recorder (BOOP-536).
//
// The receiver acts on a small set of GitHub event types. That set is
// the routing table's seed vocabulary: the routing table's default
// rows are checked against it, and a row that names an event type the
// receiver never accepts (or an event type the receiver accepts with
// no row) fails the contract test.
//
// The subject rules below are the other half of that contract. Each
// event type has a rule that reads what the delivery is about out of
// its payload, and the rule and the vocabulary have to agree in both
// directions: a rule for an event the receiver never accepts is a
// rule for an event that never arrives, and an event with no rule has
// no subject.
//
// The receiver records what it accepted, durably. The store's table
// is the authority for "have I seen this delivery before"; the
// in-memory ring is the fast path in front of it.

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// The event types the receiver acts on.
const (
	eventPullRequest              = "pull_request"
	eventIssueComment             = "issue_comment"
	eventIssues                   = "issues"
	eventInstallation             = "installation"
	eventInstallationRepositories = "installation_repositories"
	eventPush                     = "push"
)

// webhookEventTypes is every event type the receiver acts on.
//
// It is the vocabulary the routing table's default rows are checked
// against. The dispatch's default branch reads it too: an event type
// that is in this list but reached no handler is a drift between the
// list and the dispatch, and it is logged as an error rather than
// answered as an unknown event.
var webhookEventTypes = []string{
	eventPullRequest,
	eventIssueComment,
	eventIssues,
	eventInstallation,
	eventInstallationRepositories,
	eventPush,
}

// webhookEventPayloadCap is how much of a delivery's body the event
// log keeps.
//
// A pull request payload carries the diff's metadata and the whole
// conversation; it is large and it is not what the graph is built
// from. The cap keeps one delivery's body from dominating the table,
// and the row says whether the body it holds is the whole one.
const webhookEventPayloadCap = 64 << 10

// eventSubject is what a delivery is about.
//
// The subject is the graph's node: the pull request, the issue, the
// comment or the installation the delivery names. The coordinates
// around it (the pull request's number, the head SHA, the comment's
// parent) are what the graph's edges are built from.
type eventSubject struct {
	// Type is the subject's kind: "pull_request", "issue",
	// "comment" or "installation".
	Type string
	// Ref is the reference within the kind: the pull request's
	// number, the comment's id, the installation's id.
	Ref string
	// PRNumber is the pull request the delivery is about, when it
	// is about one.
	PRNumber *int
	// HeadSHA is the head the delivery is about, for a pull
	// request event.
	HeadSHA string
	// CommentParent is the issue or pull request a comment hangs
	// off.
	CommentParent string
}

// subjectRules reads the subject out of a delivery's payload.
//
// One rule per event type. A rule that cannot read the payload
// returns an empty subject rather than an error: the delivery is
// still recorded, and a payload the receiver's own parser could not
// read is a payload the handler will reject anyway.
var subjectRules = map[string]func(body []byte) eventSubject{
	eventPullRequest:              pullRequestSubject,
	eventIssueComment:             issueCommentSubject,
	eventIssues:                   issuesSubject,
	eventInstallation:             installationSubject,
	eventInstallationRepositories: installationSubject,
	eventPush:                     pushSubject,
}

// pullRequestSubject reads the pull request a delivery is about.
func pullRequestSubject(body []byte) eventSubject {
	meta, err := parsePullRequest(body)
	if err != nil {
		return eventSubject{}
	}
	number := meta.Number
	return eventSubject{
		Type:     "pull_request",
		Ref:      strconv.Itoa(number),
		PRNumber: &number,
		HeadSHA:  meta.HeadSHA,
	}
}

// issueCommentSubject reads the comment a delivery is about, and the
// issue or pull request it hangs off.
//
// The comment is the subject; the parent is a coordinate. A comment on
// a pull request carries the pull request's number, because the graph
// links the comment to the pull request and not to the issue the
// comment was filed under.
func issueCommentSubject(body []byte) eventSubject {
	meta, err := parseIssueComment(body)
	if err != nil {
		return eventSubject{}
	}
	subject := eventSubject{
		Type:          "comment",
		Ref:           strconv.FormatInt(meta.CommentID, 10),
		CommentParent: strconv.Itoa(meta.IssueNumber),
	}
	if meta.IssuePullRequestURL != "" {
		number := meta.IssueNumber
		subject.PRNumber = &number
	}
	return subject
}

// issuesSubject reads the issue a delivery is about (BOOP-537, #1047).
//
// An issue event carries the issue's number as its subject reference
// and leaves PRNumber nil: an issue is not a pull request.
func issuesSubject(body []byte) eventSubject {
	meta, err := parseIssues(body)
	if err != nil {
		return eventSubject{}
	}
	return eventSubject{
		Type: "issue",
		Ref:  strconv.Itoa(meta.Number),
	}
}

// pushSubject reads the commit a push delivery is about (BOOP-575,
// #1085). The subject is the push's head commit: its ref names the
// commit and its SHA rides HeadSHA, so the event log answers "which
// commit did this push land" without re-parsing the payload.
func pushSubject(body []byte) eventSubject {
	meta, err := parsePush(body)
	if err != nil {
		return eventSubject{}
	}
	return eventSubject{
		Type:    "commit",
		Ref:     meta.After,
		HeadSHA: meta.After,
	}
}

// installationSubject reads the installation a delivery is about.
func installationSubject(body []byte) eventSubject {
	meta, _, err := parseInstallation(body)
	if err != nil || meta.InstallationID == 0 {
		return eventSubject{}
	}
	return eventSubject{
		Type: "installation",
		Ref:  strconv.FormatInt(meta.InstallationID, 10),
	}
}

// handlesEventType reports whether the vocabulary names the event
// type.
//
// The dispatch's default branch asks: an event type the vocabulary
// names but no handler claims is a drift between the two, and it is
// worth an error line rather than a silent "ignored".
func handlesEventType(event string) bool {
	for _, known := range webhookEventTypes {
		if known == event {
			return true
		}
	}
	return false
}

// statusWriter records the status code a handler wrote.
//
// The event log's completion is the status: a delivery whose handler
// answered 2xx is finished, and one that answered 4xx or 5xx is a
// failure GitHub may retry. The writer is a pass-through: it changes
// nothing about what the handler wrote, it only remembers the code.
type statusWriter struct {
	http.ResponseWriter
	status int
}

// WriteHeader remembers the first status the handler wrote.
func (s *statusWriter) WriteHeader(code int) {
	if s.status == 0 {
		s.status = code
	}
	s.ResponseWriter.WriteHeader(code)
}

// Write remembers an implicit 200: a handler that writes a body
// without a status answered 200.
func (s *statusWriter) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	return s.ResponseWriter.Write(b)
}

// eventSubjectFor reads the subject of a delivery.
//
// An event type with no rule has no subject. That is not an error: the
// event types the receiver accepts are the ones with rules (the
// contract test says so), and an event type outside the vocabulary
// arrives as an unknown event the receiver acks and ignores.
func eventSubjectFor(event string, body []byte) eventSubject {
	rule, ok := subjectRules[event]
	if !ok {
		return eventSubject{}
	}
	return rule(body)
}

// claimWebhookEvent claims the delivery and writes its event row.
//
// The claim is the gate the dispatch runs behind, and it is atomic:
// the row is written and the claim taken in one statement, so two
// concurrent deliveries of the same id cannot both hold it. The one
// that does not get the claim is told the delivery is a duplicate and
// does no work.
//
// The row is written before the delivery is dispatched, and it is what
// makes the dedupe durable: a redelivery that arrives after the
// receiver restarted finds the row and is answered as a duplicate
// rather than as a first-time event.
//
// A write failure fails the delivery (a 500), and GitHub retries it.
// That is the right way round: the row is the authority for the
// dedupe, and a delivery the receiver cannot record is a delivery it
// cannot say it handled.
//
// Without a store there is no table to race against, and a delivery
// with no id is nothing to dedupe, so the claim is trivially held and
// the delivery is dispatched.
func (h *Handler) claimWebhookEvent(ctx context.Context, deliveryID, event, tenantID string, installationID int64, hmacOutcome string, body []byte) (bool, error) {
	if h.store == nil || deliveryID == "" {
		return true, nil
	}
	subject := eventSubjectFor(event, body)
	payload, truncated := boundEventPayload(body)
	_, claimed, err := h.store.ClaimWebhookEvent(ctx, store.WebhookEvent{
		ID:               deliveryID,
		EventType:        event,
		TenantID:         tenantID,
		InstallationID:   installationID,
		SubjectType:      subject.Type,
		SubjectRef:       subject.Ref,
		PRNumber:         subject.PRNumber,
		HeadSHA:          subject.HeadSHA,
		CommentParent:    subject.CommentParent,
		HMACOutcome:      hmacOutcome,
		Outcome:          store.WebhookEventAccepted,
		ReceivedAt:       time.Now().UTC(),
		Payload:          payload,
		PayloadTruncated: truncated,
	})
	if err != nil {
		return false, err
	}
	return claimed, nil
}

// boundEventPayload cuts a delivery's body to the cap and says
// whether it was cut.
//
// The body is stored as text: it is JSON, and the column is read by
// operators and by the graph's importers, not parsed by the receiver.
func boundEventPayload(body []byte) (string, bool) {
	if len(body) <= webhookEventPayloadCap {
		return string(body), false
	}
	return string(body[:webhookEventPayloadCap]), true
}

// deliveryAlreadySeen reports whether the delivery was already
// handled.
//
// The ring is the fast path and the table is the authority. The ring
// answers in memory; the table answers across a restart. Both have to
// agree before the receiver does the work twice, and neither may
// answer "not seen" on a lookup that failed: an unknown answer is an
// error, and the caller answers 500 so GitHub retries.
func (h *Handler) deliveryAlreadySeen(ctx context.Context, deliveryID string) (bool, error) {
	if deliveryID == "" {
		return false, nil
	}
	if h.dedup != nil && h.dedup.contains(deliveryID) {
		return true, nil
	}
	if h.store == nil {
		return false, nil
	}
	completed, err := h.store.WebhookEventCompleted(ctx, deliveryID)
	if err != nil {
		return false, err
	}
	return completed, nil
}

// markDeliverySeen records the delivery in the in-memory ring.
//
// The ring is a cache in front of the table, and it holds the
// deliveries that finished. Writing it earlier would swallow a
// delivery whose table lookup failed: the ring would claim the
// delivery, and the retry would be answered as a duplicate.
//
// It is also written only after the delivery finished. A delivery
// whose handler failed is GitHub's to retry, and a ring entry would
// answer that retry as a duplicate before the table was consulted.
func (h *Handler) markDeliverySeen(deliveryID string) {
	if h.dedup == nil || deliveryID == "" {
		return
	}
	h.dedup.seen(deliveryID)
}

// completeWebhookEvent records how the delivery's handler finished.
//
// The completion is the status the handler answered with. A 2xx or a
// 3xx means the delivery is done: the row says completed, so a
// redelivery of it is a duplicate, and the ring caches it.
//
// A 4xx or a 5xx means the delivery failed: the row says failed, so
// GitHub's retry of it is processed rather than swallowed as a
// duplicate. The ring does not hold it, because a ring entry would
// answer the retry before the table was consulted.
//
// A failure here is logged and not fatal: the delivery's work is
// done, and the row's outcome only decides what happens to a
// redelivery of it.
func (h *Handler) completeWebhookEvent(ctx context.Context, deliveryID string, status int) {
	if deliveryID == "" {
		return
	}
	if status >= 400 {
		// The handler failed. The row says so, so GitHub's retry is
		// processed rather than swallowed as a duplicate, and the
		// ring does not hold the delivery: a ring entry would
		// answer the retry before the table was consulted.
		if h.store == nil {
			return
		}
		if err := h.store.CompleteWebhookEvent(ctx, deliveryID, store.WebhookEventFailed); err != nil {
			h.logger.Warn("fail webhook event", "delivery", deliveryID, "err", err)
		}
		return
	}
	// The delivery finished. The ring caches it whether there is a
	// store behind it or not: without one the ring is the only
	// dedupe the receiver has.
	if h.store != nil {
		if err := h.store.CompleteWebhookEvent(ctx, deliveryID, store.WebhookEventCompleted); err != nil {
			h.logger.Warn("complete webhook event", "delivery", deliveryID, "err", err)
		}
	}
	h.markDeliverySeen(deliveryID)
}

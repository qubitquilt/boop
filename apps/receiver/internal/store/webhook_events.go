package store

// The webhook event log (BOOP-536).
//
// The receiver used to keep its delivery ring in memory (4096
// entries, a one-hour TTL, gone when the pod restarts) and to record
// HMAC outcomes in audit_events. Nothing else survived a restart: a
// redelivery that arrived after the pod moved was a first-time event.
//
// This table is the durable record of what the receiver accepted. One
// row per accepted delivery: the event type, the delivery id, the
// tenant, the subject, the HMAC outcome, the received time and the
// payload.
//
// The payload is the part with the shortest life. The facts around it
// (the event type, the subject, the tenant, the coordinates the graph
// needs) live with it until the row's own window closes, and the
// payload is pruned before that: the payload is pruned on a stated
// window, and the pruning clears the payload column only. The row
// itself is deleted on a longer window, because a row per delivery
// is unbounded growth and the dedupe and the graph both have their
// own horizons.
//
// The delivery id is the primary key, and it is the dedupe key. A
// redelivery after a receiver restart is therefore recognised as a
// redelivery rather than as a first-time event.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// The event log's outcome vocabulary.
//
// The three outcomes are the difference between "the receiver took
// this delivery", "the receiver finished with it" and "the receiver
// tried and failed". The dedupe answers on the second one: a
// delivery whose handler finished is a duplicate, so a redelivery of
// it is acked without work. A delivery whose handler failed is a
// retry GitHub is allowed to make, and swallowing it would lose the
// work. A delivery that is still "accepted" is one the receiver
// holds, and it is not claimable while its claim is live: the claim
// is what keeps two concurrent deliveries from doing the work twice.
const (
	// WebhookEventAccepted means the delivery was claimed and its
	// handler has not confirmed completion.
	WebhookEventAccepted = "accepted"
	// WebhookEventCompleted means the delivery's handler finished.
	WebhookEventCompleted = "completed"
	// WebhookEventFailed means the delivery's handler answered with
	// an error. The delivery is retryable.
	WebhookEventFailed = "failed"
)

// The HMAC outcome vocabulary.
//
// A delivery that failed the signature check is never recorded here:
// an unauthenticated sender must not be able to write rows, and the
// failure ledger is audit_events' job. What the column says is which
// secret verified the delivery.
const (
	// WebhookHMACVerified means the delivery verified against the
	// tenant's own webhook secret.
	WebhookHMACVerified = "verified"
	// WebhookHMACLegacy means the delivery verified against the
	// platform's legacy webhook secret (the BOOP-112 fallback,
	// which is off by default).
	WebhookHMACLegacy = "legacy"
)

// DefaultWebhookEventPayloadWindow is how long a delivery's payload
// is kept.
//
// The facts are kept for the life of the tenant; the payload is the
// part that is large and the part that goes stale, so it gets a
// stated window. Seven days covers the incident window a payload is
// actually read in (a delivery that failed and is being replayed) and
// bounds the table's size without a migration per change.
const DefaultWebhookEventPayloadWindow = 7 * 24 * time.Hour

// DefaultWebhookEventRowWindow is how long a delivery's row is kept.
//
// The payload is short-lived; the row is the durable record, and it
// is bounded too. A row is deleted after this window, and the window
// is the two horizons the row has to cover:
//
//   - the dedupe. A redelivery has to find the row, or the receiver
//     does the work twice. GitHub redelivers a delivery by hand
//     within days of the first attempt, and the in-memory ring this
//     table replaced kept an entry for an hour.
//   - the graph. The link graph (BOOP-561) is built from these rows,
//     and a delivery it has not read yet has to still be here.
//
// Ninety days is longer than both horizons and short enough that the
// table's growth is bounded by a number rather than by a tenant's
// lifetime.
//
// What the window costs: a redelivery that arrives after it is a
// first-time event, and the graph does not see the deliveries its
// importer missed for longer than the window. The graph's own history
// is the graph's, not this table's.
const DefaultWebhookEventRowWindow = 90 * 24 * time.Hour

// DefaultWebhookEventRowPruneBatch is how many rows one prune pass
// deletes.
//
// The sweep runs every five minutes, so a batch of this size drains a
// backlog of any plausible size, and no single pass holds a lock on
// the table for longer than one statement.
const DefaultWebhookEventRowPruneBatch = 10000

// DefaultWebhookEventClaimLease is how long a claim is held before
// another delivery may take it over.
//
// The claim is what keeps two concurrent deliveries from doing the
// work twice, and the dispatch behind it takes seconds. Five minutes
// is generous for that, and it exists for the case the claim cannot
// otherwise tell apart: the receiver died holding the claim. Without
// a lease, the delivery would stay unclaimable until its row was
// deleted, and the redelivery would be answered as a duplicate for
// the rest of the row's life. With one, the redelivery takes the
// claim over once the lease has run out.
//
// What the lease costs: a dispatch that takes longer than the lease
// can be claimed twice, and a redelivery inside the lease of a
// crashed delivery is answered as a duplicate. Five minutes is far
// outside the dispatch's own duration.
const DefaultWebhookEventClaimLease = 5 * time.Minute

// ErrUnknownWebhookEvent is the sentinel a lookup returns when no row
// carries the delivery id.
var ErrUnknownWebhookEvent = errors.New("store: unknown webhook event")

// WebhookEvent is one accepted delivery.
//
// The first fields are the facts, and they are kept for the life of
// the tenant. The payload is the short-lived part.
type WebhookEvent struct {
	// ID is the delivery id (GitHub's X-GitHub-Delivery). It is the
	// primary key and the dedupe key.
	ID string
	// EventType is the GitHub event type ("pull_request",
	// "issue_comment", ...). It is the routing table's vocabulary.
	EventType string
	// TenantID is the tenant the delivery was attributed to. Empty
	// on the legacy path, where the delivery verified against the
	// platform's secret and belongs to no tenant.
	TenantID string
	// InstallationID is the GitHub App installation the delivery
	// came from.
	InstallationID int64
	// SubjectType is what the delivery is about: "pull_request",
	// "issue", "comment" or "installation".
	SubjectType string
	// SubjectRef is the reference within the subject type: the pull
	// request's number, the comment's id, the installation's id.
	SubjectRef string
	// PRNumber is the pull request the delivery is about, when it
	// is about one. Nil when it is not.
	PRNumber *int
	// HeadSHA is the head the delivery is about, for a pull
	// request event.
	HeadSHA string
	// CommentParent is the issue or pull request a comment hangs
	// off.
	CommentParent string
	// HMACOutcome is which secret verified the delivery.
	HMACOutcome string
	// Outcome is whether the delivery's handler finished.
	Outcome string
	// ReceivedAt is when the receiver accepted the delivery.
	ReceivedAt time.Time
	// Payload is the delivery's body, until the window closes.
	Payload string
	// PayloadTruncated says the payload was longer than the cap and
	// was cut. A reader that needs the whole body knows it does not
	// have it.
	PayloadTruncated bool
	// PayloadExpiresAt is when the payload is pruned.
	PayloadExpiresAt time.Time
	// CreatedAt and UpdatedAt are the row's own stamps.
	CreatedAt time.Time
	UpdatedAt time.Time
}

// ClaimWebhookEvent writes the delivery's event row and claims it.
//
// The claim is the gate the dispatch runs behind, and it is atomic:
// the row is written and the claim taken in one statement, so two
// concurrent deliveries of the same id cannot both hold it. The
// second one is told the delivery is a duplicate and does no work.
//
// A claim is taken when the delivery id is unknown, and when the row
// says the previous attempt failed: a failed delivery is GitHub's to
// retry, and the retry takes the claim again and refreshes the facts.
// A row that says the delivery is finished is not claimable (it is a
// duplicate), and a row that says the delivery was accepted is not
// claimable while its claim is live: the receiver is holding it, and
// two deliveries must not do the work twice. A claim that ran out
// (the lease) is claimable again, so a receiver that died holding it
// does not swallow the delivery for the rest of the row's life.
//
// The row is written before the delivery is dispatched, which is what
// makes the dedupe durable: a redelivery that arrives after the
// receiver restarted finds the row and is answered as a duplicate
// rather than as a first-time event.
//
// The row as it now stands is returned, and whether the claim was
// taken is returned with it.
func (s *Store) ClaimWebhookEvent(ctx context.Context, ev WebhookEvent) (WebhookEvent, bool, error) {
	if ev.ID == "" {
		return WebhookEvent{}, false, fmt.Errorf("store: ClaimWebhookEvent: empty delivery id")
	}
	if ev.EventType == "" {
		return WebhookEvent{}, false, fmt.Errorf("store: ClaimWebhookEvent: empty event type")
	}
	if ev.HMACOutcome == "" {
		return WebhookEvent{}, false, fmt.Errorf("store: ClaimWebhookEvent: empty hmac outcome")
	}
	now := time.Now().UTC()
	if ev.ReceivedAt.IsZero() {
		ev.ReceivedAt = now
	}
	if ev.Outcome == "" {
		ev.Outcome = WebhookEventAccepted
	}
	if ev.PayloadExpiresAt.IsZero() {
		ev.PayloadExpiresAt = ev.ReceivedAt.Add(DefaultWebhookEventPayloadWindow)
	}
	ev.CreatedAt = now
	ev.UpdatedAt = now
	var createdAt string
	err := s.db.QueryRowContext(ctx, `
		INSERT INTO webhook_events (
			id, event_type, tenant_id, installation_id,
			subject_type, subject_ref, pr_number, head_sha, comment_parent,
			hmac_outcome, outcome, received_at,
			payload, payload_truncated, payload_expires_at,
			created_at, updated_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
		ON CONFLICT (id) DO UPDATE SET
			event_type         = excluded.event_type,
			tenant_id          = excluded.tenant_id,
			installation_id    = excluded.installation_id,
			subject_type       = excluded.subject_type,
			subject_ref        = excluded.subject_ref,
			pr_number          = excluded.pr_number,
			head_sha           = excluded.head_sha,
			comment_parent     = excluded.comment_parent,
			hmac_outcome       = excluded.hmac_outcome,
			outcome            = excluded.outcome,
			received_at        = excluded.received_at,
			payload            = excluded.payload,
			payload_truncated  = excluded.payload_truncated,
			payload_expires_at = excluded.payload_expires_at,
			updated_at         = excluded.updated_at
		WHERE webhook_events.outcome = $18
		   OR (webhook_events.outcome = $19
		       AND webhook_events.updated_at < $20)
		RETURNING created_at
	`,
		ev.ID, ev.EventType, ev.TenantID, ev.InstallationID,
		ev.SubjectType, ev.SubjectRef, nullIntPtr(ev.PRNumber), ev.HeadSHA, ev.CommentParent,
		ev.HMACOutcome, ev.Outcome, ev.ReceivedAt.UTC().Format(time.RFC3339Nano),
		ev.Payload, ev.PayloadTruncated, ev.PayloadExpiresAt.UTC().Format(time.RFC3339Nano),
		ev.CreatedAt.UTC().Format(time.RFC3339Nano), ev.UpdatedAt.UTC().Format(time.RFC3339Nano),
		WebhookEventFailed,
		WebhookEventAccepted,
		now.Add(-DefaultWebhookEventClaimLease).UTC().Format(time.RFC3339Nano),
	).Scan(&createdAt)
	if errors.Is(err, sql.ErrNoRows) {
		// The row exists and its outcome says the claim is not
		// available: the delivery is a duplicate.
		return WebhookEvent{}, false, nil
	}
	if err != nil {
		return WebhookEvent{}, false, fmt.Errorf("store: claim webhook event: %w", err)
	}
	// The row keeps the created_at it was first written with, so a
	// retry's update does not move it.
	if t, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
		ev.CreatedAt = t
	}
	return ev, true, nil
}

// CompleteWebhookEvent records how the delivery's handler finished.
//
// The row is the dedupe key, and the dedupe answers on the completed
// outcome: a delivery whose handler finished is a duplicate when it
// arrives again. A delivery whose handler failed keeps the failed
// outcome, so GitHub's retry of it is processed rather than swallowed.
//
// The outcome is one of the vocabulary's values. Anything else is
// refused: a row with an outcome nothing reads is a row the dedupe
// cannot answer on.
func (s *Store) CompleteWebhookEvent(ctx context.Context, deliveryID, outcome string) error {
	if deliveryID == "" {
		return fmt.Errorf("store: CompleteWebhookEvent: empty delivery id")
	}
	if outcome != WebhookEventCompleted && outcome != WebhookEventFailed {
		return fmt.Errorf("store: CompleteWebhookEvent: unknown outcome %q", outcome)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE webhook_events
		SET outcome = $2, updated_at = $3
		WHERE id = $1
	`, deliveryID, outcome, time.Now().UTC().Format(time.RFC3339Nano))
	if err != nil {
		return fmt.Errorf("store: complete webhook event: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return fmt.Errorf("%w: %s", ErrUnknownWebhookEvent, deliveryID)
	}
	return nil
}

// WebhookEventCompleted reports whether the delivery's handler
// finished.
//
// It is the durable dedupe's answer. A false with no error means the
// delivery was never accepted, so it is not a duplicate: the receiver
// processes it. An error means the answer is unknown, and the caller
// must not treat it as "not a duplicate" — a failed lookup fails
// closed.
func (s *Store) WebhookEventCompleted(ctx context.Context, deliveryID string) (bool, error) {
	if deliveryID == "" {
		return false, fmt.Errorf("store: WebhookEventCompleted: empty delivery id")
	}
	var outcome string
	err := s.db.QueryRowContext(ctx, `
		SELECT outcome FROM webhook_events WHERE id = $1
	`, deliveryID).Scan(&outcome)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("store: webhook event completed: %w", err)
	}
	return outcome == WebhookEventCompleted, nil
}

// GetWebhookEvent reads one event row.
func (s *Store) GetWebhookEvent(ctx context.Context, deliveryID string) (WebhookEvent, error) {
	if deliveryID == "" {
		return WebhookEvent{}, fmt.Errorf("store: GetWebhookEvent: empty delivery id")
	}
	var (
		ev               WebhookEvent
		prNumber         sql.NullInt64
		receivedAt       string
		payloadExpiresAt string
		createdAt        string
		updatedAt        string
	)
	err := s.db.QueryRowContext(ctx, `
		SELECT id, event_type, tenant_id, installation_id,
			subject_type, subject_ref, pr_number, head_sha, comment_parent,
			hmac_outcome, outcome, received_at,
			payload, payload_truncated, payload_expires_at,
			created_at, updated_at
		FROM webhook_events WHERE id = $1
	`, deliveryID).Scan(
		&ev.ID, &ev.EventType, &ev.TenantID, &ev.InstallationID,
		&ev.SubjectType, &ev.SubjectRef, &prNumber, &ev.HeadSHA, &ev.CommentParent,
		&ev.HMACOutcome, &ev.Outcome, &receivedAt,
		&ev.Payload, &ev.PayloadTruncated, &payloadExpiresAt,
		&createdAt, &updatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return WebhookEvent{}, fmt.Errorf("%w: %s", ErrUnknownWebhookEvent, deliveryID)
	}
	if err != nil {
		return WebhookEvent{}, fmt.Errorf("store: get webhook event: %w", err)
	}
	if prNumber.Valid {
		number := int(prNumber.Int64)
		ev.PRNumber = &number
	}
	if t, err := time.Parse(time.RFC3339Nano, receivedAt); err == nil {
		ev.ReceivedAt = t
	}
	if t, err := time.Parse(time.RFC3339Nano, payloadExpiresAt); err == nil {
		ev.PayloadExpiresAt = t
	}
	if t, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
		ev.CreatedAt = t
	}
	if t, err := time.Parse(time.RFC3339Nano, updatedAt); err == nil {
		ev.UpdatedAt = t
	}
	return ev, nil
}

// FindLatestWebhookEventForRun returns the most recent webhook_events
// metadata row matching a run's tenant, PR number, and head SHA, or
// (nil, nil) when no row matches (for example on a manual rerun or
// after the 90-day retention window). It intentionally skips the raw
// payload column.
func (s *Store) FindLatestWebhookEventForRun(ctx context.Context, run Run) (*WebhookEvent, error) {
	if run.PRNumber <= 0 || run.CommitSHA == "" {
		return nil, nil
	}
	var (
		ev         WebhookEvent
		prNumber   sql.NullInt64
		receivedAt string
		createdAt  string
		updatedAt  string
	)
	err := s.db.QueryRowContext(ctx, `
		SELECT id, event_type, tenant_id, installation_id,
			subject_type, subject_ref, pr_number, head_sha, comment_parent,
			hmac_outcome, outcome, received_at, created_at, updated_at
		FROM webhook_events
		WHERE tenant_id = $1 AND pr_number = $2 AND head_sha = $3
		ORDER BY received_at DESC, id DESC
		LIMIT 1
	`, run.TenantID, run.PRNumber, run.CommitSHA).Scan(
		&ev.ID, &ev.EventType, &ev.TenantID, &ev.InstallationID,
		&ev.SubjectType, &ev.SubjectRef, &prNumber, &ev.HeadSHA, &ev.CommentParent,
		&ev.HMACOutcome, &ev.Outcome, &receivedAt, &createdAt, &updatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("store: find webhook event for run: %w", err)
	}
	if prNumber.Valid {
		number := int(prNumber.Int64)
		ev.PRNumber = &number
	}
	if t, err := time.Parse(time.RFC3339Nano, receivedAt); err == nil {
		ev.ReceivedAt = t
	}
	if t, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
		ev.CreatedAt = t
	}
	if t, err := time.Parse(time.RFC3339Nano, updatedAt); err == nil {
		ev.UpdatedAt = t
	}
	return &ev, nil
}

// ListWebhookEvents returns a tenant's events, newest first.
//
// The tenant is the scope because the events are the tenant's: the
// graph and the routing table are read per tenant. An empty tenant id
// reads the legacy path's events (the deliveries that belong to no
// tenant), which is why the column is not a foreign key.
func (s *Store) ListWebhookEvents(ctx context.Context, tenantID string, limit int) ([]WebhookEvent, error) {
	if limit <= 0 {
		limit = 100
	}
	if limit > 500 {
		limit = 500
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, event_type, tenant_id, installation_id,
			subject_type, subject_ref, pr_number, head_sha, comment_parent,
			hmac_outcome, outcome, received_at,
			payload, payload_truncated, payload_expires_at,
			created_at, updated_at
		FROM webhook_events
		WHERE tenant_id = $1
		ORDER BY received_at DESC, id DESC
		LIMIT $2
	`, tenantID, limit)
	if err != nil {
		return nil, fmt.Errorf("store: list webhook events: %w", err)
	}
	defer rows.Close()
	var out []WebhookEvent
	for rows.Next() {
		var (
			ev               WebhookEvent
			prNumber         sql.NullInt64
			receivedAt       string
			payloadExpiresAt string
			createdAt        string
			updatedAt        string
		)
		if err := rows.Scan(
			&ev.ID, &ev.EventType, &ev.TenantID, &ev.InstallationID,
			&ev.SubjectType, &ev.SubjectRef, &prNumber, &ev.HeadSHA, &ev.CommentParent,
			&ev.HMACOutcome, &ev.Outcome, &receivedAt,
			&ev.Payload, &ev.PayloadTruncated, &payloadExpiresAt,
			&createdAt, &updatedAt,
		); err != nil {
			return nil, fmt.Errorf("store: scan webhook event: %w", err)
		}
		if prNumber.Valid {
			number := int(prNumber.Int64)
			ev.PRNumber = &number
		}
		if t, err := time.Parse(time.RFC3339Nano, receivedAt); err == nil {
			ev.ReceivedAt = t
		}
		if t, err := time.Parse(time.RFC3339Nano, payloadExpiresAt); err == nil {
			ev.PayloadExpiresAt = t
		}
		if t, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
			ev.CreatedAt = t
		}
		if t, err := time.Parse(time.RFC3339Nano, updatedAt); err == nil {
			ev.UpdatedAt = t
		}
		out = append(out, ev)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: webhook event rows: %w", err)
	}
	return out, nil
}

// PruneWebhookEventPayloads clears the payloads whose window closed.
//
// The row and its facts stay: the event type, the subject, the tenant
// and the coordinates are what the routing table and the graph are
// built from, and they do not expire before the row's own window
// does. Only the body goes, because the body is the part that is
// large and the part that goes stale.
//
// It is the retention sweep's step, and it runs on the sweep's
// cadence (every five minutes by default).
func (s *Store) PruneWebhookEventPayloads(ctx context.Context, now time.Time) (int, error) {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE webhook_events
		SET payload = '', payload_truncated = FALSE, updated_at = $1
		WHERE payload <> '' AND payload_expires_at <= $1
	`, now.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return 0, fmt.Errorf("store: prune webhook event payloads: %w", err)
	}
	n, _ := res.RowsAffected()
	return int(n), nil
}

// PruneWebhookEventRows deletes the rows whose window closed.
//
// A row is deleted whole: the facts go with the payload, and the
// indexes that served them go with the row. The window is
// DefaultWebhookEventRowWindow, and the reason for it is written
// there.
//
// The delete is bounded: one pass removes at most limit rows, so a
// backlog drains over a few sweeps instead of holding the table in
// one long statement. The sweep runs every five minutes, so the
// backlog clears long before the next window closes.
//
// A delivery the receiver is holding is not deleted: its row was
// written when the delivery arrived, so it is inside the window
// unless the delivery itself has been running for the whole window.
func (s *Store) PruneWebhookEventRows(ctx context.Context, before time.Time, limit int) (int, error) {
	if before.IsZero() {
		before = time.Now().UTC()
	}
	if limit <= 0 {
		limit = DefaultWebhookEventRowPruneBatch
	}
	res, err := s.db.ExecContext(ctx, `
		DELETE FROM webhook_events WHERE id IN (
			SELECT id FROM webhook_events
			WHERE received_at < $1
			ORDER BY received_at
			LIMIT $2
		)
	`, before.UTC().Format(time.RFC3339Nano), limit)
	if err != nil {
		return 0, fmt.Errorf("store: prune webhook event rows: %w", err)
	}
	n, _ := res.RowsAffected()
	return int(n), nil
}

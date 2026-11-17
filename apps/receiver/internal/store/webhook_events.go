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
// The payload is the only part with a short life. The facts around it
// — the event type, the subject, the tenant, the coordinates the
// graph needs — are kept for the life of the tenant, because the
// routing table and the graph are built from them. The payload is
// pruned on a stated window, and the pruning clears the payload
// column only: the row and its facts stay.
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
// The two outcomes are the difference between "the receiver took this
// delivery" and "the receiver finished with it". The dedupe answers
// on the second one: a delivery whose handler did not finish is not a
// duplicate, so GitHub's retry of a failed delivery is processed
// rather than swallowed. A delivery whose handler did finish is a
// duplicate, and a redelivery of it is acked without work.
const (
	// WebhookEventAccepted means the delivery was accepted and its
	// handler has not confirmed completion.
	WebhookEventAccepted = "accepted"
	// WebhookEventCompleted means the delivery's handler finished.
	WebhookEventCompleted = "completed"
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

// RecordWebhookEvent writes the event row.
//
// The delivery id is the primary key, so a second delivery with the
// same id updates the row rather than adding one: the row's outcome
// goes back to "accepted" (the handler has not confirmed it this
// time) and the payload and the facts are refreshed. A retry that
// arrives after a failed attempt therefore carries the newer facts.
func (s *Store) RecordWebhookEvent(ctx context.Context, ev WebhookEvent) (WebhookEvent, error) {
	if ev.ID == "" {
		return WebhookEvent{}, fmt.Errorf("store: RecordWebhookEvent: empty delivery id")
	}
	if ev.EventType == "" {
		return WebhookEvent{}, fmt.Errorf("store: RecordWebhookEvent: empty event type")
	}
	if ev.HMACOutcome == "" {
		return WebhookEvent{}, fmt.Errorf("store: RecordWebhookEvent: empty hmac outcome")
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
		RETURNING created_at
	`,
		ev.ID, ev.EventType, ev.TenantID, ev.InstallationID,
		ev.SubjectType, ev.SubjectRef, nullIntPtr(ev.PRNumber), ev.HeadSHA, ev.CommentParent,
		ev.HMACOutcome, ev.Outcome, ev.ReceivedAt.UTC().Format(time.RFC3339Nano),
		ev.Payload, ev.PayloadTruncated, ev.PayloadExpiresAt.UTC().Format(time.RFC3339Nano),
		ev.CreatedAt.UTC().Format(time.RFC3339Nano), ev.UpdatedAt.UTC().Format(time.RFC3339Nano),
	).Scan(&createdAt)
	if err != nil {
		return WebhookEvent{}, fmt.Errorf("store: record webhook event: %w", err)
	}
	// The row keeps the created_at it was first written with, so a
	// retry's update does not move it.
	if t, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
		ev.CreatedAt = t
	}
	return ev, nil
}

// CompleteWebhookEvent marks the delivery's handler as finished.
//
// The row is the dedupe key, and the dedupe answers on the completed
// outcome: a delivery whose handler finished is a duplicate when it
// arrives again, and one whose handler did not is a retry GitHub is
// allowed to make.
func (s *Store) CompleteWebhookEvent(ctx context.Context, deliveryID string) error {
	if deliveryID == "" {
		return fmt.Errorf("store: CompleteWebhookEvent: empty delivery id")
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE webhook_events
		SET outcome = $2, updated_at = $3
		WHERE id = $1
	`, deliveryID, WebhookEventCompleted, time.Now().UTC().Format(time.RFC3339Nano))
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
// built from, and they do not expire. Only the body goes, because the
// body is the part that is large and the part that goes stale.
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

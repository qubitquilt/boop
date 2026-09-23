package store

// Persona rows (BOOP-291a): the platform-authored review
// voices. The body is the full persona document the runner
// assembles prompts from; addendum_slots declares which
// tenant-addendum fields this persona honors, and hard_rules
// are the non-negotiables the addendum cannot override.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// parseTimeCol parses the RFC3339 text the timestamptz
// columns render through the pgx wire format.
func parseTimeCol(s string) (time.Time, error) {
	return time.Parse(time.RFC3339Nano, s)
}

// Persona is one row in the personas table.
type Persona struct {
	ID          string          `json:"id"`
	DisplayName string          `json:"display_name"`
	Description string          `json:"description"`
	Body        json.RawMessage `json:"body"`
	TierMin     TenantPlan      `json:"tier_min"`
	CreatedAt   time.Time       `json:"created_at"`
	UpdatedAt   time.Time       `json:"updated_at"`
}

// personaColumns is the shared SELECT list.
const personaColumns = `id, display_name, COALESCE(description, ''), body,
		COALESCE(tier_min, 'solo'), created_at, updated_at`

// ErrUnknownPersona is returned by persona reads when the
// slug does not exist.
var ErrUnknownPersona = errors.New("store: unknown persona")

func scanPersona(row interface{ Scan(...any) error }) (Persona, error) {
	var (
		p         Persona
		createdAt string
		updatedAt string
	)
	if err := row.Scan(&p.ID, &p.DisplayName, &p.Description, &p.Body,
		&p.TierMin, &createdAt, &updatedAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Persona{}, ErrUnknownPersona
		}
		return Persona{}, fmt.Errorf("store: scan persona: %w", err)
	}
	var derr error
	p.CreatedAt, derr = parseTimeCol(createdAt)
	if derr != nil {
		return Persona{}, fmt.Errorf("store: scan persona created_at: %w", derr)
	}
	p.UpdatedAt, derr = parseTimeCol(updatedAt)
	if derr != nil {
		return Persona{}, fmt.Errorf("store: scan persona updated_at: %w", derr)
	}
	return p, nil
}

// ListPersonas returns every persona ordered by id.
func (s *Store) ListPersonas(ctx context.Context) ([]Persona, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT ` + personaColumns + ` FROM personas ORDER BY id ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("store: list personas: %w", err)
	}
	defer rows.Close()
	out := []Persona{}
	for rows.Next() {
		p, err := scanPersona(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// GetPersona returns one persona by slug, or
// ErrUnknownPersona.
func (s *Store) GetPersona(ctx context.Context, id string) (Persona, error) {
	if id == "" {
		return Persona{}, ErrUnknownPersona
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+personaColumns+` FROM personas WHERE id = $1
	`, id)
	return scanPersona(row)
}

// UpsertPersona writes a persona row (the admin API's PATCH
// path). Body/Description/TierMin are the mutable fields;
// timestamps are managed here.
func (s *Store) UpsertPersona(ctx context.Context, p Persona) (Persona, error) {
	if p.ID == "" {
		return Persona{}, errors.New("store: UpsertPersona: empty id")
	}
	if len(p.Body) == 0 {
		return Persona{}, errors.New("store: UpsertPersona: empty body")
	}
	if p.TierMin == "" {
		p.TierMin = PlanSolo
	}
	now := time.Now().UTC()
	if p.CreatedAt.IsZero() {
		p.CreatedAt = now
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO personas (id, display_name, description, body, tier_min, created_at, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT (id) DO UPDATE SET
			display_name = excluded.display_name,
			description  = excluded.description,
			body         = excluded.body,
			tier_min     = excluded.tier_min,
			updated_at   = excluded.updated_at
	`, p.ID, p.DisplayName, p.Description, []byte(p.Body), string(p.TierMin),
		p.CreatedAt.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano))
	if err != nil {
		return Persona{}, fmt.Errorf("store: upsert persona: %w", err)
	}
	return s.GetPersona(ctx, p.ID)
}

// SeedPersonas inserts the embedded fixture personas
// (BOOP-291b). Idempotent: existing rows are never
// overwritten — persona editing is the admin API's job, and
// a fixture edit must not silently clobber an operator-tuned
// voice.
func (s *Store) SeedPersonas(ctx context.Context, fixtures map[string][]byte) error {
	slugs := make([]string, 0, len(fixtures))
	for slug := range fixtures {
		slugs = append(slugs, slug)
	}
	sortStrings(slugs)
	for _, slug := range slugs {
		if _, err := s.db.ExecContext(ctx, `
			INSERT INTO personas (id, display_name, description, body, tier_min)
			VALUES ($1, $2, $3, $4, 'solo')
			ON CONFLICT (id) DO NOTHING
		`, slug, personaDisplayName(slug), personaDescription(slug), fixtures[slug]); err != nil {
			return fmt.Errorf("store: seed persona %s: %w", slug, err)
		}
	}
	return nil
}

func personaDisplayName(slug string) string {
	switch slug {
	case "direct":
		return "Direct"
	case "lighthearted":
		return "Light-hearted"
	case "formal":
		return "Formal"
	default:
		return slug
	}
}

func personaDescription(slug string) string {
	switch slug {
	case "direct":
		return "Terse, fact-first, evidence-led. The default voice; honors naming conventions and notes only."
	case "lighthearted":
		return "A knowledgeable colleague who enjoys the work. Honors every addendum slot, including tone sliders."
	case "formal":
		return "Precise, careful, neutral. Corporate register; honors vocabulary, jargon hygiene, naming, and notes."
	default:
		return ""
	}
}

func sortStrings(s []string) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j] < s[j-1]; j-- {
			s[j], s[j-1] = s[j-1], s[j]
		}
	}
}

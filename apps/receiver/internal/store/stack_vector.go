package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

var stackVectorSHARe = regexp.MustCompile(`^[0-9a-f]{7,40}$`)

// StackVectorRung is one ancestor pull request in a review's stack vector,
// ordered bottom-to-top (index 0 targets the repository's default branch).
type StackVectorRung struct {
	Number  int    `json:"number"`
	HeadSHA string `json:"head_sha"`
	HeadRef string `json:"head_ref,omitempty"`
	BaseRef string `json:"base_ref,omitempty"`
}

// StackVector is the deterministic stack state a review was computed
// against (#1367): the root base ref/SHA plus the ordered ancestor rungs.
// Non-stacked pull requests have an empty StackVector (empty JSON string).
type StackVector struct {
	RootBaseRef string            `json:"root_base_ref,omitempty"`
	RootBaseSHA string            `json:"root_base_sha,omitempty"`
	Rungs       []StackVectorRung `json:"rungs"`
}

// CanonicalJSON serializes the stack vector deterministically.
// Returns "" when the vector has no ancestor rungs (non-stacked PR).
func (v StackVector) CanonicalJSON() string {
	if len(v.Rungs) == 0 {
		return ""
	}
	b, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	return string(b)
}

// ParseStackVector parses a canonical stack vector JSON string.
// Returns (zero, false) when raw is empty, malformed, or has no valid rungs.
func ParseStackVector(raw string) (StackVector, bool) {
	if strings.TrimSpace(raw) == "" {
		return StackVector{}, false
	}
	var v StackVector
	if err := json.Unmarshal([]byte(raw), &v); err != nil {
		return StackVector{}, false
	}
	if len(v.Rungs) == 0 {
		return StackVector{}, false
	}
	for _, r := range v.Rungs {
		if r.Number <= 0 || strings.TrimSpace(r.HeadSHA) == "" {
			return StackVector{}, false
		}
	}
	return v, true
}

// ContainsAncestor reports whether ancestorPR is one of the vector's rungs.
func (v StackVector) ContainsAncestor(ancestorPR int) (StackVectorRung, bool) {
	if ancestorPR <= 0 {
		return StackVectorRung{}, false
	}
	for _, r := range v.Rungs {
		if r.Number == ancestorPR {
			return r, true
		}
	}
	return StackVectorRung{}, false
}

// StackRootKey returns the canonical serialization key for this stack
// (<owner>/<repo>#<bottomPRNumber>), or "" for a non-stacked PR.
func (v StackVector) StackRootKey(owner, repo string) string {
	if len(v.Rungs) == 0 || owner == "" || repo == "" || v.Rungs[0].Number <= 0 {
		return ""
	}
	return fmt.Sprintf("%s/%s#%d", owner, repo, v.Rungs[0].Number)
}

// StackRootKeyFromJSON derives the stack root key from a serialized
// StackVector JSON string. Returns "" when raw is empty or invalid.
func StackRootKeyFromJSON(raw, owner, repo string) string {
	v, ok := ParseStackVector(raw)
	if !ok {
		return ""
	}
	return v.StackRootKey(owner, repo)
}

// StackAncestorDelta carries the moved ancestor's before->after SHA range
// when a descendant review is re-enqueued after an ancestor synchronize (#1367).
type StackAncestorDelta struct {
	AncestorPR int    `json:"ancestor_pr"`
	BeforeSHA  string `json:"before_sha"`
	AfterSHA   string `json:"after_sha"`
}

// CanonicalJSON serializes the ancestor delta, or returns "" if invalid.
func (d StackAncestorDelta) CanonicalJSON() string {
	if d.AncestorPR <= 0 || !stackVectorSHARe.MatchString(d.BeforeSHA) || !stackVectorSHARe.MatchString(d.AfterSHA) {
		return ""
	}
	b, err := json.Marshal(d)
	if err != nil {
		return ""
	}
	return string(b)
}

// ParseStackAncestorDelta parses a serialized StackAncestorDelta JSON string.
func ParseStackAncestorDelta(raw string) (StackAncestorDelta, bool) {
	if strings.TrimSpace(raw) == "" {
		return StackAncestorDelta{}, false
	}
	var d StackAncestorDelta
	if err := json.Unmarshal([]byte(raw), &d); err != nil {
		return StackAncestorDelta{}, false
	}
	if d.AncestorPR <= 0 || !stackVectorSHARe.MatchString(d.BeforeSHA) || !stackVectorSHARe.MatchString(d.AfterSHA) {
		return StackAncestorDelta{}, false
	}
	return d, true
}

// StaleDescendant describes one descendant pull request whose recorded
// review(s) were marked stale because an ancestor PR moved (#1367).
type StaleDescendant struct {
	TenantID       string
	Owner          string
	Repo           string
	PRNumber       int
	HeadSHA        string
	BaseRef        string
	InstallationID int64
	StaleRunIDs    []string
}

// MarkDescendantsStaleForAncestor finds every non-stale review in
// (owner, repo) whose recorded stack_vector includes ancestorPR at a SHA
// different from afterSHA, marks those runs stale, invalidates the
// pr_findings dedupe fingerprints held by those stale runs, and returns
// one StaleDescendant per affected descendant PR (ordered by PR number).
//
// Non-stacked PRs (stack_vector = '') are never matched.
func (s *Store) MarkDescendantsStaleForAncestor(
	ctx context.Context,
	tenantID, owner, repo string,
	ancestorPR int,
	beforeSHA, afterSHA string,
) ([]StaleDescendant, error) {
	if s == nil {
		return nil, errors.New("store: mark descendants stale: nil store")
	}
	if owner == "" || repo == "" || ancestorPR <= 0 || afterSHA == "" {
		return nil, nil
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("store: begin mark descendants stale tx: %w", err)
	}
	defer tx.Rollback()

	cb := newCondBuilder()
	cb.add("owner = ?", owner)
	cb.add("repo = ?", repo)
	cb.add("pr_number <> ?", ancestorPR)
	cb.addRaw("stack_vector <> ''")
	cb.addRaw("stale = FALSE")
	if tenantID != "" {
		cb.add("tenant_id = ?", tenantID)
	}

	q := `
		SELECT id, COALESCE(tenant_id, ''), owner, repo, pr_number,
			commit_sha, COALESCE(base_ref, ''), COALESCE(installation_id, 0),
			stack_vector
		FROM runs
		WHERE ` + cb.where() + `
		ORDER BY pr_number ASC, created_at DESC, id DESC
	`
	rows, err := tx.QueryContext(ctx, q, cb.argsSnapshot()...)
	if err != nil {
		return nil, fmt.Errorf("store: query stack descendants: %w", err)
	}

	type candidate struct {
		id             string
		tenantID       string
		owner          string
		repo           string
		prNumber       int
		headSHA        string
		baseRef        string
		installationID int64
	}
	var matched []candidate
	for rows.Next() {
		var (
			c   candidate
			raw string
		)
		if err := rows.Scan(
			&c.id, &c.tenantID, &c.owner, &c.repo, &c.prNumber,
			&c.headSHA, &c.baseRef, &c.installationID, &raw,
		); err != nil {
			rows.Close()
			return nil, fmt.Errorf("store: scan stack descendant: %w", err)
		}
		vec, ok := ParseStackVector(raw)
		if !ok {
			continue
		}
		rung, found := vec.ContainsAncestor(ancestorPR)
		if !found || rung.HeadSHA == afterSHA {
			continue
		}
		matched = append(matched, c)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, fmt.Errorf("store: stack descendant rows: %w", err)
	}
	rows.Close()

	if len(matched) == 0 {
		return nil, nil
	}

	now := time.Now().UTC().Format(time.RFC3339Nano)
	reason := fmt.Sprintf("ancestor PR #%d moved (%s -> %s)", ancestorPR, ShortSHA(beforeSHA), ShortSHA(afterSHA))
	if beforeSHA == "" {
		reason = fmt.Sprintf("ancestor PR #%d moved to %s", ancestorPR, ShortSHA(afterSHA))
	}

	runIDs := make([]string, 0, len(matched))
	byPR := make(map[int]*StaleDescendant)
	prOrder := make([]int, 0)
	for _, m := range matched {
		runIDs = append(runIDs, m.id)
		desc, exists := byPR[m.prNumber]
		if !exists {
			// Rows are ordered created_at DESC per pr_number, so the
			// first row seen for a PR carries its newest known head/base.
			desc = &StaleDescendant{
				TenantID:       m.tenantID,
				Owner:          m.owner,
				Repo:           m.repo,
				PRNumber:       m.prNumber,
				HeadSHA:        m.headSHA,
				BaseRef:        m.baseRef,
				InstallationID: m.installationID,
			}
			byPR[m.prNumber] = desc
			prOrder = append(prOrder, m.prNumber)
		}
		desc.StaleRunIDs = append(desc.StaleRunIDs, m.id)
	}

	// Mark every matching run stale.
	upd := newCondBuilder()
	nowPh := upd.arg(now)
	reasonPh := upd.arg(reason)
	idPh := upd.placeholders(len(runIDs))
	for _, id := range runIDs {
		upd.argOnly(id)
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE runs
		SET stale = TRUE,
		    stale_at = `+nowPh+`,
		    stale_reason = `+reasonPh+`,
		    updated_at = `+nowPh+`
		WHERE id IN (`+idPh+`) AND stale = FALSE
	`, upd.argsSnapshot()...); err != nil {
		return nil, fmt.Errorf("store: mark descendant runs stale: %w", err)
	}

	// Invalidate dedupe fingerprints held by those stale descendant runs
	// so the follow-up review does not suppress or carry over findings
	// computed against the moved ancestor base.
	del := newCondBuilder()
	delPh := del.placeholders(len(runIDs))
	for _, id := range runIDs {
		del.argOnly(id)
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM pr_findings
		WHERE last_seen_run_id IN (`+delPh+`)
	`, del.argsSnapshot()...); err != nil {
		return nil, fmt.Errorf("store: invalidate stale descendant pr_findings: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("store: commit mark descendants stale: %w", err)
	}

	out := make([]StaleDescendant, 0, len(prOrder))
	for _, prNum := range prOrder {
		out = append(out, *byPR[prNum])
	}
	return out, nil
}

// normalizeStackRootKey fills r.StackRootKey from r.StackVector when absent.
func normalizeStackRootKey(r *Run) {
	if r.StackRootKey == "" && r.StackVector != "" {
		r.StackRootKey = StackRootKeyFromJSON(r.StackVector, r.Owner, r.Repo)
	}
}

// nullStackTimePtr formats an optional timestamp for SQL writes.
func scanNullTime(ns sql.NullString) *time.Time {
	if !ns.Valid || ns.String == "" {
		return nil
	}
	if t, err := time.Parse(time.RFC3339Nano, ns.String); err == nil {
		return &t
	}
	return nil
}

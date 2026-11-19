package store

// The run identity (BOOP-522) and the re-run lineage (QUB-110).
//
// A re-run is a new Job that targets the same head SHA, the same
// pull request and the same facet, with a different attempt number.
// The new Job inherits the prior run's posted comments and is told
// (through BOOP_PARENT_RUN_ID) not to duplicate them. The lineage
// chain — parent_run_id / superseded_by_id on the runs table — is
// what makes the dashboard's "show me the chain" view possible.
//
// # The identity
//
// The run id is three things: the K8s Job name, the runs table's
// primary key, and the URL path segment in every runner POST. So its
// format has to carry a fixed budget, the runner's facet and the
// tenant:
//
//	boop-{facet}-{owner[:10]}-{repo[:10]}-{d10}
//
// The old format was `boop-{owner}-{repo}-{pr}-{sha7}` with an
// `-r{N}` suffix on a re-run. It had no length budget: Kubernetes
// caps a Job name at 63 characters and the old format could reach
// 158, so a long owner and repo already produced a name the Job
// create rejected with a 422 and the review never ran. Adding the
// facet would have made the overflow worse.
//
// The visible part is decoration. Uniqueness comes from d10, the
// first ten hex characters of a digest over the whole coordinate:
//
//	d10 = hex10(sha256(tenant | facet | owner | repo | anchor* | sha7 | attempt))
//
// `anchor*` is the anchor's hash tokens. A PR anchor hashes the bare
// reference — the encoding BOOP-522 used — so a redelivery after the
// anchor model landed still resolves the run the old receiver named.
// Every other anchor type hashes both the type and the reference;
// those subjects did not exist before, so there is no identity to
// preserve and the same SHA under two anchors is two runs.
//
// The digest carries the *full* owner and repo, so two repositories
// whose names truncate to the same ten characters still get different
// ids. Nothing has to parse a name ever again: the name says which
// repository it is, and the digest says which run.
//
// The length is 38 + len(facet). The longest facet the platform
// ships is `coding-foreman` at 14 characters, so the longest name is
// 52 — and the 63 character Job name cap has room to spare.
//
// The attempt number is what keeps two runs of the same head SHA
// apart. It used to live in the `-r{N}` suffix, which meant counting
// the run ids that matched a name prefix; it is a column now
// (`runs.attempt`), and the count is a query.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// jobNameSanitizer matches any character that is not a
// lower-case letter, digit, or hyphen. The Job name lives
// in a K8s namespace where DNS-1123 rules require this
// subset; an un-sanitized value (e.g. owner="Org/Name")
// would fail the Job-create API call. The single regex
// here is the load-bearing source of truth for the
// receiver.
var jobNameSanitizer = regexp.MustCompile(`[^a-z0-9-]`)

// ShortSHA returns the first 7 characters of sha, or sha
// itself when shorter. The digest hashes the 7-character
// prefix rather than the whole SHA: the prefix is what
// identifies the head, and a shorter input is a shorter
// digest line.
func ShortSHA(sha string) string {
	if len(sha) >= 7 {
		return sha[:7]
	}
	return sha
}

// JobIdentity is the coordinate a run is identified by.
//
// Every field is part of the identity. Dropping one is how two runs
// that should be distinct end up sharing a Job name.
type JobIdentity struct {
	// TenantID is the tenant the run belongs to. Two tenants on one
	// GitHub org reviewing the same pull request are two different
	// runs, and the tenant is what tells them apart. It is the
	// tenant slug and not the installation id: a tenant can own
	// several installations, and the run belongs to the tenant.
	TenantID string
	// Facet is the runner profile's name. A review and a coding
	// run on one head SHA are two different runs, and the facet is
	// what tells them apart.
	Facet string
	// Owner and Repo are the repository's GitHub coordinates.
	Owner string
	Repo  string
	// AnchorType and AnchorRef name the subject the run is about
	// (BOOP-559). For a review the type is "pr" and the reference
	// is the pull request's number; a planning run names a ticket
	// instead. Both ride the digest, so the same SHA under two
	// anchors produces two run ids. The caller passes them, so the
	// identity does not have to know what a subject is.
	AnchorType string
	AnchorRef  string
	// SHA is the head SHA the run reviews.
	SHA string
	// Attempt is the run's attempt number. The first run of a head
	// SHA is attempt 0, and a re-run takes the next number.
	Attempt int
}

// Digest is the identity's ten character digest: the first ten hex
// characters of a SHA-256 over the whole coordinate.
//
// The owner and the repo are lowercased before they are hashed. The
// Job name lowercases them too (DNS-1123), so hashing the raw casing
// would let two spellings of one repository produce two run ids and
// therefore two Jobs for the same pull request.
func (id JobIdentity) Digest() string {
	fields := []string{
		id.TenantID,
		id.Facet,
		strings.ToLower(id.Owner),
		strings.ToLower(id.Repo),
	}
	fields = append(fields, id.anchorTokens()...)
	fields = append(fields, ShortSHA(id.SHA), strconv.Itoa(id.Attempt))
	sum := sha256.Sum256([]byte(strings.Join(fields, "|")))
	return hex.EncodeToString(sum[:])[:10]
}

// anchorTokens returns the anchor's hash tokens. A PR anchor keeps the
// BOOP-522 encoding (the bare reference): hashing a type token too
// would rename every existing review and turn a redelivery into a
// second run. Other anchor types hash both halves, so a ticket and a
// PR on the same SHA are two runs.
func (id JobIdentity) anchorTokens() []string {
	if id.AnchorType == "" || id.AnchorType == string(AnchorTypePR) {
		return []string{id.AnchorRef}
	}
	return []string{id.AnchorType, id.AnchorRef}
}

// BuildJobName constructs the Job name for an identity.
//
//	boop-{facet}-{owner[:10]}-{repo[:10]}-{d10}
//
// The owner and the repo are truncated to ten characters each and
// sanitised for DNS-1123; the facet and the digest are already
// safe. The result is 38 + len(facet) characters at its longest.
func BuildJobName(id JobIdentity) string {
	raw := fmt.Sprintf("boop-%s-%s-%s-%s",
		id.Facet,
		truncate(strings.ToLower(id.Owner), 10),
		truncate(strings.ToLower(id.Repo), 10),
		id.Digest(),
	)
	return jobNameSanitizer.ReplaceAllString(raw, "-")
}

// truncate cuts a value to at most n bytes. The values are GitHub
// owner and repository names, which are ASCII, so a byte cut cannot
// split a rune.
func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

// LegacyJobName is the run id the receiver used before BOOP-522:
// boop-{owner}-{repo}-{pr}-{sha7}.
//
// It exists for one reason: a delivery that arrives after the
// upgrade has to find the Job and the run row a pre-upgrade receiver
// created, or the same pull request is reviewed twice. It is only
// ever looked up, never used to name a new run.
//
// The legacy id carries no tenant, because the legacy identity had
// none either: two tenants reviewing one pull request shared a Job
// name before the upgrade, and they share the lookup now.
func LegacyJobName(owner, repo string, pr int, sha string) string {
	raw := fmt.Sprintf("boop-%s-%s-%d-%s", owner, repo, pr, ShortSHA(sha))
	return jobNameSanitizer.ReplaceAllString(strings.ToLower(raw), "-")
}

// CountRunsForCoordinate returns the number of runs recorded for a
// coordinate: the tenant's, the repository's, the pull request's and
// the facet's.
//
// It replaces the old count, which matched the run ids against a
// name prefix and looked for an `-r{N}` suffix. That was a string
// match over a column nobody indexed, and it counted what the name
// happened to look like rather than what the run was. This counts
// rows, and the index the ticket adds covers them.
//
// The tenant matches a legacy row (one written before tenants
// existed, so its tenant_id is NULL) against an empty tenant id, so
// the count stays the same for the legacy path.
func (s *Store) CountRunsForCoordinate(ctx context.Context, tenantID, owner, repo string, prNumber int, facet string) (int, error) {
	var count int
	if err := s.db.QueryRowContext(ctx, `
		SELECT count(*) FROM runs
		WHERE COALESCE(tenant_id, '') = $1
		  AND owner = $2 AND repo = $3
		  AND pr_number = $4 AND facet = $5
	`, tenantID, owner, repo, prNumber, facet).Scan(&count); err != nil {
		return 0, fmt.Errorf("store: count runs for coordinate: %w", err)
	}
	return count, nil
}

// CountRunsForAnchor counts the runs of an anchor that has no pull
// request. PR runs keep using CountRunsForCoordinate, which keys on
// pr_number and therefore also sees rows written before the anchor
// columns existed. A ticket, branch or repo run has a NULL pr_number,
// so the PR count cannot see it: it would answer zero for every such
// run and a re-run would reuse the original's attempt and id.
func (s *Store) CountRunsForAnchor(ctx context.Context, tenantID, owner, repo, anchorType, anchorRef, facet string) (int, error) {
	var count int
	if err := s.db.QueryRowContext(ctx, `
		SELECT count(*) FROM runs
		WHERE COALESCE(tenant_id, '') = $1
		  AND owner = $2 AND repo = $3
		  AND anchor_type = $4 AND anchor_ref = $5
		  AND facet = $6
	`, tenantID, owner, repo, anchorType, anchorRef, facet).Scan(&count); err != nil {
		return 0, fmt.Errorf("store: count runs for anchor: %w", err)
	}
	return count, nil
}

// Lineage is the result of walking the parent_run_id
// chain from a run. WalkUp is the chain from this run to
// the root (this run first, then parent, then
// grandparent, etc.). WalkDown is the children that were
// re-run from this run (at most one — a re-run never
// branches). The dashboard's run-detail page renders
// WalkUp as a vertical timeline and WalkDown as a
// "superseded by" pill on each row.
type Lineage struct {
	WalkUp   []Run
	WalkDown []Run
}

// WalkLineage walks the parent_run_id chain from start.
// Up to maxDepth levels are returned; the limit is
// defensive against a future bug that creates a cycle
// (the foreign keys don't prevent it because the columns
// are SET NULL on delete, not NO ACTION).
func (s *Store) WalkLineage(ctx context.Context, start string, maxDepth int) (Lineage, error) {
	if maxDepth <= 0 {
		maxDepth = 32
	}
	out := Lineage{}
	// WalkUp
	current := start
	for i := 0; i < maxDepth; i++ {
		row, err := s.GetRun(ctx, current)
		if err != nil {
			break
		}
		out.WalkUp = append(out.WalkUp, row)
		if row.ParentRunID == "" || row.ParentRunID == current {
			break
		}
		current = row.ParentRunID
	}
	// WalkDown: at most one re-run per run, so this is
	// a single SELECT by id. If a re-run never branches
	// (the spec rule), then WalkDown is always len 0 or
	// 1.
	if last := currentRunOrEmpty(out.WalkUp); last != "" {
		rows, err := s.db.QueryContext(ctx, `
			SELECT id FROM runs WHERE parent_run_id = $1
		`, last)
		if err != nil {
			return out, fmt.Errorf("store: walk down: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				return out, fmt.Errorf("store: scan down: %w", err)
			}
			child, err := s.GetRun(ctx, id)
			if err == nil {
				out.WalkDown = append(out.WalkDown, child)
			}
		}
		if err := rows.Err(); err != nil {
			return out, fmt.Errorf("store: down rows: %w", err)
		}
	}
	return out, nil
}

func currentRunOrEmpty(rs []Run) string {
	if len(rs) == 0 {
		return ""
	}
	return rs[0].ID
}

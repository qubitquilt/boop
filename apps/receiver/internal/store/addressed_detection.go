package store

// BOOP-318: addressed detection.
//
// The prior-findings classifier already answers "did the author act on
// this finding?" on every re-review: fixed / still-open / not-verifiable.
// Until now that answer was thrown away after the per-run prior_findings
// row. The addressed-detection loop keeps the signal per finding and
// aggregates it per (tenant, lens):
//
//   - addressed_count: classifications that resolved the finding.
//   - ignored_count:   classifications that left it open.
//
// A lens with SuppressionIgnoredFloor or more ignored verdicts and more
// ignores than resolves is "repeatedly ignored" for that tenant, and the
// runner deprioritizes new findings from it. The aggregate is tenant
// scoped: one tenant's habits never change another's reviews.
//
// Hard categories are never suppressed. A security bug, a crash, a
// memory leak, a nil-pointer dereference, or a data-loss finding stays
// at full severity no matter how many times a team leaves it open — the
// cost of missing one is not a preference.

import (
	"context"
	"fmt"
	"regexp"
	"strings"
)

// SuppressionIgnoredFloor is how many ignored verdicts a finding type
// needs before it can be deprioritized. Three separate re-reviews is
// enough evidence that the team saw the type and chose not to act; two
// could be a single noisy PR.
const SuppressionIgnoredFloor = 3

// neverSuppressLenses are the review skills whose findings are never
// deprioritized. The list is deliberately conservative: a false
// negative (we keep a noisy type at full severity) is cheaper than a
// false positive (we hide a real bug).
var neverSuppressLenses = map[string]bool{
	"security":               true,
	"unhandled-failures":     true,
	"error-categorization":   true,
	"recovery-resilience":    true,
	"threading-cancellation": true,
	"silent-fallbacks":       true,
}

// hardFindingText catches the categories that are hard even when the
// lens name does not advertise them. Security, memory, nil-pointer,
// panic, and data-loss vocabulary is never suppressed.
var hardFindingText = regexp.MustCompile(`(?i)\b(security|vulnerab\w*|injection|xss|csrf|ssrf|secret|credential|memory leak|use-after-free|double free|nil pointer|null pointer|npe|panic|data loss|race condition)\b`)

// IsHardFindingCategory reports whether a finding must stay at full
// severity regardless of the addressed-detection signal.
func IsHardFindingCategory(lens, severity, headline, rationale string) bool {
	if strings.EqualFold(severity, "blocking") {
		return true
	}
	if neverSuppressLenses[strings.ToLower(strings.TrimSpace(lens))] {
		return true
	}
	return hardFindingText.MatchString(headline + " " + rationale)
}

// FindingTypeSignal is one lens's addressed/ignored rollup for a tenant.
// Suppressed is the derived answer the runner consumes; the counts ride
// along so an operator can see why.
type FindingTypeSignal struct {
	Lens       string `json:"lens"`
	Addressed  int64  `json:"addressed"`
	Ignored    int64  `json:"ignored"`
	Suppressed bool   `json:"suppressed"`
}

// SuppressedFindingTypes returns the tenant's repeatedly-ignored lenses.
// Empty tenant (legacy run) returns no signal rather than every tenant's
// rows: the query is tenant-scoped, and a missing tenant is not a
// wildcard.
func (s *Store) SuppressedFindingTypes(ctx context.Context, tenantID string) ([]FindingTypeSignal, error) {
	if tenantID == "" {
		return []FindingTypeSignal{}, nil
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT lens,
			COALESCE(SUM(addressed_count), 0),
			COALESCE(SUM(ignored_count), 0)
		FROM pr_findings
		WHERE tenant_id = $1
		  AND hard_category = false
		  AND LOWER(severity) <> 'blocking'
		GROUP BY lens
		HAVING COALESCE(SUM(ignored_count), 0) >= $2
		   AND COALESCE(SUM(ignored_count), 0) > COALESCE(SUM(addressed_count), 0)
		ORDER BY COALESCE(SUM(ignored_count), 0) DESC, lens ASC
	`, tenantID, SuppressionIgnoredFloor)
	if err != nil {
		return nil, fmt.Errorf("store: suppressed finding types: %w", err)
	}
	defer rows.Close()
	out := []FindingTypeSignal{}
	for rows.Next() {
		var sig FindingTypeSignal
		if err := rows.Scan(&sig.Lens, &sig.Addressed, &sig.Ignored); err != nil {
			return nil, fmt.Errorf("store: scan suppressed finding type: %w", err)
		}
		sig.Suppressed = true
		out = append(out, sig)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: suppressed finding type rows: %w", err)
	}
	return out, nil
}

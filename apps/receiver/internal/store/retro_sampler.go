package store

// Deterministic stratified candidate selection (BOOP-344).
//
// This is the sampler. Five strata, four precedence levels, and one
// hard requirement: the same (windowSeed, allowlist, since) must return the
// SAME candidate list, forever. That is why the ordering key is
// md5(run_id || window_seed) and not ORDER BY RAND().
//
// Six weeks later somebody will ask "why was this run picked?" and "was the
// set representative?". ORDER BY RAND() cannot answer either question.
//
// The strata exist because selection bias is the whole ballgame. With a
// 60/15/10/10/5 quota, a naive average across all retrospectives is
// meaningless: `run_failed` runs are 5% of the sample and 100% failures.
// Only `baseline` carries a population claim, which is why
// RetroStratum.SupportsPopulationClaim is the gate every read surface uses.

import (
	"context"
	"encoding/json"
	"fmt"
	"time"
)

// jsonTextArray encodes a string slice as a JSON array for the query's
// `jsonb_array_elements_text` gate. An empty or nil slice encodes as `[]`,
// which the query reads as "no filter" — the single code path for both the
// filtered and unfiltered cases.
func jsonTextArray(v []string) (string, error) {
	if v == nil {
		v = []string{}
	}
	raw, err := json.Marshal(v)
	if err != nil {
		return "", fmt.Errorf("store: encode string array: %w", err)
	}
	return string(raw), nil
}

// RetroSampleRequest is one selection pass.
type RetroSampleRequest struct {
	// WindowSeed makes the selection reproducible. The sampler derives it
	// from the window, NOT from a random UUID — the seed is what lets the
	// sampled set be recomputed and explained.
	WindowSeed string
	// RepoAllowlist is "owner/name" entries. An EMPTY slice means "no repo
	// filter", which is the local-dev default. There is no second code
	// path for the unfiltered case.
	RepoAllowlist []string
	// Since bounds run.ended_at.
	Since time.Time
	// MaxPerStratum caps each stratum independently. A stratum with zero
	// eligible runs contributes nothing and does not shift another's quota.
	MaxPerStratum int
}

// RetroCandidate is one selected run.
type RetroCandidate struct {
	RunID      string       `json:"run_id"`
	TenantID   string       `json:"tenant_id"`
	Owner      string       `json:"owner"`
	Repo       string       `json:"repo"`
	PRNumber   int64        `json:"pr_number"`
	HeadSHA    string       `json:"head_sha"`
	Stratum    RetroStratum `json:"stratum"`
	WindowSeed string       `json:"window_seed"`
	// Rank is this candidate's 0-based position within its stratum, after
	// the deterministic ordering.
	Rank int `json:"rank"`
}

// The five strata's quotas, as a fraction of the eligible pool per window.
// The split is a starting point to be revised by hand once there is
// evidence — deliberately NOT a self-adjusting controller, which on 300s of
// data would be worse than a hand-set number.
const (
	QuotaBaseline         = 0.60
	QuotaNegativeReaction = 0.15
	QuotaLowFeedback      = 0.10
	QuotaPriorStillOpen   = 0.10
	QuotaRunFailed        = 0.05
)

// quotaFor returns the quota in ABSOLUTE candidates for a stratum, given the
// overall per-stratum cap. The percentages above define the RELATIVE split;
// MaxPerStratum is the absolute ceiling the sampler applies on top.
//
// Keeping the two separate matters: a quota that silently rescaled when an
// operator changed RETRO_MAX_PER_WINDOW would make every prior window's
// selection unreproducible, which is exactly the property this file exists
// to provide.
func quotaFor(stratum RetroStratum, maxPerStratum int) int {
	if maxPerStratum <= 0 {
		return 0
	}
	var frac float64
	switch stratum {
	case RetroStratumBaseline:
		frac = QuotaBaseline
	case RetroStratumNegativeReaction:
		frac = QuotaNegativeReaction
	case RetroStratumLowFeedback:
		frac = QuotaLowFeedback
	case RetroStratumPriorStillOpen:
		frac = QuotaPriorStillOpen
	case RetroStratumRunFailed:
		frac = QuotaRunFailed
	default:
		return 0
	}
	q := int(float64(maxPerStratum) * frac)
	// Every stratum gets at least one slot when there is any budget at all:
	// a 5% share of a small maxPerStratum floors to zero, which would make
	// the run_failed stratum unsamplable by default — and a failing run is
	// the strongest signal the sampler has.
	if q < 1 {
		q = 1
	}
	if q > maxPerStratum {
		q = maxPerStratum
	}
	return q
}

// RetroStratumQuotas returns the resolved absolute quota per stratum, for the
// admin surface that must show the operator what the current config
// actually produces rather than the percentages in a comment.
func RetroStratumQuotas(maxPerStratum int) map[RetroStratum]int {
	out := map[RetroStratum]int{}
	for _, s := range []RetroStratum{
		RetroStratumBaseline, RetroStratumNegativeReaction, RetroStratumLowFeedback,
		RetroStratumPriorStillOpen, RetroStratumRunFailed,
	} {
		out[s] = quotaFor(s, maxPerStratum)
	}
	return out
}

// SelectRetrospectiveCandidates is the selection query.
//
// Four deliberate decisions, none of them obvious:
//
//  1. md5(id || windowSeed) — deterministic, stable, recomputable.
//  2. NOT EXISTS against `retrospectives` — dedup without a join, served by
//     the UNIQUE(run_id) index.
//  3. An empty allowlist means "no filter", gated by jsonb_array_length = 0.
//     No second code path.
//  4. The CASE order IS the precedence rule and must match the quota table:
//     run_failed wins over everything (a failed run is the strongest signal
//     available), and baseline is the ELSE by construction — a run with no
//     signal is baseline, and cannot accidentally become an unstratified
//     leftover.
func (s *Store) SelectRetrospectiveCandidates(ctx context.Context, req RetroSampleRequest) ([]RetroCandidate, error) {
	if req.WindowSeed == "" {
		return nil, fmt.Errorf("store: SelectRetrospectiveCandidates: empty window seed")
	}
	if req.MaxPerStratum <= 0 {
		return nil, fmt.Errorf("store: SelectRetrospectiveCandidates: max per stratum must be > 0")
	}
	if req.Since.IsZero() {
		return nil, fmt.Errorf("store: SelectRetrospectiveCandidates: empty since")
	}

	allowlist, err := jsonTextArray(req.RepoAllowlist)
	if err != nil {
		return nil, err
	}

	rows, err := s.db.QueryContext(ctx, `
		WITH eligible AS (
			SELECT r.id, r.tenant_id, r.owner, r.repo, r.pr_number, r.commit_sha,
				CASE
					WHEN r.status = 'failed' THEN 'run_failed'
					WHEN EXISTS (SELECT 1 FROM review_feedback f
					             WHERE f.run_id = r.id AND f.rating <= 3) THEN 'low_feedback'
					WHEN EXISTS (SELECT 1 FROM reactions x
					             JOIN findings fk ON fk.pk = x.finding_pk
					             WHERE fk.run_id = r.id AND x.reaction_type = '-1') THEN 'negative_reaction'
					WHEN EXISTS (SELECT 1 FROM prior_findings p
					             WHERE p.run_id = r.id AND p.status = 'still-open'
					             AND NOT EXISTS (SELECT 1 FROM prior_findings f2
					                             WHERE f2.run_id = r.id AND f2.status = 'fixed')) THEN 'prior_still_open'
					ELSE 'baseline'
				END AS stratum
			FROM runs r
			WHERE r.ended_at >= $1
			  AND r.ended_at IS NOT NULL
			  AND r.tenant_id IS NOT NULL AND r.tenant_id <> ''
			  AND NOT EXISTS (SELECT 1 FROM retrospectives rt WHERE rt.run_id = r.id)
			  AND (jsonb_array_length($2::jsonb) = 0
			       OR (r.owner || '/' || r.repo) IN (
			             SELECT jsonb_array_elements_text($2::jsonb)))
		),
		ranked AS (
			SELECT e.*,
				ROW_NUMBER() OVER (PARTITION BY e.stratum ORDER BY md5(e.id || $3)) AS rn
			FROM eligible e
		)
		SELECT id, tenant_id, owner, repo, pr_number, commit_sha, stratum, rn
		FROM ranked r
		WHERE r.rn <= CASE r.stratum
			WHEN 'baseline'          THEN $4
			WHEN 'negative_reaction' THEN $5
			WHEN 'low_feedback'      THEN $6
			WHEN 'prior_still_open'  THEN $7
			WHEN 'run_failed'        THEN $8
			ELSE 0
		END
		ORDER BY r.stratum ASC, r.rn ASC
	`,
		req.Since.UTC().Format(time.RFC3339Nano),
		allowlist,
		req.WindowSeed,
		quotaFor(RetroStratumBaseline, req.MaxPerStratum),
		quotaFor(RetroStratumNegativeReaction, req.MaxPerStratum),
		quotaFor(RetroStratumLowFeedback, req.MaxPerStratum),
		quotaFor(RetroStratumPriorStillOpen, req.MaxPerStratum),
		quotaFor(RetroStratumRunFailed, req.MaxPerStratum),
	)
	if err != nil {
		return nil, fmt.Errorf("store: select retrospective candidates: %w", err)
	}
	defer rows.Close()
	var out []RetroCandidate
	for rows.Next() {
		var c RetroCandidate
		var stratum string
		if err := rows.Scan(
			&c.RunID, &c.TenantID, &c.Owner, &c.Repo, &c.PRNumber,
			&c.HeadSHA, &stratum, &c.Rank,
		); err != nil {
			return nil, fmt.Errorf("store: scan candidate: %w", err)
		}
		c.Stratum = RetroStratum(stratum)
		c.WindowSeed = req.WindowSeed
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: candidate rows: %w", err)
	}
	return out, nil
}

// RetroStratumEligibility counts, per stratum, how many runs are eligible in
// a window. The sampler logs it so an operator can see a stratum that is
// structurally empty (no failing runs at all) rather than guessing from a
// dispatch count of zero.
func (s *Store) RetroStratumEligibility(ctx context.Context, since time.Time) (map[RetroStratum]int, error) {
	allowlist, err := jsonTextArray(nil)
	if err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `
		WITH eligible AS (
			SELECT r.id,
				CASE
					WHEN r.status = 'failed' THEN 'run_failed'
					WHEN EXISTS (SELECT 1 FROM review_feedback f
					             WHERE f.run_id = r.id AND f.rating <= 3) THEN 'low_feedback'
					WHEN EXISTS (SELECT 1 FROM reactions x
					             JOIN findings fk ON fk.pk = x.finding_pk
					             WHERE fk.run_id = r.id AND x.reaction_type = '-1') THEN 'negative_reaction'
					WHEN EXISTS (SELECT 1 FROM prior_findings p
					             WHERE p.run_id = r.id AND p.status = 'still-open'
					             AND NOT EXISTS (SELECT 1 FROM prior_findings f2
					                             WHERE f2.run_id = r.id AND f2.status = 'fixed')) THEN 'prior_still_open'
					ELSE 'baseline'
				END AS stratum
			FROM runs r
			WHERE r.ended_at >= $1
			  AND r.ended_at IS NOT NULL
			  -- A run with no tenant cannot get a retrospective row:
			  -- retrospectives.tenant_id is NOT NULL with a FK. Legacy
			  -- pre-multi-tenancy runs are therefore never sampled, which
			  -- is correct — there is no tenant to attribute the cost to.
			  AND r.tenant_id IS NOT NULL AND r.tenant_id <> ''
			  AND NOT EXISTS (SELECT 1 FROM retrospectives rt WHERE rt.run_id = r.id)
			  AND (jsonb_array_length($2::jsonb) = 0 OR TRUE)
		)
		SELECT stratum, COUNT(*) FROM eligible GROUP BY stratum
	`, since.UTC().Format(time.RFC3339Nano), allowlist)
	if err != nil {
		return nil, fmt.Errorf("store: stratum eligibility: %w", err)
	}
	defer rows.Close()
	out := map[RetroStratum]int{}
	for rows.Next() {
		var stratum string
		var n int
		if err := rows.Scan(&stratum, &n); err != nil {
			return nil, fmt.Errorf("store: scan eligibility: %w", err)
		}
		out[RetroStratum(stratum)] = n
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: eligibility rows: %w", err)
	}
	return out, nil
}

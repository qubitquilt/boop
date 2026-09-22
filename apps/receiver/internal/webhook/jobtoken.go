// Package webhook: per-Job runner token (BOOP-213; file
// renamed off the old dashboard* name by BOOP-288).
//
// jobtoken.go owns the mint/verify pair that authenticates
// runner→receiver POSTs (/api/runs/{id}/* telemetry, status,
// stages, heartbeat, lens_telemetry, plus the artifact
// presign trio). The HTTP handlers for those routes live in
// runs_get.go and runs_post.go; the background loops
// (installations poller, retention, backup) live in
// loops.go.
//
// checkRunnerToken at the bottom is the one legacy
// holdover: the shared RUNNER_TOKEN gate on
// POST /api/runs/{id}/rerun. BOOP-288 keeps it — the rerun
// endpoint cannot anchor on a jobName (it mints one), and
// BOOP-289e's CLI deprecation window leans on this
// endpoint. The /webhook/legacy cutover (BOOP-241e,
// post-stack) deletes the read.

package webhook

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"net/http"
	"time"
)

// jobTokenGrace is the wall-clock window the runner has
// after the Job's ActiveDeadlineSeconds to post final
// telemetry. K8s ActiveDeadlineSeconds fires at 30m by
// default (see jobbuilder.go:jobActiveDeadlineSecs); the
// grace gives the runner an extra window to drain a
// staged post without the token expiring under it. The
// 5-minute number is small enough that a leaked token
// stops working within the same wall-clock hour the
// review is happening, and large enough that a slow
// OpenRouter response does not produce a "deadline
// expired" 401 on the runner's last retry.
const jobTokenGrace = 5 * time.Minute

// mintJobToken returns the per-Job bearer token the
// receiver stamps on the BOOP_DASHBOARD_TOKEN env var.
// The token shape is
//
//	base64url(hmac_sha256(serverSecret, jobName|deadlineUnix)) + "." + deadlineUnix
//
// and verifyJobToken accepts only tokens whose:
//   - HMAC matches (server-side secret),
//   - deadlineUnix matches the URL's jobName-anchored
//     expectation (the mint site and the verify site
//     compute the deadline from the same anchor so a
//     re-mint is not required for normal use),
//   - deadlineUnix is in the future.
//
// The HMAC secret lives in h.cfg.JobTokenSecret, separate
// from cfg.WebhookSecret (which guards GitHub→receiver
// webhooks). Splitting the two means a leaked
// runner-token does not also expose the GitHub webhook
// signing key (the legacy RUNNER_TOKEN had the opposite
// problem — a single shared secret reused across every
// review, leaked if any runner pod's env dump landed in
// the wrong hands).
//
// deadline is the absolute wall-clock instant the token
// stops validating. The Job template passes
// time.Now().Add(activeDeadline + grace) so the runner
// has the full jobActiveDeadlineSecs window plus the
// grace period to drain telemetry. A job whose deadline
// is in the past produces a token that no longer
// validates — mintJobToken does not gate on that, so
// the Job template can rely on the input being the
// "intended deadline" rather than rejecting a clock
// skew between Job build and Job start.
func mintJobToken(serverSecret, jobName string, deadline time.Time) (string, error) {
	if serverSecret == "" {
		return "", fmt.Errorf("mintJobToken: empty server secret")
	}
	if jobName == "" {
		return "", fmt.Errorf("mintJobToken: empty jobName")
	}
	deadlineUnix := deadline.Unix()
	if deadlineUnix <= 0 {
		return "", fmt.Errorf("mintJobToken: deadline in the past (%v)", deadline)
	}
	mac := hmac.New(sha256.New, []byte(serverSecret))
	fmt.Fprintf(mac, "%s|%d", jobName, deadlineUnix)
	digest := mac.Sum(nil)
	return base64.RawURLEncoding.EncodeToString(digest) + "." + formatDeadlineUnix(deadlineUnix), nil
}

// validateJobToken returns true iff token was minted for
// jobName against serverSecret and the deadline has not
// passed. The comparison is constant-time on the HMAC
// digest so a timing side-channel cannot leak the secret.
// The jobName check is a string compare against the URL
// path's :id segment — a token minted for Job A used
// against Job B is rejected even if the HMAC otherwise
// matches.
func validateJobToken(serverSecret, jobName, token string, now time.Time) bool {
	if serverSecret == "" || jobName == "" || token == "" {
		return false
	}
	digestStr, deadlineStr, ok := splitJobToken(token)
	if !ok {
		return false
	}
	deadlineUnix, err := parseDeadlineUnix(deadlineStr)
	if err != nil {
		return false
	}
	if now.Unix() >= deadlineUnix {
		// Past-deadline tokens are rejected. A runner
		// that keeps posting after the deadline would
		// otherwise race a stale token into a fresh
		// run's audit ledger.
		return false
	}
	want, err := base64.RawURLEncoding.DecodeString(digestStr)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, []byte(serverSecret))
	fmt.Fprintf(mac, "%s|%d", jobName, deadlineUnix)
	got := mac.Sum(nil)
	if len(want) != len(got) {
		return false
	}
	return subtle.ConstantTimeCompare(want, got) == 1
}

// splitJobToken splits "digest.deadlineUnix" into its
// two halves. The separator is the only dot in the
// token — base64url does not include '.', and the
// deadline is a base-10 integer. Anything else is
// malformed and surfaces as ok=false.
func splitJobToken(token string) (digest, deadline string, ok bool) {
	for i := 0; i < len(token); i++ {
		if token[i] == '.' {
			return token[:i], token[i+1:], true
		}
	}
	return "", "", false
}

// formatDeadlineUnix is a tiny helper kept here so the
// mint path and any future JSON-encoder path agree on
// the format. The receiver has no need for sub-second
// precision (the grace is 5 minutes) so a base-10
// integer is the simplest serialization.
func formatDeadlineUnix(t int64) string {
	const digits = "0123456789"
	if t == 0 {
		return "0"
	}
	neg := t < 0
	if neg {
		t = -t
	}
	var buf [20]byte
	i := len(buf)
	for t > 0 {
		i--
		buf[i] = digits[t%10]
		t /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

// parseDeadlineUnix is the inverse of formatDeadlineUnix.
// A parse error returns the sentinel — the caller treats
// it as a malformed token.
func parseDeadlineUnix(s string) (int64, error) {
	var v int64
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < '0' || c > '9' {
			return 0, fmt.Errorf("invalid deadline digit %q", c)
		}
		v = v*10 + int64(c-'0')
		// Bound the input: anything > max int64 would
		// wrap, but a value that large is not a valid
		// deadline anyway. binary.BigEndian.Uint64 is
		// not relevant here; the bound check is enough.
		if v < 0 {
			return 0, fmt.Errorf("deadline overflow")
		}
	}
	return v, nil
}

// checkJobToken is the per-Job auth gate. It validates
// the X-BOOP-Runner-Token header against the per-Job
// expectation derived from the URL's :id path parameter.
// The id matches the K8s Job name (e.g.
// "boop-qubitquilt-boop-42-a1b2c3d"); the receiver
// minted the token at submitJob time so a leaked token
// from one Job cannot impersonate another.
//
// An empty JobTokenSecret rejects every request (the
// legacy RUNNER_TOKEN behaviour) so a freshly deployed
// receiver that forgot the env var fails closed instead
// of accepting arbitrary bearer tokens.
func (h *Handler) checkJobToken(r *http.Request, jobName string) bool {
	if h.cfg.JobTokenSecret == "" || jobName == "" {
		return false
	}
	got := r.Header.Get("X-BOOP-Runner-Token")
	if got == "" {
		return false
	}
	return validateJobToken(h.cfg.JobTokenSecret, jobName, got, time.Now())
}

// jobTokenDeadline is the load-bearing helper the
// jobbuilder.go calls to compute the deadline. Kept in
// jobtoken.go so the mint/verify pair and the
// deadline calculation live in the same file — a future
// "rotate the grace window" change touches one place.
func jobTokenDeadline(now time.Time, activeDeadline time.Duration) time.Time {
	return now.Add(activeDeadline).Add(jobTokenGrace)
}

// reserveJobTokenDeadlineBytes is reserved for a future
// test helper if needed; today it is unused outside the
// file. Kept package-local so the imports stay consistent.

// checkRunnerToken compares the request's X-BOOP-Runner-Token
// against h.cfg.RunnerToken using a constant-time compare. An
// empty Config.RunnerToken rejects every request — the
// receiver never accepts a runner POST unless the operator
// opted in by setting the env var.
//
// BOOP-213: deprecated. The shared-secret pattern this
// helper enforces is exactly the secret-reuse bug the
// per-Job token replaces. Kept as a thin wrapper for the
// migration window so the receiver still verifies the
// legacy token shape if a pre-BOOP-213 runner posts;
// checkJobToken is the new gate.
//
// BOOP-288: the only remaining caller is Rerun
// (rerun.go) — the rerun endpoint cannot anchor on a
// jobName because it mints one. The read stays until the
// /webhook/legacy cutover (BOOP-241e) removes the
// endpoint; see the file header.
func (h *Handler) checkRunnerToken(r *http.Request) bool {
	if h.cfg.RunnerToken == "" {
		return false
	}
	got := r.Header.Get("X-BOOP-Runner-Token")
	if got == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(h.cfg.RunnerToken)) == 1
}

// Package webhook: dashboard data-layer primitives (RF-007 split).
//
// After the split, dashboard.go owns the cross-cutting helpers
// (auth gate, FK-error detection) and the four background loops
// (installations poller, retention, backup). The HTTP handlers
// live in dashboard_get.go (ListInstallations, ListRuns,
// GetRun, Stats) and dashboard_post.go (RecordTelemetry,
// RecordStatus, RecordStage, RecordHeartbeat, RecordLensTelemetry).
// The split keeps the file under 500 LOC so a future dashboard
// cross-cutting has a single short file to navigate, instead of
// the 951-LOC god-handler that the audit flagged.

package webhook

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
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
// jobbuilder.go calls to compute the deadline. Pulled
// into dashboard.go so the mint/verify pair and the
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

// isForeignKeyError reports whether err is a SQLite
// "FOREIGN KEY constraint failed" error. The error
// message is the only stable signal (sqlite3 does not
// export typed errors for FK violations); matching the
// substring is the same approach the rest of the store
// uses for parse-error detection. A driver swap would
// need to add a typed wrapper here; today the
// dependency on mattn/go-sqlite3 keeps the message
// stable.
func isForeignKeyError(err error) bool {
	if err == nil {
		return false
	}
	return strings.Contains(err.Error(), "FOREIGN KEY constraint failed")
}

// startInstallationsPoller kicks off a background goroutine that
// refreshes the installations table from GitHub on a fixed
// interval. The poller is best-effort: a transient GitHub API
// error is logged and the previous cached data is left in
// place. The handler returns a pointer to a stop function so
// main can shut the poller down on signal.
//
// interval is clamped to a minimum of 1 minute to avoid an
// unbounded-tight loop on a misconfigured 0 or negative value.
func (h *Handler) StartInstallationsPoller(ctx context.Context, interval time.Duration) func() {
	if h.store == nil || h.ghClient == nil {
		return func() {}
	}
	if interval <= 0 {
		interval = 5 * time.Minute
	}
	if interval < time.Minute {
		interval = time.Minute
	}
	pollerCtx, cancel := context.WithCancel(ctx)
	go func() {
		// First tick after a small delay so the receiver has
		// time to bind its port before we start hammering
		// GitHub.
		t := time.NewTimer(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-pollerCtx.Done():
				return
			case <-t.C:
			}
			if err := h.refreshInstallations(pollerCtx); err != nil {
				h.logger.Warn("installations poll", "err", err)
			}
			t.Reset(interval)
		}
	}()
	return cancel
}

func (h *Handler) refreshInstallations(ctx context.Context) error {
	fresh, err := h.ghClient.ListInstallations(ctx)
	if err != nil {
		return fmt.Errorf("fetch: %w", err)
	}
	installs := make([]store.Installation, len(fresh))
	for i, ins := range fresh {
		installs[i] = store.Installation{
			ID:                  ins.ID,
			AccountLogin:        ins.AccountLogin,
			AccountType:         ins.AccountType,
			RepositorySelection: ins.RepositorySelection,
			InstalledAt:         ins.InstalledAt,
		}
	}
	if err := h.store.UpsertInstallations(ctx, installs); err != nil {
		return fmt.Errorf("upsert: %w", err)
	}
	h.logger.Info("installations refreshed", "count", len(installs))
	return nil
}

// StartRetentionLoop kicks off the periodic cleanup pass that
// prunes old runs, runs a WAL checkpoint, and (weekly) runs
// incremental_vacuum. The loop is best-effort: each tick
// runs independently and a transient error is logged and
// swallowed. The returned cancel func stops the goroutine
// (safe to call multiple times).
//
// retention is the time window before "now" used as the
// PruneRuns cutoff (0 = store.DefaultRetention, 365 days).
// cleanupEvery is the tick period (0 = store.DefaultCleanupEvery,
// 5 min). vacuumInterval is the minimum time between
// incremental_vacuum calls (0 = store.DefaultVacuumInterval, 7
// days). The receiver logs the resolved values on startup so
// an operator can see the effective schedule.
func (h *Handler) StartRetentionLoop(ctx context.Context, retention, cleanupEvery, vacuumInterval time.Duration) func() {
	if h.store == nil {
		return func() {}
	}
	if retention <= 0 {
		retention = store.DefaultRetention
	}
	if cleanupEvery <= 0 {
		cleanupEvery = store.DefaultCleanupEvery
	}
	if vacuumInterval <= 0 {
		vacuumInterval = store.DefaultVacuumInterval
	}
	// Floor the cleanup tick at 30s to keep a misconfigured
	// zero/negative value from busy-looping the receiver.
	if cleanupEvery < 30*time.Second {
		cleanupEvery = 30 * time.Second
	}
	h.logger.Info("retention loop starting",
		"retention", retention,
		"cleanup_every", cleanupEvery,
		"vacuum_interval", vacuumInterval,
	)
	pollerCtx, cancel := context.WithCancel(ctx)
	go func() {
		// First tick after a small delay so the receiver has
		// time to bind its port and serve the readiness
		// probe before we start hammering SQLite.
		t := time.NewTimer(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-pollerCtx.Done():
				return
			case <-t.C:
			}
			tickCtx, tickCancel := context.WithTimeout(pollerCtx, 2*time.Minute)
			if _, err := h.store.RunRetention(tickCtx, retention, vacuumInterval); err != nil {
				h.logger.Warn("retention tick failed", "err", err)
			}
			tickCancel()
			t.Reset(cleanupEvery)
		}
	}()
	return cancel
}

// StartBackupLoop kicks off the periodic snapshot pass. Each
// tick writes a daily VACUUM-INTO snapshot to dir and prunes
// older entries. The receiver is one replica and the data
// PVC is RWO, so the backup has to happen in-process — a
// separate CronJob would not be able to mount the same PVC
// while the receiver holds it. The trade-off is that the
// backup is only as fresh as the receiver is alive; for
// point-in-time restore on a dead receiver, restore from the
// most recent snapshot and accept the gap.
//
// dir is the destination directory (typically /backups,
// backed by the boop-receiver-backups PVC). Empty dir
// disables the loop. every is the period (0 = 24h). keep is
// the number of daily snapshots to retain (0 = 30). All
// defaults live in the store package; this method just
// forwards them.
//
// The returned cancel func is safe to call multiple times.
// First tick is delayed by 15s so the receiver has time to
// serve the readiness probe and bind /backups before the
// first VACUUM-INTO call.
func (h *Handler) StartBackupLoop(ctx context.Context, dir string, every time.Duration, keep int) func() {
	if h.store == nil || dir == "" {
		return func() {}
	}
	if every <= 0 {
		every = store.DefaultBackupEvery
	}
	if keep <= 0 {
		keep = store.DefaultBackupKeep
	}
	h.logger.Info("backup loop starting", "dir", dir, "every", every, "keep", keep)
	pollerCtx, cancel := context.WithCancel(ctx)
	go func() {
		t := time.NewTimer(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-pollerCtx.Done():
				return
			case <-t.C:
			}
			tickCtx, tickCancel := context.WithTimeout(pollerCtx, 10*time.Minute)
			if err := h.store.RunBackup(tickCtx, dir, keep); err != nil {
				h.logger.Warn("backup tick failed", "err", err)
			}
			tickCancel()
			t.Reset(every)
		}
	}()
	return cancel
}

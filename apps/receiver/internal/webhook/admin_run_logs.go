package webhook

// BOOP-137: the admin run-logs read surface. The persisted
// run.jsonl (BOOP-136) is a `logs` artifact; this endpoint
// gives a platform admin a session-gated presigned GET for
// it. The tenant artifacts endpoints cannot serve admin
// sessions (they gate on tenant membership, and admin
// sessions hold no membership by design), so this mirrors the
// tenant download shape instead of calling it.
//
// 404 (never 403) for an unknown run — the caller cannot
// probe run ids. 409 with {reason: "run_still_running"} for a
// run that has not finished — the artifact is not uploaded
// yet, and the UI should switch to the BOOP-138 live stream;
// an explicit conflict makes the state machine visible
// instead of a UI guessing from a missing field.

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// AdminRunLogsResponse is the body of GET /api/admin/runs/{id}/logs.
type AdminRunLogsResponse struct {
	RunID      string    `json:"run_id"`
	LogsURL    string    `json:"logs_url"`
	SizeBytes  int64     `json:"size_bytes"`
	SHA256     string    `json:"sha256"`
	RecordedAt time.Time `json:"recorded_at"`
}

// adminRunLogsConflict is the 409 body: the run is still in
// flight, so there is no artifact yet.
type adminRunLogsConflict struct {
	Reason string `json:"reason"`
}

// AdminRunLogs handles GET /api/admin/runs/{id}/logs
// (BOOP-137). The presigned GET uses the standard 5-minute
// TTL (the same RustFSGetTTLSeconds default the tenant
// download and per-Job presign-get use). A logs row that was
// registered but never uploaded (the PUT failed) is treated
// as no artifact — minting a URL for bytes RustFS never
// received would hand the UI a dead link.
func (h *Handler) AdminRunLogs(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	runID := r.PathValue("id")
	if runID == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	if !h.artifactsClient.Configured() {
		http.Error(w, "artifacts not configured", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	run, err := h.store.GetRun(ctx, runID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin run logs run check", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if run.Status == store.StatusPending || run.Status == store.StatusRunning {
		writeJSON(w, http.StatusConflict, adminRunLogsConflict{Reason: "run_still_running"})
		return
	}
	logs, found, err := h.findUploadedLogsArtifact(ctx, runID)
	if err != nil {
		h.logger.Warn("admin run logs list", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if !found {
		http.Error(w, "no logs artifact for run "+runID, http.StatusNotFound)
		return
	}
	ttl := time.Duration(h.cfg.RustFSGetTTLSeconds) * time.Second
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	url, err := h.artifactsClient.PresignGetDownload(r.Context(), logs.S3Key, ttl)
	if err != nil {
		h.logger.Warn("admin run logs presign", "run", runID, "err", err)
		http.Error(w, "presign failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, AdminRunLogsResponse{
		RunID:      runID,
		LogsURL:    url,
		SizeBytes:  logs.SizeBytes,
		SHA256:     logs.SHA256,
		RecordedAt: logs.CreatedAt,
	})
}

// findUploadedLogsArtifact returns the run's uploaded `logs` row
// (BOOP-136). found=false means the run has no uploaded logs
// artifact — either it never ran, or the PUT failed. A failed read
// is an error the caller surfaces; an absent row is not.
func (h *Handler) findUploadedLogsArtifact(ctx context.Context, runID string) (store.Artifact, bool, error) {
	rows, err := h.store.ListArtifacts(ctx, runID)
	if err != nil {
		return store.Artifact{}, false, err
	}
	for _, a := range rows {
		if a.Kind == "logs" && a.Uploaded {
			return a, true, nil
		}
	}
	return store.Artifact{}, false, nil
}

// AdminRunLogsRaw handles GET /api/admin/runs/{id}/logs/raw: the
// persisted log artifact's bytes, streamed through the receiver.
//
// Unlike AdminRunLogs (a presigned RustFS URL), this route is
// same-origin, so the admin console's in-browser terminal can read
// the log directly — the presigned URL is cross-origin and RustFS
// serves no CORS headers, which is why the browser-side fetch of
// that URL always failed. Registered WITHOUT the JSON Accept gate:
// the response is the raw log body, not JSON.
//
// 404 for an unknown run or a run with no uploaded logs artifact;
// 409 with {reason: "run_still_running"} while the run is still in
// flight (the live stream is the read path until it ends).
func (h *Handler) AdminRunLogsRaw(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	runID := r.PathValue("id")
	if runID == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	if !h.artifactsClient.Configured() {
		http.Error(w, "artifacts not configured", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	run, err := h.store.GetRun(ctx, runID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin run logs raw run check", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if run.Status == store.StatusPending || run.Status == store.StatusRunning {
		writeJSON(w, http.StatusConflict, adminRunLogsConflict{Reason: "run_still_running"})
		return
	}
	logs, found, err := h.findUploadedLogsArtifact(ctx, runID)
	if err != nil {
		h.logger.Warn("admin run logs raw list", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if !found {
		h.logger.Warn("admin run logs raw row unavailable", "run", runID)
		http.Error(w, "no logs artifact for run "+runID, http.StatusNotFound)
		return
	}
	// The store context above is bounded; the byte copy is not —
	// a large log must stream to completion on the request context
	// alone.
	body, size, ok, err := h.artifactsClient.DownloadObject(r.Context(), logs.S3Key)
	if err != nil {
		h.logger.Warn("admin run logs raw open", "run", runID, "err", err)
		http.Error(w, "artifact read failed", http.StatusInternalServerError)
		return
	}
	if !ok {
		h.logger.Warn("admin run logs raw object missing", "run", runID, "artifact", logs.ID, "key", logs.S3Key)
		http.Error(w, "no logs artifact for run "+runID, http.StatusNotFound)
		return
	}
	defer body.Close()
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Disposition", `inline; filename="run.jsonl"`)
	if _, err := io.Copy(w, body); err != nil {
		// Headers are already committed; a mid-stream failure is
		// observable to the client as a truncated body, not a 5xx.
		h.logger.Warn("admin run logs raw copy", "run", runID, "err", err)
	}
}

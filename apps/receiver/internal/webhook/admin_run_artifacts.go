package webhook

// The admin run-artifact byte surface. The run-detail
// aggregation already lists a run's artifacts (BOOP-132), but the
// admin console could not read their bytes: the tenant download
// route gates on tenant membership, which admin sessions do not
// hold, and a presigned RustFS URL is cross-origin with no CORS
// headers. This route streams the bytes through the receiver, so
// the same-origin /api/admin/* surface serves the file viewer and
// its downloads with the session cookie and no CORS in the path.

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// artifactFilename reduces an s3_key to its last path segment for
// the download's suggested name.
func artifactFilename(s3Key string) string {
	if i := strings.LastIndex(s3Key, "/"); i >= 0 {
		return s3Key[i+1:]
	}
	return s3Key
}

// AdminRunArtifactRaw handles
// GET /api/admin/runs/{id}/artifacts/{artifactId}/raw — the bytes
// of one artifact, streamed same-origin. Registered WITHOUT the
// JSON Accept gate (the response is the artifact body).
//
// 404 for an unknown run, an unknown artifact id, or an artifact
// whose PUT never finished; 400 for a non-integer artifact id.
func (h *Handler) AdminRunArtifactRaw(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	runID := r.PathValue("id")
	rawID := r.PathValue("artifactId")
	if runID == "" || rawID == "" {
		http.Error(w, "missing run or artifact id", http.StatusBadRequest)
		return
	}
	artifactID, err := strconv.ParseInt(rawID, 10, 64)
	if err != nil {
		http.Error(w, "artifact id must be an integer", http.StatusBadRequest)
		return
	}
	if !h.artifactsClient.Configured() {
		http.Error(w, "artifacts not configured", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if _, err := h.store.GetRun(ctx, runID); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin run artifact raw run check", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	rows, err := h.store.ListArtifacts(ctx, runID)
	if err != nil {
		h.logger.Warn("admin run artifact raw list", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	var artifact store.Artifact
	found := false
	for _, a := range rows {
		if a.ID == artifactID {
			artifact = a
			found = true
			break
		}
	}
	// Three 404 states stay distinguishable in the log: an id that
	// names no row, a row whose PUT never finished, and an uploaded
	// row whose object the store does not have (BOOP-400).
	if !found {
		h.logger.Warn("admin run artifact raw row missing", "run", runID, "artifact", artifactID)
		http.Error(w, "artifact not found", http.StatusNotFound)
		return
	}
	if !artifact.Uploaded {
		h.logger.Warn("admin run artifact raw row never uploaded", "run", runID, "artifact", artifactID, "key", artifact.S3Key)
		http.Error(w, "artifact not found", http.StatusNotFound)
		return
	}
	// The read is unbounded by the store timeout — a large artifact
	// must stream on the request context alone.
	body, size, ok, err := h.artifactsClient.DownloadObject(r.Context(), artifact.S3Key)
	if err != nil {
		h.logger.Warn("admin run artifact raw open", "run", runID, "artifact", artifactID, "err", err)
		http.Error(w, "artifact read failed", http.StatusInternalServerError)
		return
	}
	if !ok {
		h.logger.Warn("admin run artifact raw object missing", "run", runID, "artifact", artifactID, "key", artifact.S3Key, "bucket", h.artifactsClient.Bucket())
		http.Error(w, "artifact not found", http.StatusNotFound)
		return
	}
	defer body.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Disposition", `inline; filename="`+artifactFilename(artifact.S3Key)+`"`)
	if _, err := io.Copy(w, body); err != nil {
		h.logger.Warn("admin run artifact raw copy", "run", runID, "artifact", artifactID, "err", err)
	}
}

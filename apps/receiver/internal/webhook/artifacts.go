// BOOP-221: artifact upload + presign endpoints.
//
// Three endpoints, all gated on checkJobToken:
//
//   POST /api/runs/{id}/artifacts/presign     — mint a
//                                              presigned PUT URL with
//                                              Object Lock retention.
//   POST /api/runs/{id}/artifacts/index       — record
//                                              the artifact metadata
//                                              once the PUT finishes.
//   GET  /api/runs/{id}/artifacts/presign-get — mint
//                                              a presigned GET URL
//                                              for the web UIs
//                                              run-detail page
//                                              (BOOP-281d).
//
// Key naming convention:
//
//   <tenantID>/<owner>-<name>/<jobName>/<artifactKind>/<filename>
//
// The tenantID segment is the BOOP-210 tenant slug, not
// the GitHub installation id — the admin platform views group
// artifacts by tenant and a tenant's slug is stable
// across installs. artifactKind is one of: prompt,
// response, diff, tool_invocation, telemetry.

package webhook

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// artifactKind whitelists the six values BOOP-221
// defines (BOOP-222e added `index` for the end-of-run
// artifact-index bundle the runner flushes). Anything
// else is rejected at handler time so a future BOOP-X
// adding another kind is a one-line edit here and a
// one-line edit in the runner.
var artifactKinds = map[string]bool{
	"prompt":          true,
	"response":        true,
	"diff":            true,
	"tool_invocation": true,
	"telemetry":       true,
	"index":           true,
}

// objectKeyRe enforces a safe object key. The receiver
// hands the key to minio-go which signs it; the only
// thing a hostile client can do is request a URL whose
// key is safe-by-construction because we strip
// path-traversal on the way in. The regex permits the
// chars S3 allows for keys: alnum, dot, hyphen,
// underscore, slash. A leading slash is normalised
// away.
var objectKeyRe = regexp.MustCompile(`^[A-Za-z0-9._/-]+$`)

// safeObjectKey normalises a key supplied by an
// authenticated runner. The runner posts the key
// via the index endpoint after the PUT finished, so
// the value arrives in our trust boundary — an
// unauthenticated request would have been rejected
// by checkJobToken already.
func safeObjectKey(s string) (string, error) {
	if s == "" {
		return "", errors.New("empty key")
	}
	s = strings.TrimPrefix(s, "/")
	if !objectKeyRe.MatchString(s) {
		return "", errors.New("key contains unsafe characters")
	}
	if strings.Contains(s, "..") {
		return "", errors.New("key must not contain '..'")
	}
	return s, nil
}

// artifactKindFromString validates the runner-supplied
// kind label. Empty + unknown are both rejected so a
// typo in the runner surface fails loud.
func validateArtifactKind(k string) error {
	if k == "" {
		return errors.New("empty kind")
	}
	if !artifactKinds[k] {
		return errors.New("unknown kind: " + k)
	}
	return nil
}

// artifactsPresignResponse is the body returned by
// the PUT presign endpoint. The runner reads `url`
// + `expires_at` to do the PUT; `retention_days`
// echoes the value the receiver landed on for
// logging.
type artifactsPresignResponse struct {
	URL           string `json:"url"`
	Key           string `json:"key"`
	RetentionDays int    `json:"retention_days"`
	ExpiresAt     string `json:"expires_at"`
}

// artifactsPresignRequest is the body the runner
// POSTs to mint a PUT URL. `kind` is required;
// `filename` + `retention_days` are optional (the
// receiver fills them with the bucket default +
// jobName + kind).
type artifactsPresignRequest struct {
	Kind          string `json:"kind"`
	Filename      string `json:"filename"`
	RetentionDays int    `json:"retention_days"`
}

// artifactsIndexRequest is what the runner POSTs
// after the PUT completes. The receiver records the
// row in the artifacts table (v11); the run detail
// page (BOOP-281d) lists them.
type artifactsIndexRequest struct {
	Kind      string `json:"kind"`
	Key       string `json:"key"`
	SizeBytes int64  `json:"size_bytes"`
	SHA256    string `json:"sha256"`
}

// artifactRow is the row shape recorded in the
// artifacts table. Reflects the v11 migration.
type artifactRow struct {
	RunID     string
	Kind      string
	S3Key     string
	SizeBytes int64
	SHA256    string
	Uploaded  bool
	CreatedAt time.Time
}

// artifactKey builds the S3 key for a Job's
// artifact. Pulled into a helper so the recipient +
// the index can format the same string; the cap is
// omitted when not present (single-tenant legacy).
func artifactKey(tenantID, owner, name, jobName, kind, filename string) string {
	if tenantID == "" {
		// Legacy single-tenant path. Use the same
		// shape minus the tenant segment so a
		// pre-BOOP-210 install's keys still line up
		// with what a multi-tenant upgrade would
		// expect. The first segment stays "<owner>"
		// so the key stays parseable on read.
		tenantID = owner + "-" + name
	}
	if filename == "" {
		filename = kind + ".json"
	}
	return tenantID + "/" + owner + "-" + name + "/" + jobName + "/" + kind + "/" + filename
}

// PresignUpload is the POST handler for the PUT-side
// presign endpoint. The runner calls it before each
// LLM call so a presigned PUT URL is in hand when
// the response arrives.
func (h *Handler) PresignUpload(w http.ResponseWriter, r *http.Request) {
	jobName := r.PathValue("id")
	if !h.checkJobToken(r, jobName) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if !h.artifactsClient.Configured() {
		http.Error(w, "artifacts not configured", http.StatusServiceUnavailable)
		return
	}
	var req artifactsPresignRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&req); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if err := validateArtifactKind(req.Kind); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	// Bucket default applies when the runner did not
	// specify a per-artifact override. Compliance
	// mode requires a multiple of 24 hours; the
	// bucket default satisfies that.
	retention := req.RetentionDays
	if retention <= 0 {
		retention = h.cfg.RustFSBucketRetention
		if retention <= 0 {
			retention = 90
		}
	}

	// Resolve (owner, repo) from the run row so the key
	// namespacing lines up with the rest of the
	// system. A missing run returns 404 (the runner
	// is asking us to presign for a Job the
	// receiver never created).
	run, err := h.store.GetRun(r.Context(), jobName)
	if err != nil {
		http.Error(w, "run not found", http.StatusNotFound)
		return
	}

	tenantID := run.TenantID
	key := artifactKey(tenantID, run.Owner, run.Repo, jobName, req.Kind, req.Filename)
	if _, err := safeObjectKey(key); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	ttl := time.Duration(h.cfg.RustFSPutTTLSeconds) * time.Second
	if ttl <= 0 {
		ttl = 15 * time.Minute
	}
	url, err := h.artifactsClient.PresignPutUpload(r.Context(), key, ttl, retention)
	if err != nil {
		http.Error(w, "presign failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	out := artifactsPresignResponse{
		URL:           url,
		Key:           key,
		RetentionDays: retention,
		ExpiresAt:     time.Now().UTC().Add(ttl).Format(time.RFC3339),
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(out)
}

// IndexArtifact records the artifact in the
// artifacts table after the PUT completed. The
// sha256 / size bytes come from the runner; the
// receiver does not verify them (the bucket's
// `mc stat` would catch a mismatch on the next
// run-detail load).
func (h *Handler) IndexArtifact(w http.ResponseWriter, r *http.Request) {
	jobName := r.PathValue("id")
	if !h.checkJobToken(r, jobName) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if h.store == nil {
		http.Error(w, "store disabled", http.StatusServiceUnavailable)
		return
	}
	var req artifactsIndexRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&req); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if err := validateArtifactKind(req.Kind); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	key, err := safeObjectKey(req.Key)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := h.store.RecordArtifact(r.Context(), store.Artifact{
		RunID:     jobName,
		Kind:      req.Kind,
		S3Key:     key,
		SizeBytes: req.SizeBytes,
		SHA256:    req.SHA256,
		Uploaded:  true,
	}); err != nil {
		http.Error(w, "record: "+err.Error(), http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// PresignGet mints a presigned GET URL for the
// run-detail page in the web UIs (BOOP-281d). The key is
// supplied by the client; the receiver does not
// re-derive it.
func (h *Handler) PresignGet(w http.ResponseWriter, r *http.Request) {
	jobName := r.PathValue("id")
	if !h.checkJobToken(r, jobName) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if !h.artifactsClient.Configured() {
		http.Error(w, "artifacts not configured", http.StatusServiceUnavailable)
		return
	}
	key := r.URL.Query().Get("key")
	if key == "" {
		http.Error(w, "key required", http.StatusBadRequest)
		return
	}
	safeKey, err := safeObjectKey(key)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	ttl := time.Duration(h.cfg.RustFSGetTTLSeconds) * time.Second
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	url, err := h.artifactsClient.PresignGetDownload(r.Context(), safeKey, ttl)
	if err != nil {
		http.Error(w, "presign: "+err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"url":        url,
		"key":        safeKey,
		"expires_at": time.Now().UTC().Add(ttl).Format(time.RFC3339),
	})
}

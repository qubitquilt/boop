// BOOP-18: artifact upload + presign endpoints.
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
//                                              (BOOP-38).
//
// Key naming convention:
//
//   <tenantID>/<owner>-<name>/<jobName>/<artifactKind>/<filename>
//
// The tenantID segment is the BOOP-10 tenant slug, not
// the GitHub installation id — the admin platform views group
// artifacts by tenant and a tenant's slug is stable
// across installs. artifactKind is one of: prompt,
// response, diff, tool_invocation, telemetry, index, logs,
// summary, expert_failure (BOOP-124's parsed payload upserts
// pr_summaries; BOOP-433's expert_failure is the failure-time
// expert-failure bundle).

package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// artifactKind whitelists the artifact kinds BOOP-18 defines. The
// runner uploads the end-of-run artifact-index bundle as `telemetry`;
// `index` also remains accepted. BOOP-124 added `summary` for the
// structured summary whose parsed payload upserts pr_summaries;
// BOOP-136 added `logs` for the persisted run.jsonl; BOOP-433 added
// `expert_failure` for the failure-time expert-failure bundle the
// runner uploads from its failure paths and its SIGTERM handler.
// #1003 adds `manifest` for the freeze manifests, whose digests are
// reported through POST /api/runs/{id}/manifests.
// Anything else is rejected at handler time so a future BOOP-X adding
// another kind is a one-line edit here and a one-line edit in the runner.
var artifactKinds = map[string]bool{
	"prompt":          true,
	"response":        true,
	"diff":            true,
	"tool_invocation": true,
	"telemetry":       true,
	"index":           true,
	"logs":            true,
	"summary":         true,
	"expert_failure":  true,
	"manifest":        true,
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
// page (BOOP-38) lists them.
//
// BOOP-124: a `summary` artifact carries its parsed
// payload inline — the receiver cannot read bytes out of
// object storage, so the structured summary rides the
// index POST and lands in pr_summaries in the same
// request. The 8 KiB cap grows to 64 KiB to make room;
// the summary is the only kind that ships a payload.
type artifactsIndexRequest struct {
	Kind      string          `json:"kind"`
	Key       string          `json:"key"`
	SizeBytes int64           `json:"size_bytes"`
	SHA256    string          `json:"sha256"`
	Summary   json.RawMessage `json:"summary,omitempty"`
	// BOOP-168: the optional size of the end-of-run artifact ledger.
	// A pointer keeps zero distinct from an absent count.
	IndexEntryCount *int `json:"index_entry_count,omitempty"`
	// BOOP-372: the stage the artifact belongs to. The scope is
	// empty for a macro stage and names the macro stage for a
	// sub-stage. An artifact with no stage is a run-level artifact
	// (the diff, the summary, the run log) and links to no stage.
	Scope string `json:"scope,omitempty"`
	Stage string `json:"stage,omitempty"`
	// #1007: the retention the presign response echoed. It is optional
	// for an older runner; the receiver falls back to the resolved
	// policy (tenant extension or bucket default) and records the
	// object's retain-until in the blob-retention ledger.
	RetentionDays int `json:"retention_days,omitempty"`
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
		// pre-BOOP-10 install's keys still line up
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
	//
	// #1007: resolve (owner, repo) first so the tenant's
	// `retention.artifact_days` can extend the window. A missing run
	// returns 404 (the runner is asking us to presign for a Job the
	// receiver never created).
	run, err := h.store.GetRun(r.Context(), jobName)
	if err != nil {
		http.Error(w, "run not found", http.StatusNotFound)
		return
	}
	retention, err := h.resolveBlobRetention(r.Context(), run, req.RetentionDays)
	if err != nil {
		h.logger.Warn("artifact presign: retention policy", "run", jobName, "tenant", run.TenantID, "err", err)
		http.Error(w, "retention policy unavailable", http.StatusInternalServerError)
		return
	}
	if req.RetentionDays > 0 && req.RetentionDays != retention {
		h.logger.Info("artifact presign: retention raised to policy",
			"run", jobName, "requested", req.RetentionDays, "applied", retention)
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
// sha256 / size bytes come from the runner and are
// trusted as metadata, but the object itself is
// verified before the row is recorded: a runner that
// indexed a key the receiver's bucket view does not
// have (PUT lost, or PUT and read landing on
// different backends) used to leave an Uploaded=true
// row for bytes nobody can read, which surfaced
// weeks later as a lying LOGS badge and a 404 on the
// raw route. Now a definitive miss records no row
// and answers 502, and a failed verification lookup
// answers 503 — both fail closed and retryable: the
// PUT bytes are already stored, so the runner's
// index retry re-verifies the same key. Verification
// is skipped only when no artifact client is
// configured, a state in which presign already 503s,
// so no legitimate index can arrive.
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
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil {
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
	// #1007: bind the key to this run's tenant/owner/repo/job prefix. A
	// job token authorizes its own run, not every key in the bucket.
	run, err := h.store.GetRun(r.Context(), jobName)
	if err != nil {
		http.Error(w, "run not found", http.StatusNotFound)
		return
	}
	if !artifactKeyBelongsToRun(key, run, jobName) {
		http.Error(w, "key does not belong to this run", http.StatusForbidden)
		return
	}
	// Verify-after-upload (see the handler doc): never record
	// Uploaded=true for an object this bucket view cannot see.
	exists, verified, err := h.verifyUploadedObject(
		r.Context(),
		key,
		jobName,
		"artifact index verify",
		"artifact index object missing after upload",
		"kind", req.Kind,
	)
	switch {
	case err != nil:
		http.Error(w, "artifact verification unavailable", http.StatusServiceUnavailable)
		return
	case verified && !exists:
		http.Error(w, "artifact object not found after upload", http.StatusBadGateway)
		return
	}
	retention, err := h.resolveBlobRetention(r.Context(), run, req.RetentionDays)
	if err != nil {
		h.logger.Warn("artifact index: retention policy", "run", jobName, "tenant", run.TenantID, "err", err)
		http.Error(w, "retention policy unavailable", http.StatusInternalServerError)
		return
	}
	retainUntil := time.Now().UTC().AddDate(0, 0, retention)
	// BOOP-372 + BOOP-413: the artifact row and the link to the stage
	// that produced it land in one transaction, so a stage's artifacts
	// can never read back as empty because the link write failed on
	// its own. The scope and stage ride the artifact struct itself —
	// the link is read from the same struct as the row, so the link's
	// key cannot disagree with the row it links.
	if err := h.store.RecordArtifactForStage(r.Context(), store.Artifact{
		RunID:       jobName,
		Kind:        req.Kind,
		S3Key:       key,
		SizeBytes:   req.SizeBytes,
		SHA256:      req.SHA256,
		Uploaded:    true,
		Scope:       req.Scope,
		Stage:       req.Stage,
		TenantID:    run.TenantID,
		RetainUntil: retainUntil,
	}); err != nil {
		http.Error(w, "record: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if req.IndexEntryCount != nil {
		h.logger.Info("artifact index: ledger recorded", "run", jobName, "index_entry_count", *req.IndexEntryCount)
	}
	// BOOP-124: a summary artifact persists its parsed payload
	// into pr_summaries in the same request. Best-effort: the
	// artifact row is the source of truth and already recorded;
	// an unparsable payload or a store failure degrades to a log
	// line, never to a 5xx that would make the runner retry an
	// upload that fully succeeded.
	if req.Kind == "summary" && len(req.Summary) > 0 {
		if err := h.persistPRSummary(r.Context(), jobName, key, req.Summary); err != nil {
			h.logger.Warn("artifact index: pr summary persist", "run", jobName, "err", err)
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// verifyUploadedObject stats key in the configured artifact bucket and
// logs structured warn fields (run, extraAttrs..., key, bucket, plus err
// on failure) when verification fails or the object is definitively absent.
// It returns (exists, verified, err): verified is false only when no
// artifact client is configured (verification skipped), so callers can
// distinguish "not checked" from "bucket confirmed present". Callers keep
// their own HTTP status mapping (IndexArtifact: 503/502;
// AdminRunLogs: mint-anyway/404).
func (h *Handler) verifyUploadedObject(ctx context.Context, key, runID, errMsg, missingMsg string, extraAttrs ...any) (exists, verified bool, err error) {
	if h.artifactsClient == nil || !h.artifactsClient.Configured() {
		return true, false, nil
	}
	_, exists, err = h.artifactsClient.Stat(ctx, key)
	if err == nil && exists {
		return true, true, nil
	}
	args := make([]any, 0, 6+len(extraAttrs))
	args = append(args, "run", runID)
	args = append(args, extraAttrs...)
	args = append(args, "key", key, "bucket", h.artifactsClient.Bucket())
	if err != nil {
		h.logger.Warn(errMsg, append(args, "err", err)...)
		return false, true, err
	}
	h.logger.Warn(missingMsg, args...)
	return false, true, nil
}

// persistPRSummary parses the runner's structured summary
// payload and upserts the pr_summaries row for the run's PR.
// The payload is the runner's SummaryArtifact shape (BOOP-124):
// verdict, classification, narrative, lenses, findings by
// severity, files touched, coverage gaps, failed experts.
func (h *Handler) persistPRSummary(ctx context.Context, runID, s3Key string, raw json.RawMessage) error {
	var payload struct {
		HeadSHA        string `json:"head_sha"`
		Verdict        string `json:"verdict"`
		Classification *struct {
			Type       string `json:"type"`
			Confidence string `json:"confidence"`
			// Degraded rides the round-trip (BOOP-456): a carried
			// classification that the classifier marked degraded
			// must come back degraded, or the next run's
			// classifierDegraded flag reads healthy off a lost
			// signal. Pointer + omitempty keep absence absent.
			Degraded *bool `json:"degraded,omitempty"`
		} `json:"classification"`
		Narrative          string           `json:"narrative"`
		Lenses             *json.RawMessage `json:"lenses"`
		FindingsBySeverity *json.RawMessage `json:"findings_by_severity"`
		FilesTouched       *json.RawMessage `json:"files_touched"`
		CoverageGaps       *json.RawMessage `json:"coverage_gaps"`
		FailedExperts      *json.RawMessage `json:"failed_experts"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return err
	}
	run, err := h.store.GetRun(ctx, runID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			return nil // nothing to anchor the summary to
		}
		return err
	}
	su := store.PRSummary{
		RunID:     runID,
		TenantID:  run.TenantID,
		Owner:     run.Owner,
		Repo:      run.Repo,
		PRNumber:  run.PRNumber,
		HeadSHA:   payload.HeadSHA,
		Verdict:   payload.Verdict,
		Narrative: payload.Narrative,
		S3Key:     s3Key,
	}
	if payload.Classification != nil {
		// classification is one object; store it as its own JSON
		// so the column keeps the structured shape. RawMessage, not
		// string: the field marshals back out as an object when
		// PriorSummaryGet serves it, not as a double-encoded string.
		b, _ := json.Marshal(payload.Classification)
		su.Classification = b
	}
	if b := rawJSON(payload.Lenses); b != "" {
		su.Lenses = b
	}
	if b := rawJSON(payload.FindingsBySeverity); b != "" {
		su.FindingsBySeverity = b
	}
	if b := rawJSON(payload.FilesTouched); b != "" {
		su.FilesTouched = b
	}
	if b := rawJSON(payload.CoverageGaps); b != "" {
		su.CoverageGaps = b
	}
	if b := rawJSON(payload.FailedExperts); b != "" {
		su.FailedExperts = b
	}
	_, err = h.store.UpsertPRSummary(ctx, su)
	return err
}

// rawJSON dereferences an optional raw JSON field; nil and empty
// stay "" (the store maps "" to NULL).
func rawJSON(r *json.RawMessage) string {
	if r == nil || len(*r) == 0 {
		return ""
	}
	return string(*r)
}

// priorSummaryResponse is the body of GET
// /api/runs/{id}/prior_summary. Summary is null when the PR has
// no summary row yet (first review) — the runner proceeds
// without prior context.
type priorSummaryResponse struct {
	Summary *store.PRSummary `json:"summary"`
}

// PriorSummaryGet serves GET /api/runs/{id}/prior_summary
// (BOOP-124): the latest pr_summaries row for the run's PR,
// excluding the run itself, as the narrate stage's prior
// context — the production replacement for the local
// prMetaDir narrative loop.
func (h *Handler) PriorSummaryGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "store disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	if !h.checkJobToken(r, id) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	su, err := h.store.LatestPRSummaryForRun(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownPRSummary) {
			writeJSON(w, http.StatusOK, priorSummaryResponse{Summary: nil})
			return
		}
		h.logger.Warn("prior summary", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, priorSummaryResponse{Summary: &su})
}

// PresignGet mints a presigned GET URL for the
// run-detail page in the web UIs (BOOP-38). The key is
// supplied by the client; #1007 verifies it sits under
// this run's tenant/owner/repo/job prefix before signing,
// so a job token cannot mint a URL for another tenant's
// object.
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
	if h.store == nil {
		http.Error(w, "store disabled", http.StatusServiceUnavailable)
		return
	}
	run, err := h.store.GetRun(r.Context(), jobName)
	if err != nil {
		http.Error(w, "run not found", http.StatusNotFound)
		return
	}
	if !artifactKeyBelongsToRun(safeKey, run, jobName) {
		http.Error(w, "key does not belong to this run", http.StatusForbidden)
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

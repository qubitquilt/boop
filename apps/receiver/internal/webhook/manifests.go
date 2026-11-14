// #1003: the freeze manifests and the per-call ledger endpoints.
//
// Three job-token routes, all scoped to the run id in the path:
//
//   POST /api/runs/{id}/manifests   — record one canonical manifest and
//                                     its read-back verification result.
//   POST /api/runs/{id}/model-calls — append (upsert) a model-call ledger
//                                     entry with explicit missing-byte
//                                     status for the request and response.
//   POST /api/runs/{id}/tool-calls  — append (upsert) a tool-call ledger
//                                     entry with explicit missing-byte
//                                     status for the output.
//
// The runner uploads the manifest blob through the existing artifact
// presign + PUT path (kind "manifest") and then reports the digest and the
// result of reading the object back. The receiver stores the digest
// whether or not the read-back succeeded; a missing or mismatched blob is
// a successful ledger write carrying blob_missing = true, never a silent
// success.

package webhook

import (
	"encoding/json"
	"net/http"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// runManifestRequest is the body of POST /api/runs/{id}/manifests.
type runManifestRequest struct {
	Kind       string `json:"kind"`   // input | configuration
	Digest     string `json:"digest"` // SHA-256 of the canonical manifest JSON
	Key        string `json:"key"`    // object key, empty when the upload failed
	SizeBytes  int64  `json:"size_bytes"`
	InputCount int64  `json:"input_count"`
	Verified   bool   `json:"verified"`
	Missing    bool   `json:"missing"`
}

// RecordRunManifest handles POST /api/runs/{id}/manifests.
func (h *Handler) RecordRunManifest(w http.ResponseWriter, r *http.Request) {
	jobName := r.PathValue("id")
	if !h.checkJobToken(r, jobName) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if h.store == nil {
		http.Error(w, "store disabled", http.StatusServiceUnavailable)
		return
	}
	var req runManifestRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&req); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if req.Kind != "input" && req.Kind != "configuration" {
		http.Error(w, "kind must be input or configuration", http.StatusBadRequest)
		return
	}
	if !isHexDigest(req.Digest) {
		http.Error(w, "digest must be 64 lowercase hex characters", http.StatusBadRequest)
		return
	}
	key := ""
	if req.Key != "" {
		safe, err := safeObjectKey(req.Key)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		key = safe
	}
	if err := h.store.RecordRunManifest(r.Context(), store.RunManifest{
		RunID:        jobName,
		Kind:         req.Kind,
		Digest:       req.Digest,
		S3Key:        key,
		SizeBytes:    req.SizeBytes,
		InputCount:   req.InputCount,
		BlobVerified: req.Verified,
		BlobMissing:  req.Missing || !req.Verified,
	}); err != nil {
		http.Error(w, "record: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if req.Missing || !req.Verified {
		h.logger.Error("run manifest: blob not verified", "run", jobName,
			"kind", req.Kind, "digest", req.Digest, "key", key)
	}
	w.WriteHeader(http.StatusNoContent)
}

// modelCallRequest is the body of POST /api/runs/{id}/model-calls.
type modelCallRequest struct {
	CallID           string   `json:"call_id"`
	Stage            string   `json:"stage"`
	Scope            string   `json:"scope"`
	Model            string   `json:"model"`
	RequestFilename  string   `json:"request_filename"`
	ResponseFilename string   `json:"response_filename"`
	RequestSHA256    string   `json:"request_sha256"`
	ResponseSHA256   string   `json:"response_sha256"`
	RequestMissing   bool     `json:"request_missing"`
	ResponseMissing  bool     `json:"response_missing"`
	InputTokens      *int64   `json:"input_tokens,omitempty"`
	OutputTokens     *int64   `json:"output_tokens,omitempty"`
	CostUSD          *float64 `json:"cost_usd,omitempty"`
}

// RecordModelCall handles POST /api/runs/{id}/model-calls.
func (h *Handler) RecordModelCall(w http.ResponseWriter, r *http.Request) {
	jobName := r.PathValue("id")
	if !h.checkJobToken(r, jobName) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if h.store == nil {
		http.Error(w, "store disabled", http.StatusServiceUnavailable)
		return
	}
	var req modelCallRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if req.CallID == "" || req.Stage == "" {
		http.Error(w, "call_id and stage are required", http.StatusBadRequest)
		return
	}
	if !isHexDigest(req.RequestSHA256) || !isHexDigest(req.ResponseSHA256) {
		http.Error(w, "request_sha256 and response_sha256 must be 64 lowercase hex characters", http.StatusBadRequest)
		return
	}
	if err := h.store.RecordModelCall(r.Context(), store.ModelCall{
		RunID:            jobName,
		CallID:           req.CallID,
		Stage:            req.Stage,
		Scope:            req.Scope,
		Model:            req.Model,
		RequestFilename:  req.RequestFilename,
		ResponseFilename: req.ResponseFilename,
		RequestSHA256:    req.RequestSHA256,
		ResponseSHA256:   req.ResponseSHA256,
		RequestMissing:   req.RequestMissing,
		ResponseMissing:  req.ResponseMissing,
		InputTokens:      req.InputTokens,
		OutputTokens:     req.OutputTokens,
		CostUSD:          req.CostUSD,
	}); err != nil {
		http.Error(w, "record: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if req.RequestMissing || req.ResponseMissing {
		h.logger.Error("model call: bytes missing", "run", jobName, "call", req.CallID,
			"stage", req.Stage, "request_missing", req.RequestMissing,
			"response_missing", req.ResponseMissing)
	}
	w.WriteHeader(http.StatusNoContent)
}

// toolCallRequest is the body of POST /api/runs/{id}/tool-calls.
type toolCallRequest struct {
	CallID         string `json:"call_id"`
	Stage          string `json:"stage"`
	Scope          string `json:"scope"`
	Tool           string `json:"tool"`
	OutputFilename string `json:"output_filename"`
	ArgsSHA256     string `json:"args_sha256"`
	OutputSHA256   string `json:"output_sha256"`
	MissingBytes   bool   `json:"missing_bytes"`
	ExitCode       *int64 `json:"exit_code,omitempty"`
}

// RecordToolCall handles POST /api/runs/{id}/tool-calls.
func (h *Handler) RecordToolCall(w http.ResponseWriter, r *http.Request) {
	jobName := r.PathValue("id")
	if !h.checkJobToken(r, jobName) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if h.store == nil {
		http.Error(w, "store disabled", http.StatusServiceUnavailable)
		return
	}
	var req toolCallRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if req.CallID == "" || req.Stage == "" || req.Tool == "" {
		http.Error(w, "call_id, stage, and tool are required", http.StatusBadRequest)
		return
	}
	if !isHexDigest(req.ArgsSHA256) || !isHexDigest(req.OutputSHA256) {
		http.Error(w, "args_sha256 and output_sha256 must be 64 lowercase hex characters", http.StatusBadRequest)
		return
	}
	if err := h.store.RecordToolCall(r.Context(), store.ToolCall{
		RunID:          jobName,
		CallID:         req.CallID,
		Stage:          req.Stage,
		Scope:          req.Scope,
		Tool:           req.Tool,
		OutputFilename: req.OutputFilename,
		ArgsSHA256:     req.ArgsSHA256,
		OutputSHA256:   req.OutputSHA256,
		MissingBytes:   req.MissingBytes,
		ExitCode:       req.ExitCode,
	}); err != nil {
		http.Error(w, "record: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if req.MissingBytes {
		h.logger.Error("tool call: bytes missing", "run", jobName, "call", req.CallID,
			"stage", req.Stage, "tool", req.Tool)
	}
	w.WriteHeader(http.StatusNoContent)
}

// isHexDigest reports whether s is a lowercase 64-character hex digest.
func isHexDigest(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

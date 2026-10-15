package webhook

// Repo-learnings persistence (BOOP-299).
//
// The runner's learnings read and write. The document is
// repo-scoped and outlives every PR, so the handler derives the
// (tenant, owner, repo) key from the run row in the URL rather than
// taking it from the body: the runner has no tenant id to send,
// and the job token already proves which run is speaking.
//
// Like every other runner endpoint these are gated on
// X-BOOP-Runner-Token, not on the session/admin RBAC chain — the
// runner has no session. A GET that finds no document 404s, which
// the runner reads as "seed an empty one"; the store's missing-row
// sentinel is never surfaced as a 500 because "not yet" is the
// normal state of a repo on its first review.

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// repoLearningsMaxBytes caps the POST body. The runner already
// truncates the document to a line boundary before writing it; this
// is the receiver's independent ceiling so a caller cannot fill the
// row with an unbounded blob.
const repoLearningsMaxBytes = 1 << 20

type repoLearningsRequest struct {
	Body string `json:"body"`
	// BaseRevision is the revision the runner read. Zero means the
	// document did not exist yet, which is also a valid write: the
	// insert path has nothing to conflict with.
	BaseRevision int64 `json:"base_revision"`
}

// learningsScope is the repo document one run addresses, resolved
// from the run row rather than the request body.
//
// Named fields, not a positional [3]string: every consumer would
// otherwise decode the key by index, and swapping owner and repo
// would compile while writing one repository's document under
// another's key.
type learningsScope struct {
	RunID    string
	TenantID string
	Owner    string
	Repo     string
}

// resolveLearningsScope reads the run named in the URL and returns
// the scope it addresses.
//
// The error is returned as-is rather than collapsed into a bool: a
// TRANSIENT store failure and an unknown run are different answers,
// and only one of them is a 404. Folding both into "not found" told
// the runner that a run it cannot currently read does not exist, while
// the very next store call on the same request would have answered
// 500 for the same fault.
func (h *Handler) resolveLearningsScope(r *http.Request) (learningsScope, error) {
	id := r.PathValue("id")
	if id == "" {
		return learningsScope{}, store.ErrUnknownRun
	}
	run, err := h.store.GetRun(r.Context(), id)
	if err != nil {
		// store.ErrUnknownRun passes through: the run is not visible
		// yet and the runner retries on its next stage.
		return learningsScope{}, err
	}
	return learningsScope{
		RunID:    id,
		TenantID: run.TenantID,
		Owner:    run.Owner,
		Repo:     run.Repo,
	}, nil
}

// resolveLearningsScopeOr500 maps that error onto the wire: an unknown
// run is a 404, anything else is a 500. Returns false when it has
// already written the response.
func (h *Handler) resolveLearningsScopeOr500(w http.ResponseWriter, r *http.Request) (learningsScope, bool) {
	scope, err := h.resolveLearningsScope(r)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			// The runner's normal "not yet" answer; it retries on its
			// next stage rather than treating this as a defect.
			http.Error(w, "run not found", http.StatusNotFound)
			return learningsScope{}, false
		}
		h.logger.Warn("repo learnings: get run", "run", r.PathValue("id"), "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return learningsScope{}, false
	}
	return scope, true
}

// RepoLearningsGet handles GET /api/runs/:id/learnings — the
// runner's read adapter.
func (h *Handler) RepoLearningsGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	// BOOP-213: the HMAC anchors on the URL :id, so a token minted for Job A
	// cannot read Job B's document.
	if !h.checkJobToken(r, r.PathValue("id")) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	scope, ok := h.resolveLearningsScopeOr500(w, r)
	if !ok {
		return
	}
	if scope.TenantID == "" {
		// Mirror the POST's check. An unscoped run cannot address a
		// document under any tenant, so answering the "no document
		// yet" 404 told the runner this was a healthy first review and
		// it learned otherwise only at write time — the same run
		// getting two different answers depending on the method.
		http.Error(w, "run has no tenant scope", http.StatusBadRequest)
		return
	}
	doc, err := h.store.GetRepoLearnings(r.Context(), scope.TenantID, scope.Owner, scope.Repo)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRepoLearnings) {
			http.Error(w, "no learnings document yet", http.StatusNotFound)
			return
		}
		h.logger.Warn("get repo learnings", "repo", scope.Owner+"/"+scope.Repo, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// An explicit wire type, not the store struct. The runner reads
	// exactly body + revision; naming them here means a store field
	// rename cannot silently change the response the runner parses,
	// and the receiver side of the contract is visible at the edge.
	writeJSON(w, http.StatusOK, repoLearningsWire{
		Body:       doc.Body,
		Revision:   doc.Revision,
		UpdatedAt:  doc.UpdatedAt,
		UpdatedRun: doc.UpdatedRunID,
	})
}

// repoLearningsWire is the GET response body. Deliberately its own
// type: the store struct is a persistence shape and this is a wire
// shape, and they are allowed to diverge.
type repoLearningsWire struct {
	Body       string    `json:"body"`
	Revision   int64     `json:"revision"`
	UpdatedAt  time.Time `json:"updated_at"`
	UpdatedRun string    `json:"updated_run_id"`
}

// RepoLearningsPost handles POST /api/runs/:id/learnings — the
// reflection turn's write. The runner skips it when the document is
// byte-identical, so a 204 here means the curation changed.
func (h *Handler) RepoLearningsPost(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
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
	var body repoLearningsRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, repoLearningsMaxBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil {
		// An oversize body is not malformed JSON, and answering
		// "bad json" sends the caller looking at the wrong thing.
		// The runner truncates at a line boundary long before this
		// ceiling, so a body that reaches it is a caller bug — say
		// so, and say how big it may be.
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			http.Error(w, "learnings document too large", http.StatusRequestEntityTooLarge)
			return
		}
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	scope, ok := h.resolveLearningsScopeOr500(w, r)
	if !ok {
		return
	}
	if scope.TenantID == "" {
		// A run predating tenant scoping cannot address a repo
		// document; failing loudly beats writing one tenant's
		// knowledge into another tenant's key.
		http.Error(w, "run has no tenant scope", http.StatusBadRequest)
		return
	}
	if body.BaseRevision < 0 {
		http.Error(w, "base_revision must not be negative", http.StatusBadRequest)
		return
	}
	saved, err := h.store.UpsertRepoLearnings(r.Context(), store.RepoLearnings{
		TenantID:     scope.TenantID,
		Owner:        scope.Owner,
		Repo:         scope.Repo,
		Body:         body.Body,
		Revision:     body.BaseRevision,
		UpdatedRunID: scope.RunID,
	})
	if err != nil {
		if errors.Is(err, store.ErrStaleLearnings) {
			// Another run on this repo curated first. Its document
			// stands; ours was derived from a body that no longer
			// exists. 409, not 500 — retrying would not help.
			h.logger.Info("repo learnings: revision conflict, keeping stored document",
				"repo", scope.Owner+"/"+scope.Repo, "run", scope.RunID)
			http.Error(w, "learnings document was updated by another run", http.StatusConflict)
			return
		}
		h.logger.Warn("upsert repo learnings", "repo", scope.Owner+"/"+scope.Repo, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	h.logger.Info("repo learnings written",
		"repo", scope.Owner+"/"+scope.Repo, "run", scope.RunID,
		"revision", saved.Revision, "bytes", len(saved.Body))
	w.WriteHeader(http.StatusNoContent)
}

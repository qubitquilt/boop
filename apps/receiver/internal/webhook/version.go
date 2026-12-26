package webhook

// GET /api/version: the receiver's own build stamp (per-surface
// versioning). Unauthenticated by design — like GET /health, it
// answers with no session cookie, so the consoles can read it
// same-origin through the /api/* proxy rewrites before (or
// without ever) signing in. It reads no store: the stamp was
// fixed at build time (main.go's version/commit vars, set via
// -ldflags) and plumbed in through Config.
//
// The receiver reports only its own surface version. The runner,
// CLI, and web surfaces stamp their own; no surface speaks for
// another — a console footer composes the set from each
// surface's own answer.

import "net/http"

// VersionResponse is the body of GET /api/version.
type VersionResponse struct {
	Version string `json:"version"`
	Commit  string `json:"commit"`
}

// versionInfo resolves the build stamp carried by Config. Empty
// fields (hand-built handlers in tests) fall back to the same
// defaults main.go's stamped vars carry, so every body that
// includes the stamp always has both strings.
func (h *Handler) versionInfo() (version, commit string) {
	version = h.cfg.Version
	if version == "" {
		version = "dev"
	}
	commit = h.cfg.Commit
	if commit == "" {
		commit = "unknown"
	}
	return version, commit
}

// Version serves GET /api/version.
func (h *Handler) Version(w http.ResponseWriter, r *http.Request) {
	version, commit := h.versionInfo()
	writeJSON(w, http.StatusOK, VersionResponse{Version: version, Commit: commit})
}

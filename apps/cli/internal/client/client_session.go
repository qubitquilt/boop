// Session-aware client surface (BOOP-46).
//
// client_session.go holds the methods the CLI's tenant
// commands call and the auth flow that bootstraps them.
// Everything here authenticates with `Cookie: boop_session=
// <jwt>` — the same gate the web UIs use — and NOT with the
// legacy runner token, and NOT with an X-Tenant-Id header:
// the spec carries the tenant in every path (the correction
// BOOP-37 made for the web client applies here verbatim).

package client

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"

	"github.com/michaelruelas/boop-cli/internal/api"
)

// ErrNoSession marks a session-requiring command that ran
// without a stored session. The command layer turns it into
// the `boop auth login` usage line instead of a raw 401.
type ErrNoSession struct{}

func (ErrNoSession) Error() string {
	return "boop: not logged in (run `boop auth login <tenant>`)"
}

// WithSession returns a copy of the client that sends the
// session JWT as the boop_session cookie. refresh, when
// non-nil, is the auto-refresh callback fired once on a 401
// before the request is retried (BOOP-46).
func (c *Client) WithSession(jwt string, refresh func(ctx context.Context) (string, error)) *Client {
	cc := *c
	cc.sessionJWT = jwt
	cc.refresh = refresh
	return &cc
}

// doSession runs a session-authenticated request. On a 401
// it attempts the refresh callback exactly once and replays
// the request with the fresh JWT — the refresh-on-use
// behaviour the browser gets from the middleware, adapted
// for a cookie-less CLI. A 401 after the replay surfaces to
// the caller (the command layer prints the login hint).
func (c *Client) doSession(ctx context.Context, method, path string, body io.Reader, out any) error {
	if c.sessionJWT == "" {
		return ErrNoSession{}
	}
	resp, err := c.authenticatedDo(ctx, method, path, body, c.sessionJWT)
	if err != nil {
		return err
	}
	if resp.StatusCode == http.StatusUnauthorized && c.refresh != nil {
		resp.Body.Close()
		fresh, rerr := c.refresh(ctx)
		if rerr != nil {
			return &ErrAPI{StatusCode: 401, Body: "session expired and refresh failed: " + rerr.Error()}
		}
		c.sessionJWT = fresh
		resp, err = c.authenticatedDo(ctx, method, path, body, fresh)
		if err != nil {
			return err
		}
	}
	if resp.StatusCode >= 300 {
		return handleErr(resp)
	}
	if out == nil {
		resp.Body.Close()
		return nil
	}
	defer resp.Body.Close()
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		return fmt.Errorf("boop: decode %s %s: %w", method, path, err)
	}
	return nil
}

// authenticatedDo is do() with the session cookie attached.
// It bypasses do() because do() retries 5xx without knowing
// about replaying request bodies after a refresh; the
// session surface's GET-heavy shape makes the simple
// retry-free path correct and easier to reason about.
func (c *Client) authenticatedDo(ctx context.Context, method, path string, body io.Reader, jwt string) (*http.Response, error) {
	// Buffer the body so a refresh-replay can re-send it.
	var buf []byte
	if body != nil {
		b, err := io.ReadAll(body)
		if err != nil {
			return nil, err
		}
		buf = b
	}
	u := c.baseURL + path
	req, err := http.NewRequestWithContext(ctx, method, u, bytes.NewReader(buf))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if len(buf) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	// The cookie header is the entire auth surface: the
	// receiver's RequireSession middleware reads
	// boop_session exactly like a browser's.
	req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: jwt})
	return c.http.Do(req)
}

// SessionCookieName matches the receiver's boop_session
// cookie (BOOP-24).
const SessionCookieName = "boop_session"

// --- auth flow (BOOP-46) ---

// CLIExchange trades the loopback exchange code for a
// session. Unauthenticated by design (the code is the
// bearer secret, single-use, 2 minute TTL).
func (c *Client) CLIExchange(ctx context.Context, slug, code, state string) (*api.CLICallbackResponse, error) {
	body, _ := json.Marshal(api.CLICallbackRequest{Code: code, State: state})
	var out api.CLICallbackResponse
	if err := c.decodeJSON(ctx, http.MethodPost, "/auth/tenant/"+url.PathEscape(slug)+"/cli-callback", bytes.NewReader(body), &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// RefreshSession re-issues the session JWT via
// POST /auth/tenant/<slug>/refresh. The current JWT rides
// as the cookie; the response carries the fresh one.
func (c *Client) RefreshSession(ctx context.Context, slug, jwt string) (*api.CLICallbackResponse, error) {
	var out api.CLICallbackResponse
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		c.baseURL+"/auth/tenant/"+url.PathEscape(slug)+"/refresh", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: jwt})
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if err := handleErr(resp); err != nil {
		return nil, err
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("boop: decode refresh: %w", err)
	}
	return &out, nil
}

// --- /api/me (BOOP-31) ---

// MeTenants lists the user's live memberships. The CLI's
// `boop tenant list` renders this directly.
func (c *Client) MeTenants(ctx context.Context) (*api.MeTenantsResponse, error) {
	var out api.MeTenantsResponse
	if err := c.doSession(ctx, http.MethodGet, "/api/me/tenants", nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// --- tenant-scoped surface (BOOP-46) ---

// TenantRunOpts mirrors the spec's query params on
// GET /api/tenants/{id}/runs. Empty strings are omitted.
type TenantRunOpts struct {
	Owner       string
	Repo        string
	Status      string
	Mine        bool
	TriggeredBy bool
	From        string
	To          string
	Cursor      string
	Limit       int
}

func (o TenantRunOpts) query() url.Values {
	q := url.Values{}
	set := func(k, v string) {
		if v != "" {
			q.Set(k, v)
		}
	}
	set("owner", o.Owner)
	set("repo", o.Repo)
	set("status", o.Status)
	set("from", o.From)
	set("to", o.To)
	set("cursor", o.Cursor)
	if o.Mine {
		q.Set("mine", "true")
	}
	if o.TriggeredBy {
		q.Set("triggered_by", "true")
	}
	if o.Limit > 0 {
		q.Set("limit", fmt.Sprintf("%d", o.Limit))
	}
	return q
}

// ListTenantRuns proxies GET /api/tenants/{id}/runs.
func (c *Client) ListTenantRuns(ctx context.Context, tenantID string, o TenantRunOpts) (*api.TenantRunsResponse, error) {
	path := "/api/tenants/" + url.PathEscape(tenantID) + "/runs"
	if q := o.query(); len(q) > 0 {
		path += "?" + q.Encode()
	}
	var out api.TenantRunsResponse
	if err := c.doSession(ctx, http.MethodGet, path, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// GetTenantRun fetches one run (+telemetry projection)
// through the tenant surface (the spec's getTenantRun →
// TenantRun schema).
func (c *Client) GetTenantRun(ctx context.Context, tenantID, runID string) (*api.TenantRun, error) {
	var out api.TenantRun
	path := "/api/tenants/" + url.PathEscape(tenantID) + "/runs/" + url.PathEscape(runID)
	if err := c.doSession(ctx, http.MethodGet, path, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// TenantPROpts mirrors the spec's query params on
// GET /api/tenants/{id}/prs.
type TenantPROpts struct {
	Repo   string
	Status string
	Limit  int
}

// ListTenantPRs proxies GET /api/tenants/{id}/prs.
func (c *Client) ListTenantPRs(ctx context.Context, tenantID string, o TenantPROpts) (*api.PRsResponse, error) {
	q := url.Values{}
	if o.Repo != "" {
		q.Set("repo", o.Repo)
	}
	if o.Status != "" {
		q.Set("status", o.Status)
	}
	if o.Limit > 0 {
		q.Set("limit", fmt.Sprintf("%d", o.Limit))
	}
	path := "/api/tenants/" + url.PathEscape(tenantID) + "/prs"
	if len(q) > 0 {
		path += "?" + q.Encode()
	}
	var out api.PRsResponse
	if err := c.doSession(ctx, http.MethodGet, path, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// TriggerReview posts the on-demand review trigger. The
// receiver answers 202 with the new run id; the CLI follows
// up with `boop runs get`.
func (c *Client) TriggerReview(ctx context.Context, tenantID, owner, repo string, number int) (*api.OnDemandReviewResponse, error) {
	path := fmt.Sprintf("/api/tenants/%s/prs/%s/%s/%d/review",
		url.PathEscape(tenantID), url.PathEscape(owner), url.PathEscape(repo), number)
	var out api.OnDemandReviewResponse
	if err := c.doSession(ctx, http.MethodPost, path, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// FeedbackRating / FeedbackCategory pin the feedback body's
// domains the spec defines; the command layer validates the
// flags against them before calling.
type FeedbackCategory = string

// PostFeedback records review feedback.
func (c *Client) PostFeedback(ctx context.Context, tenantID, runID string, req api.FeedbackRequest) (*api.ReviewFeedback, error) {
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	path := "/api/tenants/" + url.PathEscape(tenantID) + "/runs/" + url.PathEscape(runID) + "/feedback"
	var out api.ReviewFeedback
	if err := c.doSession(ctx, http.MethodPost, path, bytes.NewReader(body), &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// tenantConfigPatchPath builds the config-field PATCH URL
// the admin-only mirror command uses (BOOP-46's refusal
// path keeps the receiver's RBAC authoritative).
func tenantConfigPatchPath(tenantID, field string) string {
	return "/api/tenants/" + url.PathEscape(tenantID) + "/config/" + url.PathEscape(field)
}

// GetTenantRunFixPrompt fetches the run-scope agent fix
// prompt (BOOP-481): one review's findings rendered as the
// instructional prompt a coding agent works from. include ""
// means the receiver's default (actionable).
func (c *Client) GetTenantRunFixPrompt(ctx context.Context, tenantID, runID, include string) (*api.TenantRunFixPromptResponse, error) {
	path := "/api/tenants/" + url.PathEscape(tenantID) + "/runs/" + url.PathEscape(runID) + "/fix-prompt"
	if include != "" {
		path += "?include=" + url.QueryEscape(include)
	}
	var out api.TenantRunFixPromptResponse
	if err := c.doSession(ctx, http.MethodGet, path, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// GetTenantPRFixPrompt fetches the PR-scope agent fix prompt
// (BOOP-481): the PR's findings across every review, from
// pr_findings. state / severity "" mean the receiver's
// defaults (open / every severity).
func (c *Client) GetTenantPRFixPrompt(ctx context.Context, tenantID, owner, repo string, number int, state, severity string) (*api.TenantPRFixPromptResponse, error) {
	q := url.Values{}
	if state != "" {
		q.Set("state", state)
	}
	if severity != "" {
		q.Set("severity", severity)
	}
	path := fmt.Sprintf("/api/tenants/%s/prs/%s/%s/%d/fix-prompt",
		url.PathEscape(tenantID), url.PathEscape(owner), url.PathEscape(repo), number)
	if len(q) > 0 {
		path += "?" + q.Encode()
	}
	var out api.TenantPRFixPromptResponse
	if err := c.doSession(ctx, http.MethodGet, path, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// PostLogout revokes the session jti via POST /auth/logout
// (BOOP-24) with the session attached as the cookie. The
// route is unauthenticated by design; an already-dead
// session answers 400 and callers treat any error as
// non-fatal (the local clear is the user-visible guarantee).
func (c *Client) PostLogout(ctx context.Context, jwt string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/auth/logout", nil)
	if err != nil {
		return err
	}
	req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: jwt})
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	return nil
}

// PatchTenantConfigField merge-patches one tenant config
// field (BOOP-30; tenant admin). doc is the raw JSON
// document for the field — the CLI passes through whatever
// the operator supplied (`boop tenant config set <field>
// <json-value>`), and the receiver's 422 {field, message}
// carries the validation. Server RBAC stays the source of
// truth; the CLI's role gate (289h) is a UX pre-check.
func (c *Client) PatchTenantConfigField(ctx context.Context, tenantID, field string, doc []byte, out any) error {
	return c.doSession(ctx, http.MethodPatch,
		"/api/tenants/"+url.PathEscape(tenantID)+"/config/"+url.PathEscape(field),
		bytes.NewReader(doc), out)
}

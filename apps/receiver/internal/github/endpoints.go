package github

// Where the receiver sends GitHub traffic.
//
// Before this file the receiver had four unrelated answers to
// "which host?" scattered across the codebase: two package-level
// URL vars in manager.go that tests mutated, an *http.Client that
// tests swapped, hardcoded api.github.com inside the go-github
// call sites, and four URL fields on the auth package's OAuth
// client. Each was added by whoever needed it that day, and none
// of them composed — a test could point the App endpoints at a
// stub while the go-github calls still went to the real
// internet.
//
// Endpoints is the single answer. It is resolved once at boot
// (from BOOP_GITHUB_BASE_URL, unset meaning real GitHub), carried
// on the Manager and the auth Config, and never re-read from the
// environment inside a handler. Tests construct one against an
// httptest server's URL instead of mutating package globals, which
// also makes them safe to run in parallel.
//
// It is deliberately NOT a mock-GitHub switch. The endpoints say
// where traffic goes; they say nothing about whether the answer is
// correct. Authz (the OAuth redirect_uri match, the org-membership
// admission rule) stays the receiver's own logic, so a fake host
// can never stand in for the checks that matter.

import (
	"fmt"
	"net/url"
	"strings"
)

// DefaultBase is the public GitHub API host. The zero Endpoints
// (Base == "") resolves to it, so a caller that never calls
// FromBase still reaches real GitHub.
const DefaultBase = "https://api.github.com"

// githubWebHost is the host serving the OAuth browser flow.
// GitHub splits API and web across two hosts, so FromBase maps
// api.github.com back to github.com rather than assuming one host
// serves both.
const githubWebHost = "github.com"

// Endpoints carries the resolved GitHub base and derives every URL
// the receiver builds from it. Zero value = real GitHub.
type Endpoints struct {
	// Base is the API base, always with a trailing slash so
	// go-github's ResolveReference composition cannot swallow the
	// first path segment. Set it through FromBase rather than
	// directly so the invariant holds.
	Base string
}

// RealGitHub is the production endpoints value.
func RealGitHub() Endpoints { return Endpoints{Base: DefaultBase + "/"} }

// FromBase builds Endpoints from a configured base URL. An empty
// string means real GitHub, which is how an unset
// BOOP_GITHUB_BASE_URL is expressed.
//
// The returned error is for the operator misconfiguring the env
// var; main.go logs it and keeps running on real GitHub rather
// than failing boot, because the webhook path must keep flowing.
func FromBase(base string) (Endpoints, error) {
	base = strings.TrimSpace(base)
	if base == "" {
		return RealGitHub(), nil
	}
	u, err := url.Parse(base)
	if err != nil {
		return Endpoints{}, fmt.Errorf("parse github base url %q: %w", base, err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return Endpoints{}, fmt.Errorf("github base url %q: want an http(s) scheme, got %q", base, u.Scheme)
	}
	if u.Host == "" {
		return Endpoints{}, fmt.Errorf("github base url %q: missing host", base)
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return Endpoints{}, fmt.Errorf("github base url %q: must not carry a query or fragment", base)
	}
	// go-github documents BaseURL as needing a trailing slash and
	// composes request paths with ResolveReference. Without one,
	// the last path segment of the base is treated as a file name
	// and dropped.
	u.Path = strings.TrimSuffix(u.Path, "/") + "/"
	return Endpoints{Base: u.String()}, nil
}

// apiBase returns the normalized API base, defaulting when
// Endpoints was built as a zero value.
func (e Endpoints) apiBase() string {
	if e.Base == "" {
		return DefaultBase + "/"
	}
	return e.Base
}

// WebBase is the origin serving the OAuth browser flow
// (/login/oauth/authorize). Real GitHub splits this onto
// github.com while the API lives on api.github.com; any other
// base (a local stub, GitHub Enterprise) serves both from one
// host, so it is used as-is.
func (e Endpoints) WebBase() string {
	base := strings.TrimSuffix(e.apiBase(), "/")
	if strings.EqualFold(stripScheme(base), "api."+githubWebHost) {
		return "https://" + githubWebHost
	}
	return base
}

// AuthorizeURL is the OAuth entry point. The browser navigates
// here; GitHub 302s back to the registered callback. This is a
// user-visible address, so it is absolute with no trailing slash.
func (e Endpoints) AuthorizeURL() string { return e.WebBase() + "/login/oauth/authorize" }

// AccessTokenURL is the code-for-token exchange. POST-only.
func (e Endpoints) AccessTokenURL() string { return e.WebBase() + "/login/oauth/access_token" }

// UserURL resolves an access token to the profile (GET /user).
func (e Endpoints) UserURL() string { return e.apiBase() + "user" }

// OrgMembershipURL answers the platform-admin admission question
// (BOOP-337): the caller's role in an org. The caller's own
// access token answers it, so no extra permission grant is needed.
func (e Endpoints) OrgMembershipURL(org, username string) string {
	return e.apiBase() + "orgs/" + url.PathEscape(org) + "/memberships/" + url.PathEscape(username)
}

// AppInfoURL is the App endpoint that reports the App's own slug
// (used to derive the bot login).
func (e Endpoints) AppInfoURL() string { return e.apiBase() + "app" }

// InstallationsURL lists every installation of the App. Paged by
// the caller.
func (e Endpoints) InstallationsURL() string { return e.apiBase() + "app/installations" }

// APIClientBase is the go-github Client.BaseURL value. go-github
// composes every request path against this by ResolveReference, so
// it must keep its trailing slash.
func (e Endpoints) APIClientBase() *url.URL {
	u, err := url.Parse(e.apiBase())
	if err != nil {
		// apiBase is either the constant or a URL FromBase
		// already parsed, so this is unreachable in practice.
		// Fall back to the default rather than panicking in a
		// path the receiver calls on every webhook.
		u, _ = url.Parse(DefaultBase + "/")
	}
	return u
}

// stripScheme returns a URL's host[:port] without its scheme, so
// host comparison does not have to special-case http vs https.
func stripScheme(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	return u.Host
}

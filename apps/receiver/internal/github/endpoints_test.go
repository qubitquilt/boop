package github

// The endpoint seam's own contract. These tests exist because the
// seam replaced four different mechanisms (two mutable URL vars, a
// swappable *http.Client, and hardcoded hosts inside go-github) —
// if FromBase is wrong, every test in the repo silently stops
// exercising what it thinks it is.

import "testing"

func TestFromBase_DefaultsToRealGitHub(t *testing.T) {
	e, err := FromBase("")
	if err != nil {
		t.Fatalf("FromBase(\"\"): %v", err)
	}
	if e.Base != "https://api.github.com/" {
		t.Errorf("base = %q, want https://api.github.com/", e.Base)
	}
	// Real GitHub splits API and web onto two hosts; the OAuth
	// browser flow must not be pointed at api.github.com.
	if got := e.WebBase(); got != "https://github.com" {
		t.Errorf("WebBase = %q, want https://github.com", got)
	}
}

func TestFromBase_ZeroValueIsRealGitHub(t *testing.T) {
	// A Config that never called FromBase must still reach GitHub
	// rather than building URLs from an empty string.
	var e Endpoints
	if got := e.AppInfoURL(); got != "https://api.github.com/app" {
		t.Errorf("AppInfoURL = %q", got)
	}
	if got := e.InstallationsURL(); got != "https://api.github.com/app/installations" {
		t.Errorf("InstallationsURL = %q", got)
	}
	if got := e.AuthorizeURL(); got != "https://github.com/login/oauth/authorize" {
		t.Errorf("AuthorizeURL = %q", got)
	}
}

func TestFromBase_DerivesEveryURL(t *testing.T) {
	// One local host serving all three surfaces — the shape a
	// stub or GitHub Enterprise presents.
	e, err := FromBase("http://localhost:3300")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	for _, tc := range []struct{ name, got, want string }{
		{"AppInfo", e.AppInfoURL(), "http://localhost:3300/app"},
		{"Installations", e.InstallationsURL(), "http://localhost:3300/app/installations"},
		{"Authorize", e.AuthorizeURL(), "http://localhost:3300/login/oauth/authorize"},
		{"AccessToken", e.AccessTokenURL(), "http://localhost:3300/login/oauth/access_token"},
		{"User", e.UserURL(), "http://localhost:3300/user"},
		{"OrgMembership", e.OrgMembershipURL("qubitquilt", "ada"), "http://localhost:3300/orgs/qubitquilt/memberships/ada"},
		{"WebBase", e.WebBase(), "http://localhost:3300"},
	} {
		if tc.got != tc.want {
			t.Errorf("%s = %q, want %q", tc.name, tc.got, tc.want)
		}
	}
}

func TestFromBase_NormalizesTrailingSlash(t *testing.T) {
	// go-github composes request paths with ResolveReference, so a
	// base without a trailing slash loses its last path segment.
	// This is the bug that made the old Transport-rewriting hack
	// necessary, so it is pinned here.
	for _, in := range []string{"http://localhost:3300", "http://localhost:3300/"} {
		e, err := FromBase(in)
		if err != nil {
			t.Fatalf("FromBase(%q): %v", in, err)
		}
		if e.Base != "http://localhost:3300/" {
			t.Errorf("FromBase(%q).Base = %q, want a trailing slash", in, e.Base)
		}
		if got := e.APIClientBase().String(); got != "http://localhost:3300/" {
			t.Errorf("FromBase(%q).APIClientBase = %q", in, got)
		}
	}
}

func TestFromBase_PreservesPathPrefix(t *testing.T) {
	// GitHub Enterprise and some proxies mount the API under a
	// prefix; dropping it would silently 404 every call.
	e, err := FromBase("https://ghe.example.com/api/v3")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	if got := e.AppInfoURL(); got != "https://ghe.example.com/api/v3/app" {
		t.Errorf("AppInfoURL = %q, want the /api/v3 prefix preserved", got)
	}
	if got := e.APIClientBase().String(); got != "https://ghe.example.com/api/v3/" {
		t.Errorf("APIClientBase = %q", got)
	}
}

func TestFromBase_RejectsBadInput(t *testing.T) {
	// main.go falls back to real GitHub on any of these, so a
	// misconfigured env var degrades instead of failing boot.
	for _, tc := range []struct{ name, in string }{
		{"no scheme", "localhost:3300"},
		{"wrong scheme", "ftp://localhost"},
		{"no host", "http://"},
		{"query string", "http://localhost:3300/?a=1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := FromBase(tc.in); err == nil {
				t.Errorf("FromBase(%q) = nil error, want a rejection", tc.in)
			}
		})
	}
}

func TestFromBase_TrimsWhitespace(t *testing.T) {
	// Env vars read from files routinely carry a trailing newline.
	e, err := FromBase("  http://localhost:3300\n")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	if e.Base != "http://localhost:3300/" {
		t.Errorf("base = %q", e.Base)
	}
}

func TestOrgMembershipURL_EscapesSegments(t *testing.T) {
	// These segments are interpolated into a URL the receiver then
	// hands an access token to; a login containing a slash must not
	// be able to redirect the call.
	e, err := FromBase("http://localhost:3300")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	got := e.OrgMembershipURL("org name", "a/../b")
	if want := "http://localhost:3300/orgs/org%20name/memberships/a%2F..%2Fb"; got != want {
		t.Errorf("OrgMembershipURL = %q, want %q", got, want)
	}
}

func TestRealGitHub_MatchesFromBaseEmpty(t *testing.T) {
	// main.go compares against RealGitHub().Base to decide whether
	// to warn about an override; if the two ever diverge, every
	// deployment warns.
	fromEmpty, err := FromBase("")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	if fromEmpty.Base != RealGitHub().Base {
		t.Errorf("FromBase(\"\").Base = %q, RealGitHub().Base = %q", fromEmpty.Base, RealGitHub().Base)
	}
}

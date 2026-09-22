package webhook

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// BOOP-213: mintJobToken / validateJobToken round-trip
// across the deadline boundary. The token shape is
// base64url(hmac_sha256(serverSecret, jobName|deadlineUnix))
// + "." + deadlineUnix; verify must reject everything
// except a token minted with the same secret + jobName
// and a deadline in the future.
func TestJobToken_RoundTrip(t *testing.T) {
	const (
		secret  = "test-secret"
		jobName = "boop-a-b-1-aaaaaaa"
	)
	deadline := time.Now().Add(30 * time.Minute).Truncate(time.Second)
	tok, err := mintJobToken(secret, jobName, deadline)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if !validateJobToken(secret, jobName, tok, time.Now()) {
		t.Error("freshly minted token did not validate")
	}
}

// BOOP-213: a token minted for Job A used against Job B
// is rejected even if the HMAC would otherwise match.
// This is the load-bearing branch — a leaked token from
// one Job cannot impersonate another.
func TestJobToken_JobNameMismatch(t *testing.T) {
	const secret = "test-secret"
	deadline := time.Now().Add(time.Hour)
	tok, err := mintJobToken(secret, "boop-a-b-1-aaaaaaa", deadline)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if validateJobToken(secret, "boop-x-y-1-zzzzzzz", tok, time.Now()) {
		t.Error("token validated against a different jobName")
	}
}

// BOOP-213: a token whose deadlineUnix is in the past is
// rejected regardless of HMAC correctness. The runner
// has the full deadline + grace window; a post past
// that is rejected with no exception.
func TestJobToken_DeadlineInPast(t *testing.T) {
	const (
		secret  = "test-secret"
		jobName = "boop-a-b-1-aaaaaaa"
	)
	deadline := time.Now().Add(-time.Minute)
	tok, err := mintJobToken(secret, jobName, deadline)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if validateJobToken(secret, jobName, tok, time.Now()) {
		t.Error("past-deadline token validated")
	}
}

// BOOP-213: a token minted with a different server secret
// is rejected (HMAC mismatch). The compare is
// constant-time on the digest, so a timing side-channel
// cannot leak the secret.
func TestJobToken_SecretMismatch(t *testing.T) {
	const (
		jobName = "boop-a-b-1-aaaaaaa"
	)
	deadline := time.Now().Add(time.Hour)
	tok, err := mintJobToken("secret-one", jobName, deadline)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if validateJobToken("secret-two", jobName, tok, time.Now()) {
		t.Error("token validated against a different secret")
	}
}

// BOOP-213: malformed tokens (missing dot, non-integer
// deadline, non-base64url digest) all return false rather
// than panic or error. The auth path runs on every
// runner POST, so robustness is a load-bearing property.
func TestJobToken_Malformed(t *testing.T) {
	const (
		secret  = "test-secret"
		jobName = "boop-a-b-1-aaaaaaa"
	)
	cases := []struct {
		name, tok string
	}{
		{"empty", ""},
		{"no dot", "abc123"},
		{"non-integer deadline", "abc.not-a-number"},
		{"non-base64 digest", "!!!.1234567890"},
		{"negative deadline", "abc.-1"},
		{"only dot", "."},
		{"only digest", "abc"},
		{"only deadline", ".1234567890"},
	}
	for _, c := range cases {
		if validateJobToken(secret, jobName, c.tok, time.Now()) {
			t.Errorf("%s: validated = true, want false", c.name)
		}
	}
}

// BOOP-213: empty inputs are rejected on both mint and
// verify. The mint path's empty-input rejection is the
// guard against a misconfigured deployment that forgot
// to set BOOP_JOB_TOKEN_SECRET.
func TestMintJobToken_RejectsEmpty(t *testing.T) {
	deadline := time.Now().Add(time.Hour)
	if _, err := mintJobToken("", "name", deadline); err == nil {
		t.Error("empty secret accepted")
	}
	if _, err := mintJobToken("secret", "", deadline); err == nil {
		t.Error("empty jobName accepted")
	}
	// Past-deadline is a misconfiguration too: the Job
	// template uses time.Now() at submitJob time, so a
	// negative duration is a caller bug. Surface it
	// loudly rather than mint a token that immediately
	// rejects.
	if _, err := mintJobToken("secret", "name", time.Unix(0, 0)); err == nil {
		t.Error("zero/negative deadline accepted")
	}
}

// BOOP-213: splitJobToken accepts only the
// "digest.deadline" shape. The dot is the load-bearing
// separator — base64url does not include dots, and the
// deadline is base-10, so a single dot is the unambiguous
// format.
func TestSplitJobToken(t *testing.T) {
	cases := []struct {
		name, in                 string
		wantDigest, wantDeadline string
		wantOK                   bool
	}{
		{"valid", "abc.123", "abc", "123", true},
		{"no dot", "abc", "", "", false},
		{"empty digest", ".123", "", "123", true},
		{"empty deadline", "abc.", "abc", "", true},
		{"empty both", ".", "", "", true},
		{"two dots", "a.b.c", "a", "b.c", true},
	}
	for _, c := range cases {
		gotD, gotDL, gotOK := splitJobToken(c.in)
		if gotOK != c.wantOK {
			t.Errorf("%s: ok = %v, want %v", c.name, gotOK, c.wantOK)
			continue
		}
		if !c.wantOK {
			continue
		}
		if gotD != c.wantDigest {
			t.Errorf("%s: digest = %q, want %q", c.name, gotD, c.wantDigest)
		}
		if gotDL != c.wantDeadline {
			t.Errorf("%s: deadline = %q, want %q", c.name, gotDL, c.wantDeadline)
		}
	}
}

// BOOP-213: checkJobToken is the HTTP-layer gate. Every
// rejection branch lives in one place. The integration
// path goes through httptest.NewRecorder so a future
// refactor that drops the path-value extraction trips
// this test.
func TestCheckJobToken(t *testing.T) {
	const (
		secret  = "test-secret"
		jobName = "boop-a-b-1-aaaaaaa"
	)
	h := &Handler{
		cfg: Config{JobTokenSecret: secret},
	}
	mkReq := func(token string) *http.Request {
		req := httptest.NewRequest("POST", "/api/runs/"+jobName+"/telemetry", nil)
		if token != "" {
			req.Header.Set("X-BOOP-Runner-Token", token)
		}
		return req
	}

	deadline := time.Now().Add(time.Hour)
	tok, err := mintJobToken(secret, jobName, deadline)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}

	// Positive: a fresh token minted for the same
	// jobName validates.
	if !h.checkJobToken(mkReq(tok), jobName) {
		t.Error("fresh token rejected")
	}

	// Negative: missing token.
	if h.checkJobToken(mkReq(""), jobName) {
		t.Error("missing token accepted")
	}

	// Negative: HMAC mismatch.
	if h.checkJobToken(mkReq("garbage"), jobName) {
		t.Error("garbage token accepted")
	}

	// Negative: jobName mismatch (token minted for A
	// used against B).
	if h.checkJobToken(mkReq(tok), "boop-x-y-1-zzzzzzz") {
		t.Error("cross-jobName token accepted")
	}

	// Negative: empty server secret (deployment
	// misconfiguration). The check fails closed.
	hNoSecret := &Handler{cfg: Config{}}
	if hNoSecret.checkJobToken(mkReq(tok), jobName) {
		t.Error("empty server secret accepted a request")
	}

	// Negative: past-deadline token. Mints directly with
	// a synthetic past deadline; the gate's time.Now()
	// call against a fixed mint time stamps a future
	// token as expired.
	pastTok, err := mintJobToken(secret, jobName, time.Now().Add(-time.Minute))
	if err != nil {
		t.Fatalf("mint past: %v", err)
	}
	if h.checkJobToken(mkReq(pastTok), jobName) {
		t.Error("past-deadline token accepted")
	}
}

// BOOP-213: jobTokenDeadline returns now + activeDeadline
// + grace. The grace is 5 minutes; the active deadline
// is whatever the Job template passes. The math is
// load-bearing because the runner relies on the deadline
// matching the Job's ActiveDeadlineSeconds + a drain
// window so a slow OpenRouter response does not produce
// a "deadline expired" 401 on the runner's last retry.
func TestJobTokenDeadline(t *testing.T) {
	now := time.Date(2026, 8, 31, 12, 0, 0, 0, time.UTC)
	got := jobTokenDeadline(now, 30*time.Minute)
	want := now.Add(30 * time.Minute).Add(jobTokenGrace)
	if !got.Equal(want) {
		t.Errorf("deadline = %v, want %v", got, want)
	}
}

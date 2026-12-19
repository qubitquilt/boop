package webhook

import (
	"strings"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

func TestDeliveryDedup_FirstSeenReturnsFalse(t *testing.T) {
	d := newDeliveryDedup(16)
	if d.seen("delivery-1") {
		t.Errorf("first call should report not seen")
	}
}

func TestDeliveryDedup_RedeliveryReturnsTrue(t *testing.T) {
	d := newDeliveryDedup(16)
	if d.seen("delivery-1") {
		t.Fatalf("first call should report not seen")
	}
	if !d.seen("delivery-1") {
		t.Errorf("second call should report seen (re-delivery)")
	}
}

func TestDeliveryDedup_DistinctIDsAreIndependent(t *testing.T) {
	d := newDeliveryDedup(16)
	d.seen("delivery-1")
	if d.seen("delivery-2") == false {
		// no-op; we just want to ensure the call does not throw
	}
	if !d.seen("delivery-2") {
		t.Errorf("delivery-2 second call should report seen")
	}
	if !d.seen("delivery-1") {
		t.Errorf("delivery-1 should still report seen")
	}
}

func TestDeliveryDedup_EvictsAtCapacity(t *testing.T) {
	d := newDeliveryDedup(3)
	d.seen("a")
	d.seen("b")
	d.seen("c")
	// Capacity reached. The next insert should evict the oldest.
	d.seen("d")
	// 'a' is now evicted; re-seeing it should look like a fresh
	// delivery. We can't observe the eviction directly without
	// inspecting internal state, but we can verify the FIFO
	// contract: 'a' is no longer remembered, 'd' is.
	if d.seen("a") {
		t.Errorf("evicted id should report not seen")
	}
	if !d.seen("d") {
		t.Errorf("recently-inserted id should be remembered")
	}
}

func TestDeliveryDedup_NilReceiverIsNoop(t *testing.T) {
	var d *deliveryDedup
	if d.seen("any") {
		t.Errorf("nil receiver should not panic and should report not seen")
	}
}

func TestDeliveryDedup_EmptyIDIsIgnored(t *testing.T) {
	d := newDeliveryDedup(16)
	if d.seen("") {
		t.Errorf("empty delivery id should not be recorded")
	}
	// A second call with the same empty id should still not be
	// flagged as a duplicate — an empty id is not a usable key.
	if d.seen("") {
		t.Errorf("empty delivery id should never be reported as a duplicate")
	}
}

func TestValidateBaseRef(t *testing.T) {
	good := []string{"main", "develop", "feature/foo", "v1.2.3", "user.alice_branch-1"}
	for _, ref := range good {
		if err := validateBaseRef(ref); err != nil {
			t.Errorf("validateBaseRef(%q) unexpected error: %v", ref, err)
		}
	}
	bad := []string{
		"",
		"main\"" + `env: [X]`,
		"main\nnext: payload",
		"--upload-pack=evil",
		"-x",
		"/main",
		"main/",
		"main..branch",
		"main.lock",
		"main\revil",
		"main branch",
		"main:ref",
		"main*",
		"main`evil`",
		"a" + string(make([]byte, 300)),
	}
	for _, ref := range bad {
		if err := validateBaseRef(ref); err == nil {
			t.Errorf("validateBaseRef(%q) accepted unsafe ref", ref)
		}
	}
	// Long-but-not-quite-bad: exactly 255 chars should be OK.
	ok255 := make([]byte, 255)
	for i := range ok255 {
		ok255[i] = 'a'
	}
	if err := validateBaseRef(string(ok255)); err != nil {
		t.Errorf("validateBaseRef(255 chars) unexpected error: %v", err)
	}
	// 256 should be rejected.
	bad256 := make([]byte, 256)
	for i := range bad256 {
		bad256[i] = 'a'
	}
	if err := validateBaseRef(string(bad256)); err == nil {
		t.Errorf("validateBaseRef(256 chars) accepted")
	}
}

func TestValidateInstallationIDString(t *testing.T) {
	cases := []struct {
		in      string
		wantErr bool
	}{
		{"12345", false},
		{"1", false},
		{"", true},
		{"0", true},
		{"-1", true},
		{"abc", true},
		{"0x10", true},
	}
	for _, c := range cases {
		err := validateInstallationIDString(c.in)
		gotErr := err != nil
		if gotErr != c.wantErr {
			t.Errorf("validateInstallationIDString(%q) err=%v, wantErr=%v", c.in, err, c.wantErr)
		}
	}
}

func TestValidatePreviousHeadSHA(t *testing.T) {
	sha256Head := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" // 64 hex
	good := []string{"", "abc1234", "87bcc09abcdef0123456789abcdef0123456789a", sha256Head}
	for _, in := range good {
		if err := validatePreviousHeadSHA(in); err != nil {
			t.Errorf("validatePreviousHeadSHA(%q) unexpected error: %v", in, err)
		}
	}
	bad := []string{
		"abc",
		"not-a-sha",
		"main",
		"../etc/passwd",
		strings.Repeat("a", 65), // 65 hex (over SHA-256 length)
		strings.Repeat("A", 64), // uppercase non-lowercase hex
	}
	for _, in := range bad {
		if err := validatePreviousHeadSHA(in); err == nil {
			t.Errorf("validatePreviousHeadSHA(%q) accepted", in)
		}
	}
	// Sanity: the regex enforces hex-only by design; the empty
	// string is the only allowed blank.
	_ = time.Now()
}

func TestValidateHeadSHA(t *testing.T) {
	sha256Head := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" // 64 hex
	good := []string{"abc1234", "87bcc09abcdef0123456789abcdef0123456789a", sha256Head}
	for _, in := range good {
		if err := validateHeadSHA(in); err != nil {
			t.Errorf("validateHeadSHA(%q) unexpected error: %v", in, err)
		}
	}
	bad := []string{
		"", // mandatory: empty must be rejected
		"abc",
		"not-a-sha",
		"main",
		"../etc/passwd",
		strings.Repeat("a", 65), // 65 hex (over SHA-256 length)
		strings.Repeat("A", 64), // uppercase non-lowercase hex
	}
	for _, in := range bad {
		if err := validateHeadSHA(in); err == nil {
			t.Errorf("validateHeadSHA(%q) accepted", in)
		}
	}
}

func TestBuildJobSHA256(t *testing.T) {
	headSHA := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	prevSHA := "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
	job, err := buildJob(templateVars{
		Owner:           "qubitquilt",
		Repo:            "agent-effectiveness-evaluator",
		Number:          "14",
		SHA:             headSHA,
		SHA7:            store.ShortSHA(headSHA),
		BaseRef:         "main",
		PreviousHeadSHA: prevSHA,
		Image:           "ghcr.io/michaelruelas/boop-runner:dev",
		ReviewNumber:    "2",
		InstallationID:  "987654",
		BotLogin:        "booppr[bot]",
		JobTokenSecret:  "test-job-token-secret",
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob with 64-char SHA-256: %v", err)
	}
	if len(job.Name) > 63 {
		t.Errorf("job.Name = %q (%d chars), exceeds 63-char K8s limit", job.Name, len(job.Name))
	}
	wantName := reviewJobName("", "qubitquilt", "agent-effectiveness-evaluator", 14, headSHA, 0)
	if job.Name != wantName {
		t.Errorf("job.Name = %q, want %q", job.Name, wantName)
	}
	// Verify distinct 64-char SHAs with different 7-char prefixes produce distinct names.
	otherName := reviewJobName("", "qubitquilt", "agent-effectiveness-evaluator", 14, prevSHA, 0)
	if job.Name == otherName {
		t.Errorf("distinct SHA-256 heads produced identical job name %q", job.Name)
	}
	envMap := map[string]string{}
	for _, e := range job.Spec.Template.Spec.Containers[0].Env {
		envMap[e.Name] = e.Value
	}
	if envMap["PR_HEAD_SHA"] != headSHA {
		t.Errorf("PR_HEAD_SHA = %q, want %q", envMap["PR_HEAD_SHA"], headSHA)
	}
	if envMap["PR_PREVIOUS_HEAD_SHA"] != prevSHA {
		t.Errorf("PR_PREVIOUS_HEAD_SHA = %q, want %q", envMap["PR_PREVIOUS_HEAD_SHA"], prevSHA)
	}

	// Reject 65-char and non-hex SHAs at buildJob boundary.
	for _, badSHA := range []string{strings.Repeat("a", 65), "zzzzzzz"} {
		if _, err := buildJob(templateVars{
			Owner:          "qubitquilt",
			Repo:           "agent-effectiveness-evaluator",
			Number:         "14",
			SHA:            badSHA,
			SHA7:           store.ShortSHA(badSHA),
			BaseRef:        "main",
			Image:          "ghcr.io/michaelruelas/boop-runner:dev",
			ReviewNumber:   "1",
			InstallationID: "987654",
			BotLogin:       "booppr[bot]",
			JobTokenSecret: "test-job-token-secret",
		}, "dev-tools"); err == nil {
			t.Errorf("buildJob accepted invalid SHA %q", badSHA)
		}
	}
}

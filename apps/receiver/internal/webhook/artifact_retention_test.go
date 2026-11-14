package webhook

import (
	"encoding/json"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// #1007: 90 days is the floor for frozen review inputs. A tenant or a
// runner may extend it, never shorten it, and the bootstrap Job's
// 1..3650 range is the ceiling.
func TestBOOP1007_EffectiveBlobRetentionDays(t *testing.T) {
	cases := []struct {
		name                    string
		bucket, tenant, request int
		want                    int
	}{
		{name: "bucket default", bucket: 90, want: 90},
		{name: "empty bucket falls back to the ticket default", bucket: 0, want: 90},
		{name: "tenant extends", bucket: 90, tenant: 180, want: 180},
		{name: "tenant cannot shorten", bucket: 90, tenant: 1, want: 90},
		{name: "request extends", bucket: 90, tenant: 120, request: 365, want: 365},
		{name: "request cannot shorten", bucket: 90, request: 1, want: 90},
		{name: "tenant extends past the default but request is lower", bucket: 90, tenant: 200, request: 30, want: 200},
		{name: "ceiling clamps tenant", bucket: 90, tenant: 9999, want: maxBlobRetentionDays},
		{name: "ceiling clamps request", bucket: 90, request: 9999, want: maxBlobRetentionDays},
		{name: "bucket above the ceiling clamps", bucket: 9999, want: maxBlobRetentionDays},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := effectiveBlobRetentionDays(tc.bucket, tc.tenant, tc.request); got != tc.want {
				t.Fatalf("effectiveBlobRetentionDays(%d, %d, %d) = %d, want %d",
					tc.bucket, tc.tenant, tc.request, got, tc.want)
			}
		})
	}
}

func TestBOOP1007_TenantBlobRetentionDays(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want int
	}{
		{name: "absent", raw: "", want: 0},
		{name: "empty object", raw: `{}`, want: 0},
		{name: "set", raw: `{"artifact_days":180}`, want: 180},
		{name: "other knobs only", raw: `{"log_days":30}`, want: 0},
		{name: "malformed", raw: `{"artifact_days":"lots"}`, want: 0},
		{name: "negative ignored", raw: `{"artifact_days":-5}`, want: 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tenantBlobRetentionDays(json.RawMessage(tc.raw)); got != tc.want {
				t.Fatalf("tenantBlobRetentionDays(%q) = %d, want %d", tc.raw, got, tc.want)
			}
		})
	}
}

// The index and presign-get routes bind keys to the run's tenant/run
// prefix. The check is segment-exact: job "job1" must not admit "job10".
func TestBOOP1007_ArtifactKeyBelongsToRun(t *testing.T) {
	run := store.Run{Owner: "acme", Repo: "repo", TenantID: "acme"}
	cases := []struct {
		name string
		key  string
		want bool
	}{
		{
			name: "own key",
			key:  "acme/acme-repo/job1/diff/diff.txt",
			want: true,
		},
		{
			name: "other tenant",
			key:  "beta/beta-repo/job1/diff/diff.txt",
			want: false,
		},
		{
			name: "other job under the prefix",
			key:  "acme/acme-repo/job2/diff/diff.txt",
			want: false,
		},
		{
			name: "job id is not a prefix of another",
			key:  "acme/acme-repo/job10/diff/diff.txt",
			want: false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := artifactKeyBelongsToRun(tc.key, run, "job1"); got != tc.want {
				t.Fatalf("artifactKeyBelongsToRun(%q) = %v, want %v", tc.key, got, tc.want)
			}
		})
	}

	// Legacy single-tenant keys put "<owner>-<name>" in the tenant
	// segment; the prefix check must follow the same shape.
	legacy := store.Run{Owner: "acme", Repo: "repo"}
	if !artifactKeyBelongsToRun("acme-repo/acme-repo/job1/diff/diff.txt", legacy, "job1") {
		t.Fatal("legacy key rejected")
	}
	if artifactKeyBelongsToRun("other/other/job1/diff/diff.txt", legacy, "job1") {
		t.Fatal("foreign legacy key accepted")
	}
}

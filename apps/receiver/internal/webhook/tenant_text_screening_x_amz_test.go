package webhook

// Pins the AWS X-Amz query-string credential pattern. The detector
// used `[a-]+` (two literal chars: `a` and `-`) for the AWS param
// name, so it never matched `?X-Amz-Signature=...`,
// `?X-Amz-Credential=...`, or any of the actual AWS query-param
// names. The fix is `[a-z-]+`. Surfaced when CI failed
// TestTenantSpanDetailScreening/credential#12 on commit fc4a9ce4,
// the receiver-fix-on-pre-existing-defect path for the BOOP-895
// tenant-page error.

import "testing"

func TestXAmzQueryStringDetection(t *testing.T) {
	for _, v := range []string{
		"?X-Amz-Signature=private",
		"?X-Amz-Credential=private",
		"?x-amz-signature=private",
		"&x-amz-credential=abc",
		"?amp;x-amz-algorithm=xyz",
		"https://example.test/x?X-Amz-Signature=private",
	} {
		if !tenantTextSensitive(v) {
			t.Errorf("prose detector missed AWS X-Amz query: %q", v)
		}
	}
}

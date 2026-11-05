package webhook

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// Screening is deliberately conservative. False positives are preferable to
// publishing recognized credential shapes. It is not a general secret detector.
var tenantSensitiveTextPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)-----BEGIN [A-Z ]*PRIVATE KEY-----`),
	regexp.MustCompile(`(?i)\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|github_pat_[a-z0-9_]{12,}|AKIA[A-Z0-9]{16})\b`),
	regexp.MustCompile(`\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b`),
	regexp.MustCompile(`(?i)\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-boop-runner-token)["']?\s*[:=]`),
	regexp.MustCompile(`(?i)\b(?:bearer|basic)\s+[A-Za-z0-9+/_.=-]+`),
	regexp.MustCompile(`(?i)\b(?:api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret|password|passwd|private[_-]?key)["']?\s*[=:]`),
	regexp.MustCompile(`\b[A-Z][A-Z0-9_]*(?:_TOKEN|_SECRET|_PASSWORD|_PASSWD|_API_KEY|_ACCESS_KEY|_PRIVATE_KEY)\b`),
	regexp.MustCompile(`(?i)\b[a-z][a-z0-9+.-]*://[^\s/]+@`),
	regexp.MustCompile(`(?i)[?&](?:amp;)?(?:key|api[_-]?key|token|access[_-]?token|auth|signature|sig|password|secret|x-amz-[a-z-]+)=`),
	regexp.MustCompile(`[A-Za-z0-9_+/=-]{40,}`),
	regexp.MustCompile(`(?i)\\u[0-9a-f]{4}`),
	regexp.MustCompile(`(?i)["'](?:prompt|system|system_prompt|error|errors|exception|stack_trace)["']\s*:`),
}

var tenantCredentialKey = regexp.MustCompile(`(?i)(^|[_-])(?:authorization|cookie|api[_-]?key|access[_-]?key|token|secret|password|passwd|private[_-]?key|credentials?)([_-]|$)`)

func tenantTextSensitive(value string) bool {
	if !utf8.ValidString(value) || strings.ContainsRune(value, '\x00') {
		return true
	}
	// Check escaped-quote variants too. Do not return any transformed text.
	normalized := strings.ReplaceAll(value, `\`, "")
	for _, pattern := range tenantSensitiveTextPatterns {
		if pattern.MatchString(value) || pattern.MatchString(normalized) {
			return true
		}
	}
	return false
}

// withholdSummaryText removes the entire suspicious field, never fragments.
// The summary schema predates detail redaction flags, so an explicit marker
// keeps withheld content distinct from an absent or empty summary.
func withholdSummaryText(value string) string {
	if tenantTextSensitive(value) {
		return "[withheld]"
	}
	return value
}

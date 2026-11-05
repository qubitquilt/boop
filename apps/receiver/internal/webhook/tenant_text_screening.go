package webhook

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// Screening is deliberately conservative. False positives are preferable to
// publishing recognized credential shapes in user-generated prose. It is not
// a general secret detector.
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
	// BOOP-496 safety net: a 40+ character base64-looking run is almost
	// always a leaked secret in user-generated prose (Narrative,
	// CoverageGaps, lens/classification labels). The path-sensitive set
	// below drops it for `files_touched`, where the same character class
	// describes a normal repository path (e.g. the BOOP-895 review's
	// files_touched list contained five 38-to-53-character paths under
	// `packages/ui/scripts/`, all of which tripped this regex).
	regexp.MustCompile(`[A-Za-z0-9_+/=-]{40,}`),
	regexp.MustCompile(`(?i)\\u[0-9a-f]{4}`),
	regexp.MustCompile(`(?i)["'](?:prompt|system|system_prompt|error|errors|exception|stack_trace)["']\s*:`),
}

// tenantPathSensitiveTextPatterns is the prose set minus the 40-char
// alphanumeric run. A path whose basename or directory carries a real
// token fragment (sk-…, ghp_…, AKIA…, JWT, BEGIN PRIVATE KEY, an
// `https://user:pass@` URL, a query-string `?token=…`) is still
// withhold — only the blanket-length pattern is dropped.
var tenantPathSensitiveTextPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)-----BEGIN [A-Z ]*PRIVATE KEY-----`),
	regexp.MustCompile(`(?i)\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|github_pat_[a-z0-9_]{12,}|AKIA[A-Z0-9]{16})\b`),
	regexp.MustCompile(`\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b`),
	regexp.MustCompile(`(?i)\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-boop-runner-token)["']?\s*[:=]`),
	regexp.MustCompile(`(?i)\b(?:bearer|basic)\s+[A-Za-z0-9+/_.=-]+`),
	regexp.MustCompile(`(?i)\b(?:api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret|password|passwd|private[_-]?key)["']?\s*[=:]`),
	regexp.MustCompile(`\b[A-Z][A-Z0-9_]*(?:_TOKEN|_SECRET|_PASSWORD|_PASSWD|_API_KEY|_ACCESS_KEY|_PRIVATE_KEY)\b`),
	regexp.MustCompile(`(?i)\b[a-z][a-z0-9+.-]*://[^\s/]+@`),
	regexp.MustCompile(`(?i)[?&](?:amp;)?(?:key|api[_-]?key|token|access[_-]?token|auth|signature|sig|password|secret|x-amz-[a-z-]+)=`),
	// Deliberately omitted: `[A-Za-z0-9_+/=-]{40,}`.
	regexp.MustCompile(`(?i)\\u[0-9a-f]{4}`),
	// A path column should not normally contain a JSON block. A literal
	// `"prompt":` or `"error":` substring in a path is suspicious enough
	// to withhold, mirroring the prose scanner's safety net.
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

// tenantPathTextSensitive runs the path-shaped set: same coverage as
// tenantTextSensitive except the 40-char alphanumeric run. A repository
// path that itself carries `sk-…`, `ghp_…`, a JWT, a BEGIN PRIVATE KEY
// block, a credential-style URL, or a token query string is still flagged.
// A plain `packages/.../long-but-normal/file.ts` is not.
func tenantPathTextSensitive(value string) bool {
	if !utf8.ValidString(value) || strings.ContainsRune(value, '\x00') {
		return true
	}
	normalized := strings.ReplaceAll(value, `\`, "")
	for _, pattern := range tenantPathSensitiveTextPatterns {
		if pattern.MatchString(value) || pattern.MatchString(normalized) {
			return true
		}
	}
	return false
}

// withholdSummaryText removes the entire suspicious field, never fragments.
// The summary schema predates detail redaction flags, so an explicit marker
// keeps withheld content distinct from an absent or empty summary.
//
// Used for Narrative, CoverageGaps, lens and classification strings, and
// any other user-generated prose. The 40-char aliphatic run, the
// blanket secret heuristic, fires here so a typo of a real key in a
// reviewer's prose cannot land on the wire.
func withholdSummaryText(value string) string {
	if tenantTextSensitive(value) {
		return "[withheld]"
	}
	return value
}

// withholdPathText is the file-path counterpart: it withholds a string
// only when a recognized named-vendor credential fragment, a BEGIN
// PRIVATE KEY block, a credential-bearing URL, or a literal
// "prompt"/"error" JSON key shows up. Plain long paths are not flagged.
// `files_touched` is the only consumer.
func withholdPathText(value string) string {
	if tenantPathTextSensitive(value) {
		return "[withheld]"
	}
	return value
}

// Package rules resolves the per-language rule layer.
//
// BOOP-305: the runner merges a language checklist into a lens's
// prompt when the file under review is written in that language. The
// runner matches with lib/selection.ts's matchGlobs; this package is
// the Go port of the same matcher, so `boop rules check` explains the
// resolution the runner actually performs.
//
// The two implementations are pinned against each other by a shared
// fixture: apps/runner/src/lib/rules/testdata/resolution.json. Both
// test suites read it, so a change to one matcher that the other does
// not make fails one of the two suites.
package rules

import (
	"regexp"
	"strings"
)

// regexSpecial is the set of characters that carry meaning in a
// regular expression and must be escaped when they appear in a glob
// literally. It is the runner's lib/selection.ts REGEX_SPECIAL.
const regexSpecial = `.+^$|()[]\`

// compileGlob translates one (brace-expanded) glob to an anchored,
// case-insensitive regular expression over a POSIX relative path.
//
//	`**/` matches zero or more directories, so `**/fixtures/**`
//	matches `fixtures/a` and `src/fixtures/a`.
//	A glob with no `/` matches the basename at any depth, matching
//	gitignore intuition (`*.lock` catches `sub/Cargo.lock`).
//
// A glob that does not compile matches nothing. The runner's
// JavaScript matcher throws on such a glob, which the rules
// sub-stage catches and turns into an inert layer; here the bad
// pattern simply never matches, which is the same outcome for the
// file being checked.
func compileGlob(glob string) *regexp.Regexp {
	anchored := glob
	if !strings.Contains(glob, "/") {
		anchored = "**/" + glob
	}
	var b strings.Builder
	for i := 0; i < len(anchored); {
		c := anchored[i]
		switch {
		case c == '*':
			if i+1 < len(anchored) && anchored[i+1] == '*' {
				if i+2 < len(anchored) && anchored[i+2] == '/' {
					b.WriteString("(?:.*/)?")
					i += 3
					continue
				}
				b.WriteString(".*")
				i += 2
				continue
			}
			b.WriteString("[^/]*")
			i++
			continue
		case c == '?':
			b.WriteString("[^/]")
			i++
			continue
		case c == '/':
			b.WriteString("/")
			i++
			continue
		case strings.ContainsRune(regexSpecial, rune(c)):
			b.WriteByte('\\')
			b.WriteByte(c)
			i++
			continue
		default:
			b.WriteByte(c)
			i++
		}
	}
	re, err := regexp.Compile("(?i)^(?:" + b.String() + ")$")
	if err != nil {
		return nil
	}
	return re
}

// expandBraces expands `{a,b}` alternations into separate globs. A
// port of the runner's lib/selection.ts expandBraces.
func expandBraces(glob string) []string {
	open := strings.Index(glob, "{")
	if open < 0 {
		return []string{glob}
	}
	depth := 0
	closeIdx := -1
	for i := open; i < len(glob); i++ {
		switch glob[i] {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				closeIdx = i
			}
		}
		if closeIdx >= 0 {
			break
		}
	}
	if closeIdx < 0 {
		return []string{glob}
	}
	prefix := glob[:open]
	suffix := glob[closeIdx+1:]
	body := glob[open+1 : closeIdx]
	// Split the body on its top-level commas. A comma inside a nested
	// brace belongs to the nested group.
	var parts []string
	level, start := 0, 0
	for i := 0; i <= len(body); i++ {
		var c byte
		if i < len(body) {
			c = body[i]
		}
		switch {
		case c == '{' && i < len(body):
			level++
		case c == '}' && i < len(body):
			level--
		case (c == ',' && level == 0) || i == len(body):
			parts = append(parts, body[start:i])
			start = i + 1
		}
	}
	var out []string
	for _, part := range parts {
		for _, sub := range expandBraces(prefix + part + suffix) {
			out = append(out, sub)
		}
	}
	return out
}

// matchGlobs returns the first glob that matches filePath, or "" when
// none does. A port of the runner's lib/selection.ts matchGlobs.
func matchGlobs(filePath string, globs []string) string {
	p := strings.TrimPrefix(filePath, "./")
	for _, glob := range globs {
		for _, expanded := range expandBraces(glob) {
			re := compileGlob(expanded)
			if re != nil && re.MatchString(p) {
				return glob
			}
		}
	}
	return ""
}

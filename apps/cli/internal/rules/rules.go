package rules

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// RuleFile is one rule file: the language it covers, the globs that
// select it, its source name, and its body.
type RuleFile struct {
	Language string   `json:"language"`
	Globs    []string `json:"globs"`
	Source   string   `json:"source"`
	Body     string   `json:"body"`
}

// Catalog is every rule file in the rules directory, ordered by
// language. The order is the resolution order: the first rule file
// whose globs match a path wins it.
type Catalog struct {
	Files []RuleFile `json:"files"`
}

// Check is the answer to `boop rules check <file>`: the rule that
// wins the file, and where it came from.
type Check struct {
	// Path the check was made against, as the caller wrote it.
	Path string `json:"path"`
	// The language whose rules win the path. Empty when no rule
	// matched.
	Language string `json:"language,omitempty"`
	// The rule file the language came from. Empty when no rule
	// matched.
	Source string `json:"source,omitempty"`
	// The globs that selected the rule file.
	Globs []string `json:"globs,omitempty"`
	// Matched is false when no rule file claims the path.
	Matched bool `json:"matched"`
	// The rules directory the answer came from.
	RulesDir string `json:"rules_dir"`
}

// DefaultRulesDirRelative is the rules directory's path inside a boop
// checkout, relative to the repository root.
const DefaultRulesDirRelative = "apps/k8s/base/runner-config/skills/boop/rules"

// frontmatterRe matches a leading `---` frontmatter block. It is the
// same shape as the runner's lib/prompt_parts.ts FRONTMATTER.
var frontmatterRe = regexp.MustCompile(`^---([\s\S]*?)---\n*`)

// frontmatterKeyRe matches one `key: value` line.
var frontmatterKeyRe = regexp.MustCompile(`^([A-Za-z_-]+):\s*(.*)$`)

// frontmatterQuoteRe strips a leading or a trailing quote, the way
// the runner's frontmatter parser does.
var frontmatterQuoteRe = regexp.MustCompile(`^["']|["']$`)

// parseFrontmatter returns the frontmatter keys and the body.
func parseFrontmatter(raw string) (map[string]string, string) {
	m := frontmatterRe.FindStringSubmatchIndex(raw)
	if m == nil {
		return map[string]string{}, raw
	}
	data := map[string]string{}
	for _, line := range strings.Split(raw[m[2]:m[3]], "\n") {
		kv := frontmatterKeyRe.FindStringSubmatch(line)
		if kv == nil {
			continue
		}
		value := strings.TrimSpace(kv[2])
		value = frontmatterQuoteRe.ReplaceAllString(value, "")
		data[kv[1]] = strings.TrimSpace(value)
	}
	return data, raw[m[1]:]
}

// splitGlobs splits the frontmatter's comma-separated globs.
//
// The split is brace-aware: a comma inside `{a,b}` belongs to the
// alternation, not to the list. The matcher understands braces, so a
// frontmatter that carried one has to survive the parse whole — a
// bare split would break it into two globs that match nothing.
func splitGlobs(raw string) []string {
	var out []string
	depth, start := 0, 0
	for i := 0; i < len(raw); i++ {
		switch raw[i] {
		case '{':
			depth++
		case '}':
			depth--
		case ',':
			if depth == 0 {
				out = append(out, raw[start:i])
				start = i + 1
			}
		}
	}
	out = append(out, raw[start:])
	globs := make([]string, 0, len(out))
	for _, g := range out {
		if g = strings.TrimSpace(g); g != "" {
			globs = append(globs, g)
		}
	}
	return globs
}

// ParseRuleFile reads one rule file. It reports false for a file
// that is not a rule: no language, no globs, or no body.
func ParseRuleFile(source, raw string) (RuleFile, bool) {
	data, body := parseFrontmatter(raw)
	language := strings.TrimSpace(data["language"])
	globs := splitGlobs(data["globs"])
	body = strings.TrimSpace(body)
	if language == "" || len(globs) == 0 || body == "" {
		return RuleFile{}, false
	}
	return RuleFile{Language: language, Globs: globs, Source: source, Body: body}, true
}

// LoadCatalog reads every rule file in dir.
//
// A file that is not a rule is skipped: the rules directory holds
// markdown checklists, and a note or a README in it must not fail
// the load.
func LoadCatalog(dir string) (Catalog, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return Catalog{}, fmt.Errorf("rules: read %s: %w", dir, err)
	}
	var files []RuleFile
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".md") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			continue
		}
		rule, ok := ParseRuleFile(e.Name(), string(raw))
		if !ok {
			continue
		}
		files = append(files, rule)
	}
	// Byte order, not locale order: the runner sorts the same way,
	// and the two catalogs must resolve in the same order. The sort is
	// STABLE: two rule files sharing a language (go.md and go-tests.md,
	// say) would otherwise resolve in an unspecified order here, and
	// `boop rules check` could name a winner the runner does not pick.
	sort.SliceStable(files, func(i, j int) bool { return files[i].Language < files[j].Language })
	return Catalog{Files: files}, nil
}

// Resolve returns the rule file that wins a path. The first rule file
// whose globs match it wins; a path that matches nothing is
// unreviewed by the rule layer.
func (c Catalog) Resolve(path string) (RuleFile, bool) {
	for _, f := range c.Files {
		if matchGlobs(path, f.Globs) != "" {
			return f, true
		}
	}
	return RuleFile{}, false
}

// CheckFile resolves one file against the catalog.
func CheckFile(catalog Catalog, rulesDir, path string) Check {
	c := Check{Path: path, RulesDir: rulesDir}
	if f, ok := catalog.Resolve(path); ok {
		c.Matched = true
		c.Language = f.Language
		c.Source = f.Source
		c.Globs = f.Globs
	}
	return c
}

// FindRulesDir looks for the rules directory in start and its
// parents, so `boop rules check` works from anywhere inside a
// checkout. It reports false when the directory is nowhere above the
// starting point.
func FindRulesDir(start string) (string, bool) {
	dir, err := filepath.Abs(start)
	if err != nil {
		return "", false
	}
	relative := filepath.FromSlash(DefaultRulesDirRelative)
	// A checkout is at most a few directories deep. The bound stops
	// the walk at the filesystem root rather than looping forever.
	for i := 0; i < 8; i++ {
		candidate := filepath.Join(dir, relative)
		if st, err := os.Stat(candidate); err == nil && st.IsDir() {
			return candidate, true
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return "", false
}

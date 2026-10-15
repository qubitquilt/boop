package tenantconfig

// BOOP-30 schema + diff unit tests. The validators are
// load-bearing for the API handlers' 422 responses; each
// per-field validator gets a "valid baseline" test plus
// the ticket's named failure cases.

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// raw constructs a json.RawMessage from a literal — used
// to keep the table-driven tests readable.
func raw(s string) json.RawMessage { return json.RawMessage(s) }

// BOOP-30: the ticket names budget.on_cap_behavior
// validation specifically.
func TestValidate_BudgetOnCapBehavior(t *testing.T) {
	cases := []struct {
		name    string
		body    string
		wantErr bool
		errMsg  string
	}{
		{"pause", `{"on_cap_behavior":"pause"}`, false, ""},
		{"continue", `{"on_cap_behavior":"continue"}`, false, ""},
		{"continue_bill_overage", `{"on_cap_behavior":"continue_bill_overage"}`, false, ""},
		{"bad value", `{"on_cap_behavior":"defer"}`, true, "on_cap_behavior"},
		{"missing", `{}`, false, ""},
		{"not an object", `[1,2,3]`, true, "not a JSON object"},
		{"not even JSON", `}`, true, "not valid JSON"},
		{"negative cap", `{"monthly_usd_cap":-1,"on_cap_behavior":"pause"}`, true, "non-negative"},
		{"alert > 100", `{"alert_threshold_pct":150,"on_cap_behavior":"pause"}`, true, "in [0, 100]"},
		{"alert ok at 100", `{"alert_threshold_pct":100,"on_cap_behavior":"pause"}`, false, ""},
	}
	for _, tc := range cases {
		err := ValidateField(FieldBudget, raw(tc.body))
		if tc.wantErr {
			ve, ok := IsValidationError(err)
			if !ok {
				t.Errorf("%s: expected ValidationError, got %v", tc.name, err)
				continue
			}
			if !strings.Contains(ve.Message, tc.errMsg) {
				t.Errorf("%s: error %q does not mention %q", tc.name, ve.Message, tc.errMsg)
			}
		} else if err != nil {
			t.Errorf("%s: should pass, got %v", tc.name, err)
		}
	}
}

// BOOP-30: persona.name is required; extras are rejected
// (the UI's typo defense).
func TestValidate_PersonaShape(t *testing.T) {
	cases := []struct {
		name    string
		body    string
		wantErr bool
		errMsg  string
	}{
		// BOOP-48: the persona field is the combined
		// {persona_id, persona_addendum} shape.
		{"combined shape", `{"persona_id":"lighthearted","persona_addendum":{"notes":"x"}}`, false, ""},
		{"pick only", `{"persona_id":"direct"}`, false, ""},
		{"null addendum", `{"persona_id":"direct","persona_addendum":null}`, false, ""},
		{"unknown persona key", `{"name":"Boop"}`, true, "unexpected key \"name\""},
		{"empty persona_id", `{"persona_id":"  "}`, true, "persona_id must be a non-empty string"},
		{"addendum not object", `{"persona_addendum":[1]}`, true, "persona_addendum must be an object"},
		{"bad addendum key", `{"persona_addendum":{"mood":"cheerful"}}`, true, "unexpected key \"persona_addendum.mood\""},
	}
	for _, tc := range cases {
		err := ValidateField(FieldPersona, raw(tc.body))
		if tc.wantErr {
			ve, ok := IsValidationError(err)
			if !ok || (tc.errMsg != "" && !strings.Contains(ve.Message, tc.errMsg)) {
				t.Errorf("%s: want error containing %q, got %v", tc.name, tc.errMsg, err)
			}
		} else if err != nil {
			t.Errorf("%s: should pass, got %v", tc.name, err)
		}
	}
}

// The other object fields enforce their closed key set.
func TestValidate_ObjectKeySet(t *testing.T) {
	cases := []struct {
		field FieldName
		body  string
		ok    bool
	}{
		{FieldRunnerImage, `{"repository":"ghcr.io/a/b","tag":"dev"}`, true},
		{FieldRunnerImage, `{"tag":"dev","repo":"a/b"}`, false},
		{FieldRunnerResources, `{"cpu_request":"100m"}`, true},
		{FieldRunnerResources, `{"cpu_request":"100m","extra":true}`, false},
		{FieldRetention, `{"artifact_days":30}`, true},
		{FieldRetention, `{"artifact_days":30,"forever":true}`, false},
	}
	for _, tc := range cases {
		err := ValidateField(tc.field, raw(tc.body))
		if tc.ok && err != nil {
			t.Errorf("%s body %q should pass, got %v", tc.field, tc.body, err)
		} else if !tc.ok && err == nil {
			t.Errorf("%s body %q should fail", tc.field, tc.body)
		}
	}
}

// Array-of-string fields reject mixed types and empty
// strings.
func TestValidate_ArrayOfString(t *testing.T) {
	if err := ValidateField(FieldDefaultSkillSet, raw(`["a","b"]`)); err != nil {
		t.Errorf("default lens set ok: %v", err)
	}
	if err := ValidateField(FieldDefaultSkillSet, raw(`[]`)); err != nil {
		t.Errorf("empty default lens set ok: %v", err)
	}
	if ve, ok := IsValidationError(ValidateField(FieldDefaultSkillSet, raw(`["a",1]`))); !ok {
		t.Error("mixed array should fail")
	} else if !strings.Contains(ve.Message, "not a string") {
		t.Errorf("wrong message: %q", ve.Message)
	}
	if ve, ok := IsValidationError(ValidateField(FieldDefaultSkillSet, raw(`["a",""]`))); !ok {
		t.Error("empty element should fail")
	} else if !strings.Contains(ve.Message, "empty") {
		t.Errorf("wrong message: %q", ve.Message)
	}
}

// The allowlist enforces owner/name shape (or "*" alone).
func TestValidate_AllowedRepos(t *testing.T) {
	cases := []struct {
		body string
		ok   bool
	}{
		{`["*"]`, true},
		{`["acme/boop","acme/infra"]`, true},
		{`[]`, false},
		{`["acme"]`, false},
		{`["acme/"]`, false},
		{`["/boop"]`, false},
		{`["acme/boop/extra"]`, false},
		{`["*","acme/boop"]`, true},
	}
	for _, tc := range cases {
		err := ValidateField(FieldAllowedRepos, raw(tc.body))
		if tc.ok && err != nil {
			t.Errorf("body %q should pass, got %v", tc.body, err)
		} else if !tc.ok && err == nil {
			t.Errorf("body %q should fail", tc.body)
		}
	}
}

// The array-of-object fields: models and custom_skills
// require element name keys. custom_skills' own rules are
// covered by TestValidate_CustomLenses.
func TestValidate_ArrayOfObject(t *testing.T) {
	if err := ValidateField(FieldModels, raw(`[{"stage":"walkthrough"},{"stage":"narrate"}]`)); err != nil {
		t.Errorf("models ok: %v", err)
	}
	if err := ValidateField(FieldModels, raw(`[{"stage":""}]`)); err == nil {
		t.Error("empty stage should fail")
	}
	if err := ValidateField(FieldModels, raw(`[{}]`)); err == nil {
		t.Error("missing stage should fail")
	}
	if err := ValidateField(FieldCustomSkills, raw(`[{"name":"a","prompt":"p"}]`)); err != nil {
		t.Errorf("custom lenses ok: %v", err)
	}
}

// BOOP-341: the v2 custom-lens entry shape. `prompt` became
// required because parseCustomSkillsDoc has always skipped a
// prompt-less entry, so accepting one produced a lens the tenant
// saw saved that never dispatched. Unknown keys are now rejected
// like every other object field, duplicates collapse, and the
// count is bounded.
func TestValidate_CustomLenses(t *testing.T) {
	ok := []string{
		`[]`,
		`[{"name":"a","prompt":"p"}]`,
		`[{"name":"a","prompt":"p","model":"anthropic/claude-sonnet-4"}]`,
		`[{"name":"a","prompt":"p","temperature":0}]`,
		`[{"name":"a","prompt":"p","temperature":2}]`,
		`[{"name":"a","prompt":"p","temperature":0.35}]`,
		// A padded prompt is fine — the prompt is prose, and the
		// runner keeps it verbatim. Only the name is a key.
		`[{"name":"a","prompt":"  p  "}]`,
	}
	for _, body := range ok {
		if err := ValidateField(FieldCustomSkills, raw(body)); err != nil {
			t.Errorf("%s should pass, got %v", body, err)
		}
	}

	bad := []struct{ body, why string }{
		{`[{"name":"a"}]`, "prompt is required"},
		{`[{"name":"a","prompt":""}]`, "blank prompt"},
		{`[{"name":"a","prompt":"   "}]`, "whitespace prompt"},
		{`[{"name":"a","prompt":null}]`, "null prompt"},
		{`[{"name":"","prompt":"p"}]`, "blank name"},
		{`[{"name":"   ","prompt":"p"}]`, "whitespace name"},
		{`[{"name":null,"prompt":"p"}]`, "null name"},
		{`[{"prompt":"p"}]`, "missing name"},
		// A stored name must equal its trimmed form: the name is the
		// dispatch key and the telemetry `lens` value, so padding
		// would make the saved row disagree with the reported run.
		{`[{"name":" a","prompt":"p"}]`, "leading whitespace in name"},
		{`[{"name":"a ","prompt":"p"}]`, "trailing whitespace in name"},
		{`[{"name":"a","prompt":"p","skill_set":["x"]}]`, "skill_set is gone"},
		{`[{"name":"a","prompt":"p","path":"./x"}]`, "unknown key"},
		{`[{"name":"a","prompt":"p"},{"name":"a","prompt":"q"}]`, "duplicate name"},
		{`[{"name":"a","prompt":"p","temperature":-0.1}]`, "temperature below 0"},
		{`[{"name":"a","prompt":"p","temperature":2.1}]`, "temperature above 2"},
		{`[{"name":"a","prompt":"p","temperature":"hot"}]`, "non-numeric temperature"},
		// `null` decodes into a float64 with no error and leaves it
		// zero, so without an explicit guard this would be a valid 0
		// while the zod mirror rejected it.
		{`[{"name":"a","prompt":"p","temperature":null}]`, "null temperature"},
		{`[{"name":"a","prompt":"p","model":""}]`, "blank model"},
		{`[{"name":"a","prompt":"p","model":42}]`, "non-string model"},
		{`[{"name":"a","prompt":"p","model":null}]`, "null model"},
	}
	for _, tc := range bad {
		err := ValidateField(FieldCustomSkills, raw(tc.body))
		if err == nil {
			t.Errorf("%s should fail (%s)", tc.body, tc.why)
			continue
		}
		if ve, ok := IsValidationError(err); ok && ve.Field != FieldCustomSkills {
			t.Errorf("%s: field = %q, want %q", tc.body, ve.Field, FieldCustomSkills)
		}
	}

	// The count cap bounds the document. 25 passes, 26 fails.
	mk := func(n int) string {
		var b strings.Builder
		b.WriteByte('[')
		for i := 0; i < n; i++ {
			if i > 0 {
				b.WriteByte(',')
			}
			fmt.Fprintf(&b, `{"name":"lens-%d","prompt":"p"}`, i)
		}
		b.WriteByte(']')
		return b.String()
	}
	if err := ValidateField(FieldCustomSkills, raw(mk(MaxCustomLenses))); err != nil {
		t.Errorf("%d lenses should pass, got %v", MaxCustomLenses, err)
	}
	if err := ValidateField(FieldCustomSkills, raw(mk(MaxCustomLenses+1))); err == nil {
		t.Errorf("%d lenses should fail", MaxCustomLenses+1)
	}

	// The name cap counts code points, so a multi-byte name of the
	// same visible length passes. Counting bytes here would reject a
	// name the console accepts; the zod mirror counts the same way.
	overLong := `{"name":"` + strings.Repeat("x", MaxCustomLensNameChars+1) + `","prompt":"p"}`
	if err := ValidateField(FieldCustomSkills, raw("["+overLong+"]")); err == nil {
		t.Error("an over-long name should fail")
	}
	atCap := `{"name":"` + strings.Repeat("x", MaxCustomLensNameChars) + `","prompt":"p"}`
	if err := ValidateField(FieldCustomSkills, raw("["+atCap+"]")); err != nil {
		t.Errorf("a name at the cap should pass, got %v", err)
	}
	// Each CJK rune is 3 bytes, so a byte-based cap would reject
	// this at 64 while a code-point cap accepts it.
	cjk := strings.Repeat("日", MaxCustomLensNameChars)
	if err := ValidateField(FieldCustomSkills, raw(`[{"name":"`+cjk+`","prompt":"p"}]`)); err != nil {
		t.Errorf("%d CJK chars should pass (code points, not bytes), got %v", MaxCustomLensNameChars, err)
	}
	if err := ValidateField(FieldCustomSkills, raw(`[{"name":"`+cjk+"日"+`","prompt":"p"}]`)); err == nil {
		t.Errorf("%d CJK chars should fail", MaxCustomLensNameChars+1)
	}
}

// The dispatcher: unknown fields, empty input, non-JSON.
func TestValidate_DispatcherGuards(t *testing.T) {
	if err := ValidateField(FieldName("ghost"), raw(`{}`)); err == nil {
		t.Error("unknown field should fail")
	}
	if err := ValidateField(FieldPersona, nil); err == nil {
		t.Error("empty value should fail")
	}
	if err := ValidateField(FieldPersona, raw(`{nope`)); err == nil {
		t.Error("invalid JSON should fail")
	}
	if err := ValidateField(FieldName(""), raw(`{}`)); err == nil {
		t.Error("empty field name should fail")
	}
}

// The schema's per-field listing: ten fields, alphabetical.
func TestSchema_ClosedSet(t *testing.T) {
	got := AllFieldNames()
	if len(got) != 10 {
		t.Fatalf("fields = %d, want 10", len(got))
	}
	for _, f := range got {
		if _, ok := Schema()[f]; !ok {
			t.Errorf("Schema() missing %q", f)
		}
	}
	// Sorted.
	for i := 1; i < len(got); i++ {
		if string(got[i-1]) > string(got[i]) {
			t.Errorf("not sorted: %v", got)
		}
	}
}

// Diff: a no-op (same bytes) emits nothing.
func TestDiff_Noop(t *testing.T) {
	p, err := diff(raw(`{"a":1}`), raw(`{"a":1}`))
	if err != nil {
		t.Fatalf("diff: %v", err)
	}
	if len(p.Ops) != 0 {
		t.Errorf("ops = %v, want 0", p.Ops)
	}
}

// Diff: a whole-field replace (the common case — PATCH
// merges into the column via store-side json_patch, but
// the audit diff is the old-document-vs-new-document at
// the field level).
func TestDiff_WholeFieldReplace(t *testing.T) {
	p, err := diff(raw(`{"name":"Boop"}`), raw(`{"name":"Boop","voice":"dry"}`))
	if err != nil {
		t.Fatalf("diff: %v", err)
	}
	if len(p.Ops) != 1 || p.Ops[0].Op != "add" || p.Ops[0].Path != "/voice" {
		t.Errorf("ops = %v, want add /voice", p.Ops)
	}
}

// Diff: array wholesale replace.
func TestDiff_ArrayReplace(t *testing.T) {
	p, err := diff(raw(`["a","b"]`), raw(`["a","c","d"]`))
	if err != nil {
		t.Fatalf("diff: %v", err)
	}
	if len(p.Ops) != 1 || p.Ops[0].Op != "replace" {
		t.Errorf("ops = %v, want one replace", p.Ops)
	}
}

// Diff: removes + adds across keys.
func TestDiff_MultipleKeys(t *testing.T) {
	p, err := diff(raw(`{"a":1,"b":2,"c":3}`), raw(`{"a":1,"b":99,"d":4}`))
	if err != nil {
		t.Fatalf("diff: %v", err)
	}
	got := map[string]string{}
	for _, op := range p.Ops {
		got[op.Path] = op.Op
	}
	want := map[string]string{"/b": "replace", "/c": "remove", "/d": "add"}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("ops[%q] = %q, want %q", k, got[k], v)
		}
	}
}

// Diff: invalid input surfaces as an error, not a panic.
func TestDiff_InvalidInput(t *testing.T) {
	if _, err := diff(raw(`{nope`), raw(`{}`)); err == nil {
		t.Error("invalid old should fail")
	}
	if _, err := diff(raw(`{}`), raw(`{nope`)); err == nil {
		t.Error("invalid new should fail")
	}
}

// Path escaping: keys containing "/" or "~" get RFC 6901
// escapes. escapePath handles a single segment (no leading
// slash); joinPath prepends "/" for non-empty bases.
func TestEscapePath(t *testing.T) {
	cases := map[string]string{
		"plain": "plain",
		"a/b":   "a~1b",
		"a~b":   "a~0b",
		"a~/b":  "a~0~1b",
		"~/":    "~0~1",
	}
	for in, want := range cases {
		if got := escapePath(in); got != want {
			t.Errorf("escapePath(%q) = %q, want %q", in, got, want)
		}
	}
	if got := joinPath("", "a/b"); got != "/a~1b" {
		t.Errorf("joinPath('', 'a/b') = %q", got)
	}
	if got := joinPath("/parent", "a~b"); got != "/parent/a~0b" {
		t.Errorf("joinPath('/parent', 'a~b') = %q", got)
	}
}

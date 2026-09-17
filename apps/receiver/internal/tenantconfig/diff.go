package tenantconfig

// BOOP-273c: RFC 6902 JSON Patch diff. The PATCH handler
// records the patch applied into the audit log so a
// compliance view can replay what the UI wrote without
// re-running the validator.
//
// The LIVE audit path is the store's private diffRFC6902
// (store/tenant_config.go) — it owns the no-prior-row
// "add at root" case the audit viewer needs. This package
// copy is the same algorithm in typed form; it is kept
// unexported until a ticket consolidates the two (the
// formats differ on that edge case, so the consolidation is
// a behavior decision, not a rename — 2026-09-17 review).
//
// Only the operations a config mutation can produce are
// emitted: add (new key), remove (deleted key), replace
// (key present in both with a different value). move / copy
// are not used; test is informational, not emitted.

import (
	"encoding/json"
	"fmt"
)

// jsonPatchOp is one RFC 6902 operation.
type jsonPatchOp struct {
	Op    string          `json:"op"`
	Path  string          `json:"path"`
	Value json.RawMessage `json:"value,omitempty"`
	From  string          `json:"from,omitempty"`
}

// jsonPatch is the per-field diff payload the audit stores.
type jsonPatch struct {
	Ops []jsonPatchOp `json:"ops"`
}

// Diff produces an RFC 6902 patch from old to new. Arrays
// are treated as opaque values (a length-changing mutation
// is one replace, not a sequence of adds/removes — the
// UI's array semantics are "save this list" wholesale).
//
// The path format follows the spec: "/" separates segments,
// segment values use ~0 / ~1 escaping for "/" and "~".
// An empty path targets the document root; the per-field
// caller prepends "/<field>" so the diff is scoped to the
// mutated subtree.
func diff(oldRaw, newRaw json.RawMessage) (jsonPatch, error) {
	if string(oldRaw) == string(newRaw) {
		return jsonPatch{}, nil
	}
	var oldDoc, newDoc any
	if len(oldRaw) > 0 {
		if err := json.Unmarshal(oldRaw, &oldDoc); err != nil {
			return jsonPatch{}, fmt.Errorf("tenantconfig: diff: old is not valid JSON: %w", err)
		}
	}
	if len(newRaw) > 0 {
		if err := json.Unmarshal(newRaw, &newDoc); err != nil {
			return jsonPatch{}, fmt.Errorf("tenantconfig: diff: new is not valid JSON: %w", err)
		}
	}
	p := jsonPatch{}
	diffInto("", oldDoc, newDoc, &p)
	return p, nil
}

// diffInto walks both documents and appends ops. Arrays
// are replaced wholesale; objects are recursed key by key.
func diffInto(path string, oldDoc, newDoc any, p *jsonPatch) {
	if equalJSON(oldDoc, newDoc) {
		return
	}
	oldMap, oldOK := oldDoc.(map[string]any)
	newMap, newOK := newDoc.(map[string]any)
	if oldOK && newOK {
		for k, oldV := range oldMap {
			newV, present := newMap[k]
			if !present {
				p.Ops = append(p.Ops, jsonPatchOp{Op: "remove", Path: joinPath(path, k)})
				continue
			}
			diffInto(joinPath(path, k), oldV, newV, p)
		}
		for k, newV := range newMap {
			if _, present := oldMap[k]; !present {
				val, err := json.Marshal(newV)
				if err != nil {
					p.Ops = append(p.Ops, jsonPatchOp{Op: "remove", Path: joinPath(path, k)})
					continue
				}
				p.Ops = append(p.Ops, jsonPatchOp{Op: "add", Path: joinPath(path, k), Value: val})
			}
		}
		return
	}
	// Non-object: type-change or scalar change → replace
	// at the current path. Array equality is treated as
	// wholesale (RFC 6902's array operations are noisy
	// and the UI's array semantics are "save this list").
	val, err := json.Marshal(newDoc)
	if err != nil {
		val = json.RawMessage("null")
	}
	p.Ops = append(p.Ops, jsonPatchOp{Op: "replace", Path: path, Value: val})
}

// joinPath appends segment to path with the "/" separator.
// The root path is empty, so a first segment yields "/seg".
func joinPath(base, segment string) string {
	if base == "" {
		return "/" + escapePath(segment)
	}
	return base + "/" + escapePath(segment)
}

// escapePath handles the two RFC 6901 escapes: "/" → "~1"
// and "~" → "~0" — applied in that order to avoid the
// "~1"→"~01" reverse trap.
func escapePath(s string) string {
	r := ""
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '~' {
			r += "~0"
		} else if c == '/' {
			r += "~1"
		} else {
			r += string(c)
		}
	}
	return r
}

// equalJSON reports whether two decoded JSON values are
// structurally equal. Reflect-based so nested maps, arrays,
// and primitives all use the same rule.
func equalJSON(a, b any) bool {
	ab, _ := json.Marshal(a)
	bb, _ := json.Marshal(b)
	return string(ab) == string(bb)
}

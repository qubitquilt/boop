package store

import (
	"fmt"
	"strings"
)

// condBuilder assembles WHERE fragments with Postgres $N
// placeholders (BOOP-290b). The old fragments carried `?` and
// leaned on SQLite's auto-numbering; Postgres numbers
// placeholders positionally, so every fragment's `?` is
// renumbered to the next $N as it is appended — in the same
// order the args land in the slice.
type condBuilder struct {
	conds []string
	args  []any
	next  int
}

func newCondBuilder() *condBuilder { return &condBuilder{next: 1} }

// add appends a fragment whose `?` markers are renumbered
// to consecutive $N values, plus the matching args (in the
// same order as the markers).
func (b *condBuilder) add(frag string, args ...any) {
	if n := strings.Count(frag, "?"); n > 0 {
		var sb strings.Builder
		for _, c := range frag {
			if c == '?' {
				b.next++
				sb.WriteString(fmt.Sprintf("$%d", b.next-1))
			} else {
				sb.WriteRune(c)
			}
		}
		frag = sb.String()
	}
	b.conds = append(b.conds, frag)
	b.args = append(b.args, args...)
}

// addRaw appends a fragment without renumbering (already
// carries its own $N).
func (b *condBuilder) addRaw(frag string) {
	b.conds = append(b.conds, frag)
}

// arg appends a bare argument and renders its marker — for
// fragments the caller assembles by hand (e.g. an EXISTS
// join condition). The marker is consumed in the same order
// the value lands in args.
func (b *condBuilder) arg(a any) string {
	p := fmt.Sprintf("$%d", b.next)
	b.next++
	b.args = append(b.args, a)
	return p
}

// argOnly appends a value whose marker was already emitted
// by placeholders() — the IN-list pattern: markers first,
// then the values in the same order. No marker is rendered;
// next is not advanced (placeholders() already did).
func (b *condBuilder) argOnly(a any) {
	b.args = append(b.args, a)
}

// nextPlaceholder renders the next $N without consuming it.
func (b *condBuilder) nextPlaceholder() string {
	return fmt.Sprintf("$%d", b.next)
}

// where joins the fragments with AND. Empty builder yields a
// tautology so the caller's WHERE clause stays syntactically
// complete.
func (b *condBuilder) where() string {
	if len(b.conds) == 0 {
		return "1=1"
	}
	return strings.Join(b.conds, " AND ")
}

// argsSnapshot returns the current argument slice.
func (b *condBuilder) argsSnapshot() []any { return b.args }

// placeholders renders `count` comma-separated $N markers
// starting at the next free index, consuming the numbers.
func (b *condBuilder) placeholders(count int) string {
	parts := make([]string, 0, count)
	for i := 0; i < count; i++ {
		parts = append(parts, fmt.Sprintf("$%d", b.next))
		b.next++
	}
	return strings.Join(parts, ",")
}

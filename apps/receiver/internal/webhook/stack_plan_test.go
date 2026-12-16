package webhook

import (
	"reflect"
	"testing"
)

func TestResolveStackPlan(t *testing.T) {
	const (
		repo          = "qubitquilt/boop"
		defaultBranch = "main"
	)

	makePR := func(num int, headRef, baseRef, author, assoc string) StackPR {
		return StackPR{
			Number:            num,
			State:             "open",
			HeadRef:           headRef,
			HeadSHA:           "sha-" + headRef,
			HeadRepoFullName:  repo,
			BaseRef:           baseRef,
			AuthorLogin:       author,
			AuthorAssociation: assoc,
			Title:             "PR " + headRef,
			Body:              "Body " + headRef,
		}
	}

	tests := []struct {
		name           string
		repoFullName   string
		defaultBranch  string
		baseRef        string
		reviewedAuthor string
		prs            []StackPR
		wantStatus     StackPlanStatus
		wantReason     StackPlanReason
		wantRungs      []int
		wantBottomNum  int
	}{
		{
			name:           "base equals default branch is not a stack",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "main",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "alice", "MEMBER"),
			},
			wantStatus: StackPlanNotAStack,
			wantReason: StackPlanReasonNone,
		},
		{
			name:           "three-rung stack resolves bottom-to-top [1, 2, 3] with bottom #1",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/3",
			reviewedAuthor: "alice",
			prs: []StackPR{
				// Intentionally unsorted order in input slice.
				makePR(2, "feat/2", "feat/1", "alice", "NONE"),
				makePR(3, "feat/3", "feat/2", "alice", "NONE"),
				makePR(1, "feat/1", "main", "alice", "NONE"),
				makePR(99, "unrelated", "main", "bob", "MEMBER"),
			},
			wantStatus:    StackPlanResolved,
			wantReason:    StackPlanReasonNone,
			wantRungs:     []int{1, 2, 3},
			wantBottomNum: 1,
		},
		{
			name:           "base branch with no open pull request is not a stack",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "release/2026-12",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "alice", "MEMBER"),
			},
			wantStatus: StackPlanNotAStack,
			wantReason: StackPlanReasonNone,
		},
		{
			name:           "closed pull request on base branch is ignored (not a stack)",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/closed",
			reviewedAuthor: "alice",
			prs: []StackPR{
				{
					Number:            10,
					State:             "closed",
					HeadRef:           "feat/closed",
					HeadSHA:           "sha-closed",
					HeadRepoFullName:  repo,
					BaseRef:           "main",
					AuthorLogin:       "alice",
					AuthorAssociation: "MEMBER",
				},
			},
			wantStatus: StackPlanNotAStack,
			wantReason: StackPlanReasonNone,
		},
		{
			name:           "two open pull requests on one head branch is ambiguous (no plan)",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/2",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "alice", "MEMBER"),
				makePR(2, "feat/2", "feat/1", "alice", "MEMBER"),
				makePR(3, "feat/2", "main", "alice", "MEMBER"),
			},
			wantStatus: StackPlanUnresolved,
			wantReason: StackPlanReasonAmbiguousHead,
		},
		{
			name:           "fork head whose head.repo.full_name is not this repo yields no plan",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/1",
			reviewedAuthor: "alice",
			prs: []StackPR{
				{
					Number:            1,
					State:             "open",
					HeadRef:           "feat/1",
					HeadSHA:           "sha-fork",
					HeadRepoFullName:  "outsider/boop",
					BaseRef:           "main",
					AuthorLogin:       "alice",
					AuthorAssociation: "MEMBER",
				},
			},
			wantStatus: StackPlanUnresolved,
			wantReason: StackPlanReasonForkHead,
		},
		{
			name:           "deleted fork head with empty head.repo.full_name fails closed",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/1",
			reviewedAuthor: "alice",
			prs: []StackPR{
				{
					Number:            1,
					State:             "open",
					HeadRef:           "feat/1",
					HeadSHA:           "sha-fork",
					HeadRepoFullName:  "",
					BaseRef:           "main",
					AuthorLogin:       "alice",
					AuthorAssociation: "MEMBER",
				},
			},
			wantStatus: StackPlanUnresolved,
			wantReason: StackPlanReasonForkHead,
		},
		{
			name:           "repo full name matching is case-insensitive",
			repoFullName:   "QubitQuilt/Boop",
			defaultBranch:  defaultBranch,
			baseRef:        "feat/1",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "alice", "NONE"),
			},
			wantStatus:    StackPlanResolved,
			wantReason:    StackPlanReasonNone,
			wantRungs:     []int{1},
			wantBottomNum: 1,
		},
		{
			name:           "five-rung chain at depth cap resolves",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/5",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "alice", "MEMBER"),
				makePR(2, "feat/2", "feat/1", "alice", "MEMBER"),
				makePR(3, "feat/3", "feat/2", "alice", "MEMBER"),
				makePR(4, "feat/4", "feat/3", "alice", "MEMBER"),
				makePR(5, "feat/5", "feat/4", "alice", "MEMBER"),
			},
			wantStatus:    StackPlanResolved,
			wantReason:    StackPlanReasonNone,
			wantRungs:     []int{1, 2, 3, 4, 5},
			wantBottomNum: 1,
		},
		{
			name:           "six-rung chain exceeds depth cap (no plan)",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/6",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "alice", "MEMBER"),
				makePR(2, "feat/2", "feat/1", "alice", "MEMBER"),
				makePR(3, "feat/3", "feat/2", "alice", "MEMBER"),
				makePR(4, "feat/4", "feat/3", "alice", "MEMBER"),
				makePR(5, "feat/5", "feat/4", "alice", "MEMBER"),
				makePR(6, "feat/6", "feat/5", "alice", "MEMBER"),
			},
			wantStatus: StackPlanUnresolved,
			wantReason: StackPlanReasonDepthCapExceeded,
		},
		{
			name:           "bottom PR by different login with NONE association is refused",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/2",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "outsider", "NONE"),
				makePR(2, "feat/2", "feat/1", "alice", "MEMBER"),
			},
			wantStatus: StackPlanUnresolved,
			wantReason: StackPlanReasonUntrustedBottomAuthor,
		},
		{
			name:           "bottom PR by different login with CONTRIBUTOR association is refused",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/1",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "outsider", "CONTRIBUTOR"),
			},
			wantStatus: StackPlanUnresolved,
			wantReason: StackPlanReasonUntrustedBottomAuthor,
		},
		{
			name:           "bottom PR by different login with MEMBER association is admitted",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/2",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "teammate", "MEMBER"),
				makePR(2, "feat/2", "feat/1", "alice", "MEMBER"),
			},
			wantStatus:    StackPlanResolved,
			wantReason:    StackPlanReasonNone,
			wantRungs:     []int{1, 2},
			wantBottomNum: 1,
		},
		{
			name:           "bottom PR by different login with OWNER association is admitted",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/1",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "maintainer", "OWNER"),
			},
			wantStatus:    StackPlanResolved,
			wantReason:    StackPlanReasonNone,
			wantRungs:     []int{1},
			wantBottomNum: 1,
		},
		{
			name:           "bottom PR by same author with different casing is admitted",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/1",
			reviewedAuthor: "Alice",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "alice", "NONE"),
			},
			wantStatus:    StackPlanResolved,
			wantReason:    StackPlanReasonNone,
			wantRungs:     []int{1},
			wantBottomNum: 1,
		},
		{
			name:           "empty reviewedAuthor and empty bottom author with NONE is refused",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/1",
			reviewedAuthor: "",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "", "NONE"),
			},
			wantStatus: StackPlanUnresolved,
			wantReason: StackPlanReasonUntrustedBottomAuthor,
		},
		{
			name:           "cycle between two branches is detected",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/a",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/a", "feat/b", "alice", "MEMBER"),
				makePR(2, "feat/b", "feat/a", "alice", "MEMBER"),
			},
			wantStatus: StackPlanUnresolved,
			wantReason: StackPlanReasonCycleDetected,
		},
		{
			name:           "self-loop branch is detected as cycle",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/self",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/self", "feat/self", "alice", "MEMBER"),
			},
			wantStatus: StackPlanUnresolved,
			wantReason: StackPlanReasonCycleDetected,
		},
		{
			name:           "mid-chain break fails closed as broken_chain instead of not_a_stack",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/2",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(2, "feat/2", "release/1.0", "alice", "MEMBER"),
			},
			wantStatus: StackPlanUnresolved,
			wantReason: StackPlanReasonBrokenChain,
		},
		{
			name:           "empty baseRef is not a stack",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "",
			reviewedAuthor: "alice",
			prs:            nil,
			wantStatus:     StackPlanNotAStack,
			wantReason:     StackPlanReasonNone,
		},
		{
			name:           "empty defaultBranch fails closed",
			repoFullName:   repo,
			defaultBranch:  "",
			baseRef:        "feat/1",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "alice", "MEMBER"),
			},
			wantStatus: StackPlanUnresolved,
			wantReason: StackPlanReasonMissingDefaultBranch,
		},
		{
			name:           "unset state (empty string) is treated as open",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/unset-state",
			reviewedAuthor: "alice",
			prs: []StackPR{
				{
					Number:            11,
					State:             "",
					HeadRef:           "feat/unset-state",
					HeadSHA:           "sha-unset-state",
					HeadRepoFullName:  repo,
					BaseRef:           "main",
					AuthorLogin:       "alice",
					AuthorAssociation: "MEMBER",
				},
			},
			wantStatus:    StackPlanResolved,
			wantReason:    StackPlanReasonNone,
			wantRungs:     []int{11},
			wantBottomNum: 11,
		},
		{
			name:           "mixed-case Open state is treated as open",
			repoFullName:   repo,
			defaultBranch:  defaultBranch,
			baseRef:        "feat/mixed-state",
			reviewedAuthor: "alice",
			prs: []StackPR{
				{
					Number:            12,
					State:             "Open",
					HeadRef:           "feat/mixed-state",
					HeadSHA:           "sha-mixed-state",
					HeadRepoFullName:  repo,
					BaseRef:           "main",
					AuthorLogin:       "alice",
					AuthorAssociation: "MEMBER",
				},
			},
			wantStatus:    StackPlanResolved,
			wantReason:    StackPlanReasonNone,
			wantRungs:     []int{12},
			wantBottomNum: 12,
		},
		{
			name:           "empty repoFullName fails closed when a rung matches",
			repoFullName:   "",
			defaultBranch:  defaultBranch,
			baseRef:        "feat/1",
			reviewedAuthor: "alice",
			prs: []StackPR{
				makePR(1, "feat/1", "main", "alice", "MEMBER"),
			},
			wantStatus: StackPlanUnresolved,
			wantReason: StackPlanReasonMissingRepoFullName,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := resolveStackPlan(tc.repoFullName, tc.defaultBranch, tc.baseRef, tc.reviewedAuthor, tc.prs)
			if got.Status != tc.wantStatus {
				t.Fatalf("Status = %q, want %q (reason=%q)", got.Status, tc.wantStatus, got.Reason)
			}
			if got.Reason != tc.wantReason {
				t.Fatalf("Reason = %q, want %q", got.Reason, tc.wantReason)
			}

			if tc.wantStatus != StackPlanResolved {
				if len(got.Rungs) != 0 {
					t.Fatalf("Rungs = %+v, want empty for status %q", got.Rungs, got.Status)
				}
				if got.Bottom != nil {
					t.Fatalf("Bottom = %+v, want nil for status %q", got.Bottom, got.Status)
				}
				return
			}

			prByNum := make(map[int]StackPR, len(tc.prs))
			for _, pr := range tc.prs {
				prByNum[pr.Number] = pr
			}

			var gotNums []int
			for _, r := range got.Rungs {
				gotNums = append(gotNums, r.Number)
				src, ok := prByNum[r.Number]
				if !ok {
					t.Fatalf("resolved rung #%d not found in input prs", r.Number)
				}
				if r.HeadRef != src.HeadRef {
					t.Fatalf("rung #%d HeadRef = %q, want %q", r.Number, r.HeadRef, src.HeadRef)
				}
				if r.HeadSHA == "" || r.HeadSHA != src.HeadSHA {
					t.Fatalf("rung #%d HeadSHA = %q, want %q", r.Number, r.HeadSHA, src.HeadSHA)
				}
				if r.BaseRef != src.BaseRef {
					t.Fatalf("rung #%d BaseRef = %q, want %q", r.Number, r.BaseRef, src.BaseRef)
				}
			}
			if !reflect.DeepEqual(gotNums, tc.wantRungs) {
				t.Fatalf("rung numbers = %v, want %v", gotNums, tc.wantRungs)
			}
			if got.Bottom == nil {
				t.Fatalf("Bottom = nil, want PR #%d", tc.wantBottomNum)
			}
			if got.Bottom.Number != tc.wantBottomNum {
				t.Fatalf("Bottom.Number = %d, want %d", got.Bottom.Number, tc.wantBottomNum)
			}
			if got.Rungs[0].BaseRef != tc.defaultBranch {
				t.Fatalf("Rungs[0].BaseRef = %q, want %q", got.Rungs[0].BaseRef, tc.defaultBranch)
			}
			if got.Rungs[len(got.Rungs)-1].HeadRef != tc.baseRef {
				t.Fatalf("top rung HeadRef = %q, want %q", got.Rungs[len(got.Rungs)-1].HeadRef, tc.baseRef)
			}
		})
	}
}

// Package github wraps the GitHub App auth flow and exposes a small
// surface the webhook handler needs: mint installation tokens (cached)
// and fetch pull requests by number.
package github

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/go-github/v68/github"
)

// IsNotFound reports whether the error is GitHub's "no such
// resource" answer.
//
// The difference matters to the callers that hold durable work: a
// pull request that is gone will never be reviewable, while a
// network failure or a rate limit says nothing about the pull
// request and the work must survive. A revoked INSTALLATION fails
// earlier, at the token, so a 404 here means the pull request (or
// the repository) is no longer visible to this installation.
func IsNotFound(err error) bool {
	var resp *github.ErrorResponse
	if errors.As(err, &resp) {
		return resp.Response != nil && resp.Response.StatusCode == http.StatusNotFound
	}
	return false
}

// Client is bound to a single GitHub App installation. It mints and
// caches its own installation token; safe for concurrent use.
type Client struct {
	m              *Manager
	installationID int64

	mu          sync.Mutex
	cached      *github.Client
	cachedToken string
	expires     time.Time
}

const githubCallTimeout = 5 * time.Second

// repositoryNameRegex permits the characters GitHub allows in a
// repository name. The narrowed-token mint validates against it so an
// operator-maintained profile scope cannot smuggle a path segment or a
// glob into the access-token API call.
var repositoryNameRegex = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)

// newAPIClient builds a go-github client pointed at the Manager's
// resolved base. go-github defaults BaseURL to api.github.com, so
// without this every installation call would ignore the
// configured endpoint — which is why tests used to need a
// Transport that rewrote the host after the fact. Setting the
// exported BaseURL field is the supported way in, and it keeps the
// trailing slash that ResolveReference composition requires.
func (c *Client) newAPIClient(token string) *github.Client {
	client := github.NewClient(c.m.baseHTTP).WithAuthToken(token)
	// Assign the exported field rather than calling
	// WithEnterpriseURLs: that helper appends "api/v3/" to any
	// host that is not api.*, which would rewrite a local stub
	// base into http://localhost:3300/api/v3/. Direct
	// assignment is exact, and Endpoints already guarantees the
	// trailing slash go-github's ResolveReference needs.
	client.BaseURL = c.m.endpoints.APIClientBase()
	return client
}

// installationClient returns a GitHub client authenticated as this
// installation, reusing a cached one if its token is still valid.
func (c *Client) installationClient(ctx context.Context) (*github.Client, error) {
	token, err := c.installationToken(ctx)
	if err != nil {
		return nil, err
	}
	return c.newAPIClient(token), nil
}

// PullRequest fetches a pull request by owner/repo/number and returns
// the head SHA + base ref used to build a Job. State/Merged feed the
// prs fill-in's state mapping (2026-09-17 review: the
// fill-ins hardcoded open, which landed a stale row for a review of
// a merged PR).
//
// BOOP-122 widens the struct with the facts a PR detail header
// renders, all from the same single REST call the fill-ins already
// made — a header that costs five round trips is a header we do
// not render. The count fields (additions, commits, ...) are
// populated only by the single-PR GET, which is the only call this
// client makes.
type PullRequest struct {
	Number        int
	HeadSHA       string
	BaseRef       string
	DefaultBranch string // base.repo.default_branch when present
	Title         string
	State         string // "open" | "closed" from the REST payload
	Merged        bool

	AuthorLogin        string
	AuthorUserID       int64
	AuthorAssociation  string // "OWNER" | "MEMBER" | "CONTRIBUTOR" | "NONE" | ...
	Body               string
	Draft              bool
	Mergeable          *bool  // tri-state: nil when GitHub has not computed it yet
	MergeableState     string // "clean" | "dirty" | "unknown" | ...
	Additions          int
	Deletions          int
	ChangedFiles       int
	Commits            int
	ReviewComments     int
	Labels             []string
	RequestedReviewers []string
	MergedAt           *time.Time
	ClosedAt           *time.Time
	UpdatedAt          *time.Time
	// RepoPrivate is base.repo.private from the REST payload
	// (#462): the visibility the Free-tier gate decides on.
	// A pointer so "GitHub did not say" (nil) stays distinct
	// from "public" (false) — the go-github getter collapses
	// both to false, and the submit gate fails closed on the
	// distinction for the paths that fetch.
	RepoPrivate *bool
}

// FetchPullRequest retrieves the PR's current head SHA and base ref.
func (c *Client) FetchPullRequest(ctx context.Context, owner, repo string, number int) (*PullRequest, error) {
	ctx, cancel := context.WithTimeout(ctx, githubCallTimeout)
	defer cancel()
	client, err := c.installationClient(ctx)
	if err != nil {
		return nil, err
	}
	pr, _, err := client.PullRequests.Get(ctx, owner, repo, number)
	if err != nil {
		return nil, fmt.Errorf("get pull request: %w", err)
	}
	if pr.Head == nil || pr.Head.SHA == nil || pr.Base == nil || pr.Base.Ref == nil {
		return nil, fmt.Errorf("pull request missing head/base fields")
	}
	out := &PullRequest{
		Number:        pr.GetNumber(),
		HeadSHA:       pr.GetHead().GetSHA(),
		BaseRef:       pr.GetBase().GetRef(),
		DefaultBranch: pr.GetBase().GetRepo().GetDefaultBranch(),
		Title:         pr.GetTitle(),
		State:         pr.GetState(),
		Merged:        pr.GetMerged(),

		AuthorLogin:       pr.GetUser().GetLogin(),
		AuthorUserID:      pr.GetUser().GetID(),
		AuthorAssociation: pr.GetAuthorAssociation(),
		Body:              pr.GetBody(),
		Draft:             pr.GetDraft(),
		Mergeable:         pr.Mergeable,
		MergeableState:    pr.GetMergeableState(),
		Additions:         pr.GetAdditions(),
		Deletions:         pr.GetDeletions(),
		ChangedFiles:      pr.GetChangedFiles(),
		Commits:           pr.GetCommits(),
		ReviewComments:    pr.GetReviewComments(),
	}
	for _, l := range pr.Labels {
		out.Labels = append(out.Labels, l.GetName())
	}
	for _, u := range pr.RequestedReviewers {
		out.RequestedReviewers = append(out.RequestedReviewers, u.GetLogin())
	}
	if v := pr.MergedAt; v != nil {
		t := v.Time
		out.MergedAt = &t
	}
	if v := pr.ClosedAt; v != nil {
		t := v.Time
		out.ClosedAt = &t
	}
	if v := pr.UpdatedAt; v != nil {
		t := v.Time
		out.UpdatedAt = &t
	}
	if repo := pr.GetBase().GetRepo(); repo != nil && repo.Private != nil {
		v := *repo.Private
		out.RepoPrivate = &v
	}
	return out, nil
}

// maxOpenPRListPages bounds pagination for ListOpenPullRequests so a
// repository with thousands of open PRs cannot stall webhook delivery.
// Hitting the cap returns an error so stack resolution fails closed
// rather than walking an incomplete PR list.
const maxOpenPRListPages = 5

// OpenPullRequest is the projection of an open pull request that
// stack-plan resolution (#1364) consumes.
type OpenPullRequest struct {
	Number            int
	State             string
	HeadRef           string
	HeadSHA           string
	HeadRepoFullName  string
	BaseRef           string
	BaseSHA           string
	AuthorLogin       string
	AuthorAssociation string
	Title             string
	Body              string
}

// ListOpenPullRequests lists open pull requests in owner/repo,
// projecting the fields needed to resolve a stacked PR chain (#1364).
func (c *Client) ListOpenPullRequests(ctx context.Context, owner, repo string) ([]OpenPullRequest, error) {
	ctx, cancel := context.WithTimeout(ctx, githubCallTimeout)
	defer cancel()
	client, err := c.installationClient(ctx)
	if err != nil {
		return nil, err
	}
	opts := &github.PullRequestListOptions{
		State:       "open",
		ListOptions: github.ListOptions{PerPage: 100},
	}
	var out []OpenPullRequest
	for page := 0; page < maxOpenPRListPages; page++ {
		prs, resp, err := client.PullRequests.List(ctx, owner, repo, opts)
		if err != nil {
			return nil, fmt.Errorf("list open pull requests: %w", err)
		}
		for _, pr := range prs {
			if pr == nil {
				continue
			}
			out = append(out, OpenPullRequest{
				Number:            pr.GetNumber(),
				State:             pr.GetState(),
				HeadRef:           pr.GetHead().GetRef(),
				HeadSHA:           pr.GetHead().GetSHA(),
				HeadRepoFullName:  pr.GetHead().GetRepo().GetFullName(),
				BaseRef:           pr.GetBase().GetRef(),
				BaseSHA:           pr.GetBase().GetSHA(),
				AuthorLogin:       pr.GetUser().GetLogin(),
				AuthorAssociation: pr.GetAuthorAssociation(),
				Title:             pr.GetTitle(),
				Body:              pr.GetBody(),
			})
		}
		if resp == nil || resp.NextPage == 0 {
			return out, nil
		}
		opts.Page = resp.NextPage
	}
	return nil, fmt.Errorf("list open pull requests: exceeded %d-page cap", maxOpenPRListPages)
}

// CommitMeta is the slice of a commit the auto-fix carve-out needs
// (BOOP-162): the commit message (the `Auto-fix: boop` trailer is
// the re-review trigger) and the GitHub account the commit is
// attributed to (the bot-authorship fallback check — a push made
// with an installation token is attributed to the App's bot user).
type CommitMeta struct {
	Message        string
	CommitterLogin string
	CommitterEmail string
	CommitterName  string
}

// FetchCommitMeta retrieves one commit by SHA. One call serves both
// the carve-out's trailer match and its committer fallback.
func (c *Client) FetchCommitMeta(ctx context.Context, owner, repo, sha string) (*CommitMeta, error) {
	ctx, cancel := context.WithTimeout(ctx, githubCallTimeout)
	defer cancel()
	client, err := c.installationClient(ctx)
	if err != nil {
		return nil, err
	}
	commit, _, err := client.Repositories.GetCommit(ctx, owner, repo, sha, nil)
	if err != nil {
		return nil, fmt.Errorf("get commit: %w", err)
	}
	return &CommitMeta{
		Message:        commit.GetCommit().GetMessage(),
		CommitterLogin: commit.GetCommitter().GetLogin(),
		CommitterEmail: commit.GetCommit().GetCommitter().GetEmail(),
		CommitterName:  commit.GetCommit().GetCommitter().GetName(),
	}, nil
}

// GitHubUser is the slice of a GitHub user profile the
// receiver surfaces (the OAuth callback's fetch and the
// BOOP-41 invite-by-login lookup both project onto it).
type GitHubUser struct {
	ID        int64
	Login     string
	AvatarURL string
}

// FetchUserByLogin resolves one GitHub user by login
// (BOOP-41's member invite). Any valid installation token
// can read public profiles, so the per-installation client
// works even though the user is not (yet) a member.
func (c *Client) FetchUserByLogin(ctx context.Context, login string) (*GitHubUser, error) {
	ctx, cancel := context.WithTimeout(ctx, githubCallTimeout)
	defer cancel()
	client, err := c.installationClient(ctx)
	if err != nil {
		return nil, err
	}
	u, _, err := client.Users.Get(ctx, login)
	if err != nil {
		return nil, fmt.Errorf("get user %q: %w", login, err)
	}
	return &GitHubUser{
		ID:        u.GetID(),
		Login:     u.GetLogin(),
		AvatarURL: u.GetAvatarURL(),
	}, nil
}

// AddCommentReaction drops an emoji reaction on an issue or PR comment.
// `content` is one of: "+1", "-1", "laugh", "hooray", "confused",
// "heart", "rocket", "eyes".
func (c *Client) AddCommentReaction(ctx context.Context, owner, repo string, commentID int64, content string) error {
	client, err := c.installationClient(ctx)
	if err != nil {
		return err
	}
	_, _, err = client.Reactions.CreateCommentReaction(ctx, owner, repo, commentID, content)
	return err
}

// PostIssueComment creates a new comment on an issue or PR and returns
// the new comment ID.
func (c *Client) PostIssueComment(ctx context.Context, owner, repo string, issueNumber int, body string) (int64, error) {
	client, err := c.installationClient(ctx)
	if err != nil {
		return 0, err
	}
	comment, _, err := client.Issues.CreateComment(ctx, owner, repo, issueNumber, &github.IssueComment{Body: ptrString(body)})
	if err != nil {
		return 0, err
	}
	return comment.GetID(), nil
}

// priorReviewHeaderRegex matches the headers Boop's runner posts on a
// summary comment, for any review number. Used to count how many
// reviews have already been posted on a PR so the next run can label
// itself #N (or "re-review #N" when N > 1).
//
// Must stay in lockstep with ReviewSummaryHeader and
// apps/runner/src/review-header.ts.
//
//	## Boop review
//	## Boop re-review
//	## Boop re-review #2
//
// The mascot-prefixed legacy shapes (🐾 Boop's review, pre
// 2026-10-07) still match so older PRs' comment cleanup and
// re-review numbering keep working after the copy change.
var priorReviewHeaderRegex = regexp.MustCompile(`(?m)^##\s+(?:🐾\s+Boop's\s+|Boop\s+)(?:re-)?review(?:\s+#\d+)?\b`)

// priorReviewHeadSHARegex matches the hidden SHA marker the runner
// appends to every summary comment. Carries the full head SHA so
// re-reviews can diff the delta from the previously reviewed commit
// instead of the full main..head range. Must stay in lockstep with
// the footer emitted in apps/runner/src/index.mjs:postReview.
//
//	<!-- boop-head-sha: 87bcc09...full 40- or 64-char sha... -->
var priorReviewHeadSHARegex = regexp.MustCompile(`<!--\s*boop-head-sha:\s*([0-9a-f]{7,64})\s*-->`)

// DegradedMarkerPrefix is the wire-format prefix for the hidden
// completeness marker the runner stamps beside boop-head-sha when a
// summary did not complete (BOOP-1128). Kept in sync with
// apps/runner/src/lib/github/markers.ts:DEGRADED_MARKER_PREFIX.
const DegradedMarkerPrefix = "<!-- boop-review-degraded:"

// DegradedMarkerClose is the wire-format close tag for the hidden
// completeness marker. Kept in sync with
// apps/runner/src/lib/github/markers.ts:HTML_COMMENT_CLOSE.
const DegradedMarkerClose = "-->"

// priorReviewDegradedMarkerRegex matches the hidden marker the runner
// stamps beside boop-head-sha when a summary did not complete (BOOP-1128).
// Such a summary is still a prior attempt for #N numbering, but it must
// not anchor the next review's delta: the next review has to cover the
// range the degraded run never actually reviewed. Built from
// DegradedMarkerPrefix so the two spellings cannot drift.
//
//	<!-- boop-review-degraded: <reason> -->
var priorReviewDegradedMarkerRegex = regexp.MustCompile(regexp.QuoteMeta(DegradedMarkerPrefix))

// degradedMarkerDashRunRegex matches runs of two or more dashes in a
// degraded reason, mirroring `/--+/g` in
// apps/runner/src/lib/github/markers.ts:renderDegradedMarker.
var degradedMarkerDashRunRegex = regexp.MustCompile(`--+`)

// RenderDegradedMarker emits the hidden completeness marker for the
// given reason, in the same wire format the runner emits.
// Kept in sync with apps/runner/src/lib/github/markers.ts:renderDegradedMarker.
func RenderDegradedMarker(reason string) string {
	// Sanitize: strip line breaks and > (the close-tag characters) and
	// collapse every run of two or more dashes to "- -", since a
	// single pass of `/--/g` on `---` would leave a trailing `--` behind.
	safe := strings.NewReplacer("\r", " ", "\n", " ", ">", " ").Replace(reason)
	safe = degradedMarkerDashRunRegex.ReplaceAllString(safe, "- -")
	safe = strings.TrimSpace(safe)
	if safe == "" {
		safe = "incomplete"
	}
	return DegradedMarkerPrefix + " " + safe + " " + DegradedMarkerClose
}

// legacyDegradedSummaryText is the placeholder body the runner posted
// before the degraded marker existed (apps/runner/src/lib/experts.ts
// PARTIAL_FAILURE_NARRATE_SUMMARY). Summaries already on disk without
// the marker are still recognized as incomplete.
const legacyDegradedSummaryText = "could not run to completion"

// isDegradedPriorReview reports whether a summary comment declares
// itself incomplete, either through the runner's marker or through the
// legacy placeholder text.
func isDegradedPriorReview(body string) bool {
	return priorReviewDegradedMarkerRegex.MatchString(body) ||
		strings.Contains(body, legacyDegradedSummaryText)
}

// ReviewSummaryHeader is the H2 the runner posts at the top of each
// summary comment. n is 1-based; n <= 1 is the first review.
// Keep identical to apps/runner/src/review-header.ts.
// Copy contract (2026-10-07): plain H2, no mascot.
func ReviewSummaryHeader(n int) string {
	if n <= 1 {
		return "## Boop review"
	}
	return fmt.Sprintf("## Boop re-review #%d", n)
}

// IsBoopReviewSummary reports whether a comment body is a Boop
// review summary (matched on its leading H2 header).
func IsBoopReviewSummary(body string) bool {
	return priorReviewHeaderRegex.MatchString(body)
}

// extractPriorReviewSHA returns the head SHA hidden in a complete
// Boop summary comment, or "" if the marker is absent or the summary
// is degraded (BOOP-1128). Comments that aren't Boop summaries should
// be pre-checked via IsBoopReviewSummary.
func extractPriorReviewSHA(body string) string {
	if isDegradedPriorReview(body) {
		return ""
	}
	m := priorReviewHeadSHARegex.FindStringSubmatch(body)
	if len(m) < 2 {
		return ""
	}
	return m[1]
}

// FetchRepoDefaultBranch returns the repository's default branch
// (e.g. "main", "master", "develop"). Used by the onboarding path
// (BOOP-394) so the init Job's PR_BASE_REF and the tenant_repos
// row's default_branch column carry the same resolved value.
func (c *Client) FetchRepoDefaultBranch(ctx context.Context, owner, repo string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, githubCallTimeout)
	defer cancel()
	client, err := c.installationClient(ctx)
	if err != nil {
		return "", err
	}
	r, _, err := client.Repositories.Get(ctx, owner, repo)
	if err != nil {
		return "", fmt.Errorf("get repository %s/%s: %w", owner, repo, err)
	}
	branch := r.GetDefaultBranch()
	if branch == "" {
		return "main", nil
	}
	return branch, nil
}

// NoHeadSHAFilter opts out of the same-SHA anchor skip when a caller
// has no incoming head SHA to compare (or only needs the prior count).
// Pass this named sentinel rather than a bare "" so the opt-out is
// visible at the call site; the degraded-summary skip still applies.
const NoHeadSHAFilter = ""

// CountPriorReviews returns the number of Boop summary comments
// already on the issue/PR, plus the head SHA of the most recent
// complete one that may anchor the next review's delta (empty when
// there is none). The next review's number is count + 1 — degraded
// summaries still count as prior attempts — while lastReviewedSHA
// lets the next run diff only the delta from that commit instead of
// the full base...head range.
//
// Two skip rules keep the anchor safe (BOOP-1128):
//   - when headSHA is not NoHeadSHAFilter, the anchor is left empty if
//     the MOST RECENT prior summary's boop-head-sha marker equals
//     headSHA, so a same-SHA re-review walks the full range instead
//     of an empty previous...head diff. Known limitation: only that
//     newest marked summary is compared, so a PR reviewed at
//     A -> B -> A returns B as the anchor on the second review of A;
//   - a degraded summary (boop-review-degraded marker, or the legacy
//     "could not run to completion" template) cannot anchor at all,
//     and clears any older anchor so a push after a degraded review
//     covers everything that run never reviewed.
//
// Paginates with a large page size; PRs rarely carry more than a
// handful of reviews, so the cost is negligible.
func (c *Client) CountPriorReviews(ctx context.Context, owner, repo string, issueNumber int, headSHA string) (int, string, error) {
	ctx, cancel := context.WithTimeout(ctx, githubCallTimeout)
	defer cancel()
	client, err := c.installationClient(ctx)
	if err != nil {
		return 0, "", err
	}
	opts := &github.IssueListCommentsOptions{
		ListOptions: github.ListOptions{PerPage: 100},
	}
	count := 0
	lastSHA := ""
	// Newest boop-head-sha across all summaries, including degraded
	// ones: the same-SHA guard compares only this newest marker.
	newestMarkedSHA := ""
	for {
		comments, resp, err := client.Issues.ListComments(ctx, owner, repo, issueNumber, opts)
		if err != nil {
			return 0, "", fmt.Errorf("list comments: %w", err)
		}
		// GitHub returns comments oldest-first; the last Boop summary
		// we see is the most recent prior review.
		for _, comment := range comments {
			body := comment.GetBody()
			if !IsBoopReviewSummary(body) {
				continue
			}
			count++
			if m := priorReviewHeadSHARegex.FindStringSubmatch(body); len(m) >= 2 {
				newestMarkedSHA = m[1]
			}
			if sha := extractPriorReviewSHA(body); sha != "" {
				lastSHA = sha
			} else if isDegradedPriorReview(body) {
				// A newer degraded summary supersedes any older
				// anchor: narrowing from that older SHA would
				// treat the degraded run's range as reviewed.
				lastSHA = ""
			}
		}
		if resp.NextPage == 0 {
			break
		}
		opts.Page = resp.NextPage
	}
	if headSHA != NoHeadSHAFilter && strings.EqualFold(newestMarkedSHA, headSHA) {
		lastSHA = ""
	}
	return count, lastSHA, nil
}

// UpdateIssueComment edits an existing issue/PR comment in place.
func (c *Client) UpdateIssueComment(ctx context.Context, owner, repo string, commentID int64, body string) error {
	client, err := c.installationClient(ctx)
	if err != nil {
		return err
	}
	_, _, err = client.Issues.EditComment(ctx, owner, repo, commentID, &github.IssueComment{Body: ptrString(body)})
	return err
}

func ptrString(s string) *string { return &s }

// CreateNarrowedInstallationToken mints a one-hour installation token
// for this installation, narrowed to the given permissions (and to the
// named repositories, when repositories is non-empty: names only,
// never owner/repo pairs — go-github passes them to GitHub as the
// token's repository filter).
//
// Unlike installationClient's token this does NOT populate the
// receiver's shared cache: the cached token is the receiver's own
// full-scope credential for management calls, and a per-Job narrowed
// token must never be mistaken for it. Every call mints fresh, which
// is what a per-Job credential wants — one mint per Job.
//
// A nil or empty permission set is refused: a token with no
// permissions would fail the Job it was minted for, and a name with no
// access level is a caller bug, not a scope GitHub can grant.
func (c *Client) CreateNarrowedInstallationToken(ctx context.Context, permissions map[string]string, repositories []string) (string, error) {
	for name, access := range permissions {
		if access != "read" && access != "write" {
			return "", fmt.Errorf("narrowed token: permission %q has access %q, want read or write", name, access)
		}
	}
	if len(permissions) == 0 {
		// A token with no permission entries is a full-scope token to
		// GitHub. Refuse rather than silently mint the widest
		// credential the App can produce.
		return "", fmt.Errorf("narrowed token: no permission set declared")
	}
	for _, repo := range repositories {
		if !repositoryNameRegex.MatchString(repo) {
			return "", fmt.Errorf("narrowed token: repository name %q is not a valid reference", repo)
		}
	}
	jwtStr, err := c.m.appJWT(time.Now())
	if err != nil {
		return "", fmt.Errorf("mint app JWT: %w", err)
	}
	app := c.newAPIClient(jwtStr)
	perms, err := installationPermissions(permissions)
	if err != nil {
		return "", err
	}
	opts := &github.InstallationTokenOptions{Permissions: perms}
	if len(repositories) > 0 {
		opts.Repositories = repositories
	}
	tok, _, err := app.Apps.CreateInstallationToken(ctx, c.installationID, opts)
	if err != nil {
		return "", fmt.Errorf("create narrowed installation token: %w", err)
	}
	return tok.GetToken(), nil
}

// installationPermissions maps the profile's permission set — a
// permission name → access level JSON object, exactly what the
// profiles table stores — onto go-github's typed struct by json tag.
// A name the library does not know is refused: the receiver never
// mints a permission set it cannot name, and an operator moving the
// profile row past what this App can hold fails loudly at mint time
// instead of GitHub silently dropping the permission.
func installationPermissions(permissions map[string]string) (*github.InstallationPermissions, error) {
	perms := &github.InstallationPermissions{}
	v := reflect.ValueOf(perms).Elem()
	t := v.Type()
	known := make(map[string]int, t.NumField())
	for i := 0; i < t.NumField(); i++ {
		tag := strings.Split(t.Field(i).Tag.Get("json"), ",")[0]
		if tag == "" || tag == "-" {
			continue
		}
		known[tag] = i
	}
	for name, access := range permissions {
		idx, ok := known[name]
		if !ok {
			return nil, fmt.Errorf("narrowed token: permission %q is not a permission GitHub reports for an installation", name)
		}
		field := v.Field(idx)
		switch field.Kind() {
		case reflect.Pointer:
			if field.Type().Elem().Kind() != reflect.String {
				return nil, fmt.Errorf("narrowed token: permission %q maps to a non-string field", name)
			}
			field.Set(reflect.ValueOf(&access))
		default:
			return nil, fmt.Errorf("narrowed token: permission %q maps to kind %s, want pointer to string", name, field.Kind())
		}
	}
	return perms, nil
}

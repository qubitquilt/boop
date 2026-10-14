package github

// BOOP-125: the receiver's first GraphQL caller.
//
// A correction to the ticket's premise, recorded here so it does
// not get re-tried: go-github v68 ships no GraphQL client —
// verified against the module source. The minimal caller below
// is hand-rolled instead, and it keeps the rule the ticket
// actually cared about: the URL is derived from Endpoints
// (GraphQLURL), never inlined, and the transport is the
// Manager's shared baseHTTP so tests point one httptest server
// at both the REST and GraphQL surfaces.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"
)

// ReviewThread is one review thread's slice of GitHub state: the
// GraphQL node id resolveReviewThread takes, whether GitHub
// already shows it resolved, and the REST comment ids inside it
// — the join key between findings.posted_comment_id and the
// thread, which is the whole reason this caller exists.
type ReviewThread struct {
	NodeID     string
	IsResolved bool
	CommentIDs []int64
}

// graphqlRequest is the wire shape of a GraphQL POST.
type graphqlRequest struct {
	Query     string         `json:"query"`
	Variables map[string]any `json:"variables,omitempty"`
}

// graphqlEnvelope is the response envelope. GitHub reports
// per-item failures in `errors` alongside a possibly-partial
// `data`; both are checked.
type graphqlEnvelope struct {
	Data   json.RawMessage `json:"data"`
	Errors []struct {
		Message string `json:"message"`
	} `json:"errors"`
}

// installationToken returns the installation's raw token, sharing
// the cache installationClient built. The token string (not the
// go-github client) is what the GraphQL caller authenticates
// with — go-github has no GraphQL surface to borrow.
func (c *Client) installationToken(ctx context.Context) (string, error) {
	c.mu.Lock()
	if c.cachedToken != "" && time.Until(c.expires) > tokenTTLRefresh {
		defer c.mu.Unlock()
		return c.cachedToken, nil
	}
	c.mu.Unlock()

	jwtStr, err := c.m.appJWT(time.Now())
	if err != nil {
		return "", fmt.Errorf("mint app JWT: %w", err)
	}
	app := c.newAPIClient(jwtStr)
	tok, _, err := app.Apps.CreateInstallationToken(ctx, c.installationID, nil)
	if err != nil {
		return "", fmt.Errorf("create installation token: %w", err)
	}

	c.mu.Lock()
	c.cached = c.newAPIClient(tok.GetToken())
	c.cachedToken = tok.GetToken()
	c.expires = tok.GetExpiresAt().Time
	c.mu.Unlock()

	return c.cachedToken, nil
}

// graphql runs one GraphQL document and decodes `data` into out.
// A non-2xx, a transport failure, or a GraphQL-level error is a
// wrapped error; the caller decides whether that matters.
func (c *Client) graphql(ctx context.Context, token, query string, vars map[string]any, out any) error {
	body, err := json.Marshal(graphqlRequest{Query: query, Variables: vars})
	if err != nil {
		return fmt.Errorf("graphql encode: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.m.endpoints.GraphQLURL(), bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("graphql request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	res, err := c.m.baseHTTP.Do(req)
	if err != nil {
		return fmt.Errorf("graphql do: %w", err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return fmt.Errorf("graphql read: %w", err)
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("graphql: status %d: %s", res.StatusCode, truncateForLog(raw, 200))
	}
	var env graphqlEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return fmt.Errorf("graphql decode envelope: %w", err)
	}
	if len(env.Errors) > 0 {
		return fmt.Errorf("graphql: %s", env.Errors[0].Message)
	}
	if len(env.Data) == 0 {
		return fmt.Errorf("graphql: empty data")
	}
	if err := json.Unmarshal(env.Data, out); err != nil {
		return fmt.Errorf("graphql decode data: %w", err)
	}
	return nil
}

// truncateForLog bounds an error body so a GraphQL failure log
// cannot carry the whole response.
func truncateForLog(b []byte, n int) string {
	if len(b) > n {
		return string(b[:n]) + "…"
	}
	return string(b)
}

// listReviewThreadsQuery walks one PR's review threads. Comments
// are capped at 50 per thread: a review thread's inline comments
// are the finding plus its reply chain, and the join key is the
// first posted comment anyway.
const listReviewThreadsQuery = `query($owner:String!,$name:String!,$number:Int!,$after:String){
	repository(owner:$owner,name:$name){
		pullRequest(number:$number){
			reviewThreads(first:100,after:$after){
				pageInfo{ hasNextPage endCursor }
				nodes{
					id
					isResolved
					comments(first:50){ nodes{ databaseId } }
				}
			}
		}
	}
}`

type listReviewThreadsResponse struct {
	Repository struct {
		PullRequest struct {
			ReviewThreads struct {
				PageInfo struct {
					HasNextPage bool   `json:"hasNextPage"`
					EndCursor   string `json:"endCursor"`
				} `json:"pageInfo"`
				Nodes []struct {
					ID         string `json:"id"`
					IsResolved bool   `json:"isResolved"`
					Comments   struct {
						Nodes []struct {
							DatabaseID int64 `json:"databaseId"`
						} `json:"nodes"`
					} `json:"comments"`
				} `json:"nodes"`
			} `json:"reviewThreads"`
		} `json:"pullRequest"`
	} `json:"repository"`
}

// ListReviewThreads returns every review thread on the PR,
// paginated. Bounded at 10 pages (1000 threads) — a PR with more
// review threads than that has problems GraphQL cannot fix, and
// an unbounded loop behind a webhook request path is worse than
// a truncated map.
func (c *Client) ListReviewThreads(ctx context.Context, owner, repo string, number int) ([]ReviewThread, error) {
	token, err := c.installationToken(ctx)
	if err != nil {
		return nil, err
	}
	var out []ReviewThread
	after := ""
	for page := 0; page < 10; page++ {
		vars := map[string]any{"owner": owner, "name": repo, "number": number}
		if after != "" {
			vars["after"] = after
		}
		var resp listReviewThreadsResponse
		if err := c.graphql(ctx, token, listReviewThreadsQuery, vars, &resp); err != nil {
			return nil, err
		}
		for _, n := range resp.Repository.PullRequest.ReviewThreads.Nodes {
			t := ReviewThread{NodeID: n.ID, IsResolved: n.IsResolved}
			for _, cm := range n.Comments.Nodes {
				t.CommentIDs = append(t.CommentIDs, cm.DatabaseID)
			}
			out = append(out, t)
		}
		if !resp.Repository.PullRequest.ReviewThreads.PageInfo.HasNextPage {
			break
		}
		after = resp.Repository.PullRequest.ReviewThreads.PageInfo.EndCursor
	}
	return out, nil
}

// resolveReviewThreadMutation resolves one thread by node id.
// The response's isResolved is the retry-safe answer: a retry
// after a partial failure reads true without a second mutation
// having to succeed.
const resolveReviewThreadMutation = `mutation($thread:ID!){
	resolveReviewThread(input:{threadId:$thread}){
		thread{ id isResolved }
	}
}`

type resolveReviewThreadResponse struct {
	ResolveReviewThread struct {
		Thread struct {
			ID         string `json:"id"`
			IsResolved bool   `json:"isResolved"`
		} `json:"thread"`
	} `json:"resolveReviewThread"`
}

// ResolveReviewThread marks one review thread resolved. The
// returned bool is GitHub's own isResolved, so an
// already-resolved thread answers true rather than erroring —
// the retry path must not treat "someone resolved it first" as
// a failure.
func (c *Client) ResolveReviewThread(ctx context.Context, threadNodeID string) (bool, error) {
	token, err := c.installationToken(ctx)
	if err != nil {
		return false, err
	}
	var resp resolveReviewThreadResponse
	if err := c.graphql(ctx, token, resolveReviewThreadMutation, map[string]any{"thread": threadNodeID}, &resp); err != nil {
		return false, err
	}
	return resp.ResolveReviewThread.Thread.IsResolved, nil
}

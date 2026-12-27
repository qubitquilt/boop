"use client";

import Link from "next/link";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Checkbox,
  EmptyState,
  Input,
  Label,
  PageContainer,
  PR_STATUS_LABELS,
  PrStatusBadge,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type {
  PRsResponse,
  TrackedPRReviewStatus,
} from "@boop/api-client/tenant";
import {
  ReviewTriggerNotice,
  useReviewTrigger,
} from "@/app/_components/review-trigger";
import { tenantApi } from "@/lib/client-api";
import { LocalTime } from "@/app/_components/local-time";
import { tenantActionError } from "@/lib/action-error";
import { PR_STATE_LABELS } from "@/lib/pr-state";
import { useCursorFeed } from "@/lib/use-cursor-feed";
import { FeedList } from "@/app/_components/feed-list";

/**
 * The PR feed's client view: the toolbar, the two responsive row
 * layouts, the review-now trigger, and cursor pagination. BOOP-479:
 * the first page arrives rendered by the server page with the default
 * filters, so this component mounts with rows on screen; it fetches
 * only when a filter changes (debounced) or the reader pages forward.
 */

// The filter options are the badge labels, not a second copy. A
// relabel in PRStatusBadge cannot leave the filter saying the old word.
const STATUS_OPTIONS: { value: TrackedPRReviewStatus; label: string }[] = (
  Object.keys(PR_STATUS_LABELS) as TrackedPRReviewStatus[]
).map((value) => ({ value, label: PR_STATUS_LABELS[value] }));

type PrQuery = {
  repo: string;
  status: TrackedPRReviewStatus | "";
  mine: boolean;
  triggeredByMe: boolean;
};

const initialQuery: PrQuery = {
  repo: "",
  status: "",
  mine: false,
  triggeredByMe: false,
};

function queryToKey(query: PrQuery): string {
  const params = new URLSearchParams();
  if (query.repo) params.set("repo", query.repo);
  if (query.status) params.set("status", query.status);
  if (query.mine) params.set("mine", "true");
  if (query.triggeredByMe) params.set("triggered_by", "true");
  return params.toString();
}

export function PrsView({
  slug,
  initialPrs,
  initialCursor,
  initialError,
}: {
  slug: string;
  initialPrs: PRsResponse["prs"];
  initialCursor: string | null;
  initialError: string | null;
}) {
  const { pendingKey, notice, trigger } = useReviewTrigger(slug);

  const {
    query,
    setQuery,
    clear: clearFilters,
    items: prs,
    cursor,
    error,
    loading,
    reload,
    loadMore,
  } = useCursorFeed<PRsResponse["prs"][number], PrQuery>({
    initialItems: initialPrs,
    initialCursor,
    initialError,
    initialQuery,
    identity: slug,
    queryToKey,
    fetchPage: async (snapshot, nextCursor) => {
      const q = new URLSearchParams(queryToKey(snapshot));
      q.set("limit", "25");
      if (nextCursor) q.set("cursor", nextCursor);
      const body = await tenantApi().tenantPRs(slug, q.toString());
      return { items: body.prs, nextCursor: body.next_cursor ?? null };
    },
    errorFor: (e) => tenantActionError(e, "load pull requests"),
  });
  const { repo, status, mine, triggeredByMe } = query;
  const hasFilters = Boolean(repo || status || mine || triggeredByMe);

  async function reviewNow(pr: PRsResponse["prs"][number]) {
    const ok = await trigger(pr.owner, pr.repo, pr.pr_number);
    if (ok) reload();
  }

  return (
    <PageContainer gap="gap-4">
      <ReviewTriggerNotice notice={notice} slug={slug} />
      {error ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            {error}
            <Button variant="secondary" size="sm" onClick={reload}>
              Try again
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Review queue"
            subtitle={
              loading && prs.length === 0
                ? "Loading…"
                : `${prs.length} ${cursor ? "+ more" : "total"}`
            }
          />
        }
        actions={
          hasFilters ? (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              Clear filters
            </Button>
          ) : undefined
        }
      >
        <div className="flex flex-wrap items-center gap-2 pb-4">
          <Input
            placeholder="Filter by repo"
            value={repo}
            onChange={(e) => {
              const value = e.target.value;
              setQuery((q) => ({ ...q, repo: value }));
            }}
            aria-label="Filter by repo"
            className="w-full sm:w-[220px]"
          />
          <Select
            value={status || "all"}
            onValueChange={(v) =>
              setQuery((q) => ({
                ...q,
                status: v === "all" ? "" : (v as TrackedPRReviewStatus),
              }))
            }
          >
            <SelectTrigger
              aria-label="Filter by review status"
              className="w-full sm:w-[180px]"
            >
              <SelectValue placeholder="All statuses" />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="all">All statuses</SelectItem>
                {STATUS_OPTIONS.map((s) => (
                  <SelectItem key={s.value} value={s.value}>
                    {s.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          <div className="flex items-center gap-2">
            <Checkbox
              id="pr-filter-mine"
              checked={mine}
              onCheckedChange={(v) =>
                setQuery((q) => ({ ...q, mine: v === true }))
              }
            />
            <Label htmlFor="pr-filter-mine" className="text-sm font-normal">
              My PRs
            </Label>
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id="pr-filter-triggered"
              checked={triggeredByMe}
              onCheckedChange={(v) =>
                setQuery((q) => ({ ...q, triggeredByMe: v === true }))
              }
            />
            <Label
              htmlFor="pr-filter-triggered"
              className="text-sm font-normal"
            >
              Triggered by me
            </Label>
          </div>
        </div>

        {loading && prs.length === 0 ? (
          <div className="flex flex-col gap-2" aria-busy>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-14 w-full" />
            ))}
          </div>
        ) : prs.length === 0 ? (
          <EmptyState
            title={
              hasFilters ? "No PRs match these filters." : "No PRs tracked yet."
            }
            description={
              hasFilters
                ? "Clear the filters to see every tracked PR."
                : "Open a pull request in a repository with the BoopPr GitHub App installed."
            }
            action={
              hasFilters ? (
                <Button variant="ghost" onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : (
                <Link
                  href={`/t/${encodeURIComponent(slug)}/settings/repos`}
                  className="text-sm font-medium text-link underline-offset-4 hover:underline"
                >
                  Check connected repositories
                </Link>
              )
            }
          />
        ) : (
          <FeedList
            rows={prs}
            rowKey={(pr) => `${pr.owner}/${pr.repo}#${pr.pr_number}`}
            tableClassName="min-w-[760px]"
            columns={[
              {
                key: "pr",
                header: "PR",
                className: "min-w-[260px]",
                render: (pr, _index, layout) => {
                  const key = `${pr.owner}/${pr.repo}#${pr.pr_number}`;
                  return (
                    <>
                      <Link
                        href={`/t/${encodeURIComponent(slug)}/prs/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}/${pr.pr_number}`}
                        className={
                          layout === "desktop"
                            ? "block max-w-[420px] truncate font-medium text-foreground hover:underline"
                            : "hover:underline"
                        }
                      >
                        {pr.title || key}
                      </Link>
                      <span className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                        {key}
                        <Badge variant="outline" title="GitHub state">
                          {PR_STATE_LABELS[pr.state]}
                        </Badge>
                      </span>
                    </>
                  );
                },
              },
              {
                key: "author",
                header: "Author",
                render: (pr) => (pr.author_login ? `@${pr.author_login}` : "-"),
              },
              {
                key: "review",
                header: "Review",
                render: (pr) => <PrStatusBadge status={pr.review_status} />,
              },
              {
                key: "last-seen",
                header: "Last seen",
                className:
                  "text-[length:var(--boop-font-size-xs)] text-muted-foreground",
                render: (pr) => <LocalTime iso={pr.last_seen_at} />,
              },
              {
                key: "triggered-by",
                header: "Triggered by",
                render: (pr) =>
                  pr.triggered_by_login ? `@${pr.triggered_by_login}` : "-",
              },
              {
                key: "action",
                header: "Action",
                className: "text-right",
                headerClassName: "text-right",
                render: (pr, index, layout) => {
                  const key = `${pr.owner}/${pr.repo}#${pr.pr_number}`;
                  const reasonId = `review-now-reason-${layout === "mobile" ? "card" : "row"}-${index}`;
                  return (
                    <div
                      className={`flex flex-col gap-1 ${layout === "mobile" ? "items-start" : "items-end"}`}
                    >
                      <Button
                        size="sm"
                        disabled={pendingKey !== null || pr.state !== "open"}
                        aria-describedby={
                          pr.state !== "open" ? reasonId : undefined
                        }
                        onClick={() => void reviewNow(pr)}
                      >
                        {pendingKey === key ? "Queuing…" : "Review now"}
                      </Button>
                      {pr.state !== "open" ? (
                        <span
                          id={reasonId}
                          className="text-xs text-muted-foreground"
                        >
                          Only open pull requests can be reviewed.
                        </span>
                      ) : null}
                    </div>
                  );
                },
              },
            ]}
          />
        )}
      </Surface>

      <div className="flex justify-end">
        {cursor ? (
          <Button disabled={loading} onClick={loadMore}>
            {loading ? "Loading…" : "Load more"}
          </Button>
        ) : prs.length > 0 ? (
          <p className="text-sm text-muted-foreground">End of list</p>
        ) : null}
      </div>
    </PageContainer>
  );
}

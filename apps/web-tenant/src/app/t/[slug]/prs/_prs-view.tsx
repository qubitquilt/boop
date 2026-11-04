"use client";

import { useState } from "react";
import Link from "next/link";
import {
  Alert,
  AlertDescription,
  Badge,
  Bleed,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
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
import { usePagedList } from "@/lib/use-paged-list";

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
  const [repo, setRepo] = useState("");
  const [status, setStatus] = useState<TrackedPRReviewStatus | "">("");
  const [mine, setMine] = useState(false);
  const [triggeredByMe, setTriggeredByMe] = useState(false);

  const { pendingKey, notice, trigger } = useReviewTrigger(slug);

  const hasFilters = Boolean(repo || status || mine || triggeredByMe);

  const query = new URLSearchParams();
  if (repo) query.set("repo", repo);
  if (status) query.set("status", status);
  if (mine) query.set("mine", "true");
  if (triggeredByMe) query.set("triggered_by", "true");

  const {
    items: prs,
    cursor,
    error,
    loading,
    reload,
    loadMore,
  } = usePagedList<PRsResponse["prs"][number]>({
    initialItems: initialPrs,
    initialCursor,
    initialError,
    queryKey: query.toString(),
    fetchPage: async (nextCursor) => {
      const q = new URLSearchParams(query);
      q.set("limit", "25");
      if (nextCursor) q.set("cursor", nextCursor);
      const body = await tenantApi().tenantPRs(slug, q.toString());
      return { items: body.prs, nextCursor: body.next_cursor ?? null };
    },
    errorFor: (e) => tenantActionError(e, "load pull requests"),
  });

  function clearFilters() {
    setRepo("");
    setStatus("");
    setMine(false);
    setTriggeredByMe(false);
  }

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
            <Button
              variant="secondary"
              size="sm"
              onClick={reload}
            >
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
            onChange={(e) => setRepo(e.target.value)}
            aria-label="Filter by repo"
            className="w-full sm:w-[220px]"
          />
          <Select
            value={status || "all"}
            onValueChange={(v) =>
              setStatus(v === "all" ? "" : (v as TrackedPRReviewStatus))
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
              onCheckedChange={(v) => setMine(v === true)}
            />
            <Label htmlFor="pr-filter-mine" className="text-sm font-normal">
              My PRs
            </Label>
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id="pr-filter-triggered"
              checked={triggeredByMe}
              onCheckedChange={(v) => setTriggeredByMe(v === true)}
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
                : "Open a pull request in a repo with the BoopPr app installed, or trigger a review from the runs feed."
            }
            action={
              hasFilters ? (
                <Button variant="ghost" onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            {/* Mobile: the title is the first line. A 6-column grid
                squeezed into 330px drops the title track to zero, which
                is exactly the bug this layout replaces. */}
            <div className="flex flex-col gap-2 min-[900px]:hidden">
              {prs.map((pr, i) => {
                const key = `${pr.owner}/${pr.repo}#${pr.pr_number}`;
                return (
                  <Card key={key}>
                    <CardHeader>
                      <CardTitle className="text-sm leading-snug">
                        <Link
                          href={`/t/${encodeURIComponent(slug)}/prs/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}/${pr.pr_number}`}
                          className="hover:underline"
                        >
                          {pr.title || key}
                        </Link>
                      </CardTitle>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <PrStatusBadge status={pr.review_status} />
                        <Badge variant="outline" title="GitHub state">
                          {PR_STATE_LABELS[pr.state]}
                        </Badge>
                      </div>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-1 text-sm">
                      <span className="font-mono text-xs text-muted-foreground">
                        {pr.owner}/{pr.repo}#{pr.pr_number}
                      </span>
                      <span className="text-muted-foreground">
                        {pr.author_login
                          ? `@${pr.author_login}`
                          : "Unknown author"}
                        {" · "}
                        Last seen <LocalTime iso={pr.last_seen_at} />
                      </span>
                      {pr.triggered_by_login ? (
                        <span className="text-muted-foreground">
                          Triggered by @{pr.triggered_by_login}
                        </span>
                      ) : null}
                    </CardContent>
                    <CardFooter>
                      <div className="flex flex-col items-start gap-1">
                        <Button
                          size="sm"
                          disabled={pendingKey !== null || pr.state !== "open"}
                          aria-describedby={
                            pr.state !== "open"
                              ? `review-now-reason-card-${i}`
                              : undefined
                          }
                          onClick={() => void reviewNow(pr)}
                        >
                          {pendingKey === key ? "Queuing…" : "Review now"}
                        </Button>
                        {pr.state !== "open" ? (
                          <span
                            id={`review-now-reason-card-${i}`}
                            className="text-xs text-muted-foreground"
                          >
                            Only open pull requests can be reviewed.
                          </span>
                        ) : null}
                      </div>
                    </CardFooter>
                  </Card>
                );
              })}
            </div>

            <div className="hidden min-[900px]:block">
              <Bleed>
                <Table className="min-w-[760px]">
                  <TableHeader>
                    <TableRow>
                      <TableHead>PR</TableHead>
                      <TableHead>Author</TableHead>
                      <TableHead>Review</TableHead>
                      <TableHead>Last seen</TableHead>
                      <TableHead>Triggered by</TableHead>
                      <TableHead className="text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {prs.map((pr, i) => {
                      const key = `${pr.owner}/${pr.repo}#${pr.pr_number}`;
                      return (
                        <TableRow key={key}>
                          <TableCell className="min-w-[260px]">
                            <Link
                              href={`/t/${encodeURIComponent(slug)}/prs/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}/${pr.pr_number}`}
                              className="block max-w-[420px] truncate font-medium text-foreground hover:underline"
                            >
                              {pr.title || key}
                            </Link>
                            <span className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                              {pr.owner}/{pr.repo}#{pr.pr_number}
                              <Badge variant="outline" title="GitHub state">
                                {PR_STATE_LABELS[pr.state]}
                              </Badge>
                            </span>
                          </TableCell>
                          <TableCell>
                            {pr.author_login ? `@${pr.author_login}` : "-"}
                          </TableCell>
                          <TableCell>
                            <PrStatusBadge status={pr.review_status} />
                          </TableCell>
                          <TableCell className="text-[length:var(--boop-font-size-xs)] text-muted-foreground">
                            <LocalTime iso={pr.last_seen_at} />
                          </TableCell>
                          <TableCell>
                            {pr.triggered_by_login
                              ? `@${pr.triggered_by_login}`
                              : "-"}
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex flex-col items-end gap-1">
                              <Button
                                size="sm"
                                disabled={
                                  pendingKey !== null || pr.state !== "open"
                                }
                                aria-describedby={
                                  pr.state !== "open"
                                    ? `review-now-reason-row-${i}`
                                    : undefined
                                }
                                onClick={() => void reviewNow(pr)}
                              >
                                {pendingKey === key ? "Queuing…" : "Review now"}
                              </Button>
                              {pr.state !== "open" ? (
                                <span
                                  id={`review-now-reason-row-${i}`}
                                  className="text-right text-xs text-muted-foreground"
                                >
                                  Only open pull requests can be reviewed.
                                </span>
                              ) : null}
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </Bleed>
            </div>
          </>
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

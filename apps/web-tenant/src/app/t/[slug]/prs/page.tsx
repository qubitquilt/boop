"use client";

import { useCallback, useEffect, useState, use } from "react";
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
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";
import { decodeUrlSegment } from "@boop/ui/lib/url";

/**
 * The PR feed is the tenant's work queue. The PR title is the row's
 * heading; owner/repo#N is the subtitle. Review state is Boop's axis,
 * GitHub state is a quiet chip, and the action is always the same:
 * review this PR now.
 *
 * Two layouts ship from one dataset: the semantic table for >=900px and
 * a card list below it. A bare `fr` track beside fixed tracks collapses
 * to zero on a phone and hid the PR title entirely; the card list is
 * the fix, not a wider scroll container.
 */

const STATUS_OPTIONS: { value: TrackedPRReviewStatus; label: string }[] = [
  { value: "none", label: "Not reviewed" },
  { value: "in_flight", label: "In flight" },
  { value: "reviewed", label: "Reviewed" },
  { value: "skipped", label: "Skipped" },
  { value: "failed", label: "Failed" },
];

const STATE_LABEL: Record<"open" | "closed" | "merged", string> = {
  open: "Open",
  closed: "Closed",
  merged: "Merged",
};

export default function TenantPRsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [repo, setRepo] = useState("");
  const [status, setStatus] = useState<TrackedPRReviewStatus | "">("");
  const [mine, setMine] = useState(false);
  const [triggeredByMe, setTriggeredByMe] = useState(false);

  const [prs, setPrs] = useState<PRsResponse["prs"]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reviewBusy, setReviewBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [runLink, setRunLink] = useState<string | null>(null);

  const hasFilters = Boolean(repo || status || mine || triggeredByMe);

  const load = useCallback(
    async (nextCursor: string | null, append: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const q = new URLSearchParams();
        if (repo) q.set("repo", repo);
        if (status) q.set("status", status);
        if (mine) q.set("mine", "true");
        if (triggeredByMe) q.set("triggered_by", "true");
        q.set("limit", "25");
        if (nextCursor) q.set("cursor", nextCursor);
        const body = await tenantApi().tenantPRs(slug, q.toString());
        setPrs((prev) => (append ? [...prev, ...body.prs] : body.prs));
        setCursor(body.next_cursor ?? null);
      } catch (e) {
        setError(
          e instanceof BoopApiError ? `load failed (${e.status})` : String(e),
        );
      } finally {
        setLoading(false);
      }
    },
    [slug, repo, status, mine, triggeredByMe],
  );

  useEffect(() => {
    const t = setTimeout(() => void load(null, false), 150);
    return () => clearTimeout(t);
  }, [load]);

  function clearFilters() {
    setRepo("");
    setStatus("");
    setMine(false);
    setTriggeredByMe(false);
  }

  async function reviewNow(owner: string, repoName: string, number: number) {
    const key = `${owner}/${repoName}#${number}`;
    setReviewBusy(key);
    setNotice(null);
    setRunLink(null);
    try {
      const res = await tenantApi().triggerReview(slug, owner, repoName, number);
      setRunLink(res.run_id ?? null);
      setNotice({ kind: "ok", text: `Review queued (${res.status ?? "accepted"})` });
      void load(null, false);
    } catch (e) {
      if (e instanceof BoopApiError && e.status === 429) {
        setNotice({
          kind: "err",
          text: "Rate limited — this workspace is at its on-demand review limit for now. Try again later.",
        });
      } else if (e instanceof BoopApiError && e.status === 409) {
        setNotice({
          kind: "err",
          text: "This commit is already queued or reviewed.",
        });
      } else {
        setNotice({
          kind: "err",
          text: e instanceof BoopApiError ? `Review could not be queued (${e.status}).` : String(e),
        });
      }
    } finally {
      setReviewBusy(null);
    }
  }

  return (
    <PageContainer gap="gap-4">
      {notice ? (
        <Alert
          role={notice.kind === "err" ? "alert" : "status"}
          variant={notice.kind === "err" ? "destructive" : "default"}
        >
          <AlertDescription className={notice.kind === "err" ? undefined : "text-status-succeeded-fg"}>
            {notice.text}
            {runLink ? (
              <>
                {" "}
                <Link
                  href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runLink)}`}
                  className="font-medium underline underline-offset-4"
                >
                  View run
                </Link>
              </>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>Could not load pull requests: {error}</AlertDescription>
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
            onValueChange={(v) => setStatus(v === "all" ? "" : (v as TrackedPRReviewStatus))}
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
            <Label htmlFor="pr-filter-triggered" className="text-sm font-normal">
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
            title={hasFilters ? "No PRs match these filters." : "No PRs tracked yet."}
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
              {prs.map((pr) => {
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
                          {STATE_LABEL[pr.state]}
                        </Badge>
                      </div>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-1 text-sm">
                      <span className="font-mono text-xs text-muted-foreground">
                        {pr.owner}/{pr.repo}#{pr.pr_number}
                      </span>
                      <span className="text-muted-foreground">
                        {pr.author_login ? `@${pr.author_login}` : "Unknown author"}
                        {" · "}
                        Last seen {fmtDateTime(pr.last_seen_at)}
                      </span>
                      {pr.triggered_by_login ? (
                        <span className="text-muted-foreground">
                          Triggered by @{pr.triggered_by_login}
                        </span>
                      ) : null}
                    </CardContent>
                    <CardFooter>
                      <Button
                        size="sm"
                        disabled={reviewBusy !== null || pr.state !== "open"}
                        title={
                          pr.state === "open"
                            ? undefined
                            : "Only open pull requests can be reviewed."
                        }
                        onClick={() => void reviewNow(pr.owner, pr.repo, pr.pr_number)}
                      >
                        {reviewBusy === key ? "Queuing…" : "Review now"}
                      </Button>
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
                    {prs.map((pr) => {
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
                                {STATE_LABEL[pr.state]}
                              </Badge>
                            </span>
                          </TableCell>
                          <TableCell>
                            {pr.author_login ? `@${pr.author_login}` : "—"}
                          </TableCell>
                          <TableCell>
                            <PrStatusBadge status={pr.review_status} />
                          </TableCell>
                          <TableCell className="text-[length:var(--boop-font-size-xs)] text-muted-foreground">
                            {fmtDateTime(pr.last_seen_at)}
                          </TableCell>
                          <TableCell>
                            {pr.triggered_by_login ? `@${pr.triggered_by_login}` : "—"}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              size="sm"
                              disabled={reviewBusy !== null || pr.state !== "open"}
                              title={
                                pr.state === "open"
                                  ? undefined
                                  : "Only open pull requests can be reviewed."
                              }
                              onClick={() => void reviewNow(pr.owner, pr.repo, pr.pr_number)}
                            >
                              {reviewBusy === key ? "Queuing…" : "Review now"}
                            </Button>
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
          <Button disabled={loading} onClick={() => void load(cursor, true)}>
            {loading ? "Loading…" : "Load more"}
          </Button>
        ) : prs.length > 0 ? (
          <p className="text-sm text-muted-foreground">End of list</p>
        ) : null}
      </div>
    </PageContainer>
  );
}

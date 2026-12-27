"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Alert,
  AlertDescription,
  Button,
  Checkbox,
  EmptyState,
  Input,
  Label,
  PageContainer,
  ProfileBadge,
  RunStatusBadge,
  TENANT_RUN_STATUS_FILTER_OPTIONS,
  type TenantRunStatusFilterValue,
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
import type { TenantRunsResponse } from "@boop/api-client/tenant";
import {
  fmtDuration,
  fmtUSD,
  runDurationMs,
  runStartTime,
  tenantApi,
} from "@/lib/client-api";
import { LocalTime } from "@/app/_components/local-time";
import { tenantActionError } from "@/lib/action-error";
import { prTitleMap } from "@/lib/pr-titles";
import { useCursorFeed } from "@/lib/use-cursor-feed";
import { useNow } from "@/lib/use-now";
import { FeedList } from "@/app/_components/feed-list";

/**
 * The runs feed's client view: the toolbar, the responsive row list,
 * and cursor pagination. BOOP-479: the first page arrives rendered by
 * the server page with the default filters, so this component mounts
 * with rows on screen; it fetches only when a filter changes
 * (debounced) or the reader pages forward.
 */

// The tenant filter reads the badge's tenant vocabulary. One Waiting
// option spans queued and parked; the receiver expands it before
// keyset pagination.
const STATUS_OPTIONS = TENANT_RUN_STATUS_FILTER_OPTIONS;

type RunQuery = {
  repo: string;
  status: TenantRunStatusFilterValue | "";
  mine: boolean;
  triggeredByMe: boolean;
};

const initialQuery: RunQuery = {
  repo: "",
  status: "",
  mine: false,
  triggeredByMe: false,
};

function queryToKey(query: RunQuery): string {
  const params = new URLSearchParams();
  if (query.repo) params.set("repo", query.repo);
  if (query.status) params.set("status", query.status);
  if (query.mine) params.set("mine", "true");
  if (query.triggeredByMe) params.set("triggered_by", "true");
  return params.toString();
}

type TenantRun = TenantRunsResponse["runs"][number];

function waitedLabel(run: TenantRun, now: number | null): string {
  if (!run.enqueued_at) return "Waiting";
  if (now == null) return "Waiting";
  const at = new Date(run.enqueued_at).getTime();
  if (Number.isNaN(at)) return "Waiting";
  return `Waited ${fmtDuration(Math.max(0, now - at))}`;
}

export function RunsView({
  slug,
  initialRuns,
  initialCursor,
  initialError,
}: {
  slug: string;
  initialRuns: TenantRunsResponse["runs"];
  initialCursor: string | null;
  initialError: string | null;
}) {
  // BOOP-130: PR titles joined from the PRs feed, keyed
  // owner/repo#N. Best-effort: a failed or paginated-away feed
  // leaves the map thin and the cell falls back to the bare key.
  const [prTitles, setPrTitles] = useState<Record<string, string>>({});

  useEffect(() => {
    let alive = true;
    tenantApi()
      .tenantPRs(slug, "limit=200")
      .then((body) => {
        if (!alive) return;
        setPrTitles(prTitleMap(body.prs));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [slug]);
  const router = useRouter();
  const now = useNow();

  const {
    query,
    setQuery,
    clear: clearFilters,
    items: runs,
    cursor,
    error,
    loading,
    reload,
    loadMore,
  } = useCursorFeed<TenantRunsResponse["runs"][number], RunQuery>({
    initialItems: initialRuns,
    initialCursor,
    initialError,
    initialQuery,
    identity: slug,
    queryToKey,
    fetchPage: async (snapshot, nextCursor) => {
      const q = new URLSearchParams(queryToKey(snapshot));
      q.set("limit", "25");
      if (nextCursor) q.set("cursor", nextCursor);
      const body = (await tenantApi().tenantRuns(
        slug,
        q.toString(),
      )) as TenantRunsResponse;
      return { items: body.runs, nextCursor: body.next_cursor ?? null };
    },
    errorFor: (err) => tenantActionError(err, "load runs"),
  });
  const { repo, status, mine, triggeredByMe } = query;
  const hasFilters = Boolean(repo || status || mine || triggeredByMe);

  function openRun(id: string) {
    router.push(
      `/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(id)}`,
    );
  }

  const runKey = (run: TenantRunsResponse["runs"][number]) =>
    run.pr_number > 0 ? `${run.owner}/${run.repo}#${run.pr_number}` : `${run.owner}/${run.repo}`;

  return (
    <PageContainer gap="gap-4">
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
            title="Runs"
            subtitle={
              loading && runs.length === 0
                ? "Loading…"
                : `${runs.length} ${cursor ? "+ more" : "total"}`
            }
          />
        }
        actions={
          <div className="flex items-center gap-2">
            {hasFilters ? (
              <Button variant="ghost" size="sm" onClick={clearFilters}>
                Clear filters
              </Button>
            ) : null}
            <Button variant="secondary" size="sm" onClick={reload}>
              Refresh
            </Button>
          </div>
        }
      >
        <div className="flex flex-wrap items-center gap-2 pb-4">
          <Input
            placeholder="Filter by repo"
            value={repo}
            onChange={(e) => {
              const repo = e.target.value;
              setQuery((q) => ({ ...q, repo }));
            }}
            aria-label="Filter by repo"
            className="w-full sm:w-[220px]"
          />
          <Select
            value={status || "all"}
            onValueChange={(v) =>
              setQuery((q) => ({
                ...q,
                status: v === "all" ? "" : (v as TenantRunStatusFilterValue),
              }))
            }
          >
            <SelectTrigger
              aria-label="Filter by status"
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
              id="run-filter-mine"
              checked={mine}
              onCheckedChange={(v) =>
                setQuery((q) => ({ ...q, mine: v === true }))
              }
            />
            <Label htmlFor="run-filter-mine" className="text-sm font-normal">
              My PRs
            </Label>
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id="run-filter-triggered"
              checked={triggeredByMe}
              onCheckedChange={(v) =>
                setQuery((q) => ({ ...q, triggeredByMe: v === true }))
              }
            />
            <Label
              htmlFor="run-filter-triggered"
              className="text-sm font-normal"
            >
              Triggered by me
            </Label>
          </div>
        </div>

        {loading && runs.length === 0 ? (
          <div className="flex flex-col gap-2" aria-busy>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-14 w-full" />
            ))}
          </div>
        ) : runs.length === 0 ? (
          <EmptyState
            title={
              hasFilters ? "No runs match these filters." : "No reviews yet."
            }
            description={
              hasFilters
                ? "Clear the filters to see every run."
                : "Open a PR in an installed repo, or trigger a review from the PRs feed."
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
          <FeedList
            rows={runs}
            rowKey={(run) => run.id}
            tableClassName="min-w-[760px]"
            cardRole="link"
            clickableDesktop={false}
            onRowClick={(run) => openRun(run.id)}
            columns={[
              {
                key: "pr",
                header: "PR",
                className: "min-w-[260px]",
                render: (run, _index, layout) => {
                  const key = runKey(run);
                  const title = prTitles[key] || key;
                  return (
                    <>
                      {/* The row stays a row: a role="link" on a <tr>
                          overrides the implicit row role and drops the
                          cell/column association. The title carries the
                          real link; the mobile card is a div and keeps
                          its role. */}
                      {layout === "desktop" ? (
                        <Link
                          href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(run.id)}`}
                          className="block max-w-[420px] truncate font-medium text-foreground hover:underline"
                        >
                          {title}
                        </Link>
                      ) : (
                        title
                      )}
                      <span className="block font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                        {key}
                      </span>
                    </>
                  );
                },
              },
              {
                key: "profile",
                header: "Profile",
                render: (run) => <ProfileBadge profile={run.facet ?? "review"} />,
              },
              {
                key: "status",
                header: "Status",
                render: (run) => <RunStatusBadge status={run.status} audience="tenant" />,
              },
              {
                key: "model",
                header: "Model",
                className: "font-mono text-[length:var(--boop-font-size-2xs)]",
                render: (run) => run.model || "-",
              },
              {
                key: "cost",
                header: "Cost",
                className: "text-right font-mono",
                headerClassName: "text-right",
                render: (run) => fmtUSD(run.cost_usd),
              },
              {
                key: "duration",
                header: "Duration",
                className: "text-right font-mono",
                headerClassName: "text-right",
                render: (run) => {
                  const ms = runDurationMs(run);
                  return ms != null ? fmtDuration(ms) : "-";
                },
              },
              {
                key: "started",
                header: "Started / waited",
                className: "whitespace-nowrap",
                render: (run) => {
                  if (run.status === "queued" || run.status === "parked") {
                    return (
                      <span title={run.enqueued_at ?? undefined}>
                        {waitedLabel(run, now)}
                      </span>
                    );
                  }
                  const start = runStartTime(run);
                  return start ? (
                    <LocalTime iso={start} />
                  ) : (
                    <span className="text-muted-foreground">—</span>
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
        ) : runs.length > 0 ? (
          <p className="text-sm text-muted-foreground">End of list</p>
        ) : null}
      </div>
    </PageContainer>
  );
}

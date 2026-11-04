"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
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
  RUN_STATUS_LABELS,
  RunStatusBadge,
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
import type { RunStatus, TenantRunsResponse } from "@boop/api-client/tenant";
import { rowActivationProps } from "@boop/ui/lib/row-activation";
import {
  fmtDateTime,
  fmtDuration,
  fmtUSD,
  runDurationMs,
  tenantApi,
} from "@/lib/client-api";
import { tenantActionError } from "@/lib/action-error";
import { prTitleMap } from "@/lib/pr-titles";

/**
 * The runs feed's client view: the toolbar, the two responsive row
 * layouts, and cursor pagination. BOOP-479: the first page arrives
 * rendered by the server page with the default filters, so this
 * component mounts with rows on screen; it fetches only when a
 * filter changes (debounced) or the reader pages forward.
 */

// Derived from the badge labels (including Canceled), so the filter
// and the badge cannot drift on a relabel.
const STATUS_OPTIONS: { value: RunStatus; label: string }[] = (
  Object.keys(RUN_STATUS_LABELS) as RunStatus[]
).map((value) => ({ value, label: RUN_STATUS_LABELS[value] }));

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
  const [repo, setRepo] = useState("");
  const [status, setStatus] = useState<RunStatus | "">("");
  const [mine, setMine] = useState(false);
  const [triggeredByMe, setTriggeredByMe] = useState(false);

  const [runs, setRuns] = useState(initialRuns);
  const [cursor, setCursor] = useState(initialCursor);
  const [error, setError] = useState<string | null>(initialError);
  const [loading, setLoading] = useState(false);
  // BOOP-130: PR titles joined from the PRs feed, keyed
  // owner/repo#N. Best-effort: a failed or paginated-away feed
  // leaves the map thin and the cell falls back to the bare key.
  const [prTitles, setPrTitles] = useState<Record<string, string>>({});
  const mountedRef = useRef(false);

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
        const body = (await tenantApi().tenantRuns(
          slug,
          q.toString(),
        )) as TenantRunsResponse;
        setRuns((prev) => (append ? [...prev, ...body.runs] : body.runs));
        setCursor(body.next_cursor ?? null);
      } catch (err) {
        setError(tenantActionError(err, "load runs"));
      } finally {
        setLoading(false);
      }
    },
    [slug, repo, status, mine, triggeredByMe],
  );

  useEffect(() => {
    // The server page already rendered the default-filter first page,
    // so the mount run is skipped; every later filter change still
    // refetches through the same 150ms debounce the all-client page
    // used, minus the redundant first fetch.
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    const t = setTimeout(() => void load(null, false), 150);
    return () => clearTimeout(t);
  }, [load]);

  function clearFilters() {
    setRepo("");
    setStatus("");
    setMine(false);
    setTriggeredByMe(false);
  }

  function openRun(id: string) {
    router.push(
      `/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(id)}`,
    );
  }

  return (
    <PageContainer gap="gap-4">
      {error ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            {error}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void load(null, false)}
            >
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
              setStatus(v === "all" ? "" : (v as RunStatus))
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
              onCheckedChange={(v) => setMine(v === true)}
            />
            <Label htmlFor="run-filter-mine" className="text-sm font-normal">
              My PRs
            </Label>
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id="run-filter-triggered"
              checked={triggeredByMe}
              onCheckedChange={(v) => setTriggeredByMe(v === true)}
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
          <>
            <div className="flex flex-col gap-2 min-[900px]:hidden">
              {runs.map((run) => {
                const key = `${run.owner}/${run.repo}#${run.pr_number}`;
                const title = prTitles[key] || key;
                const ms = runDurationMs(run);
                return (
                  <Card
                    key={run.id}
                    className="cursor-pointer"
                    role="link"
                    onClick={() => openRun(run.id)}
                    tabIndex={0}
                    {...rowActivationProps(() => openRun(run.id), {
                      space: false,
                    })}
                  >
                    <CardHeader>
                      <CardTitle className="text-sm leading-snug">
                        {title}
                      </CardTitle>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <RunStatusBadge status={run.status} />
                        <span className="font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                          {key}
                        </span>
                      </div>
                    </CardHeader>
                    <CardContent className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
                      <span>{fmtUSD(run.cost_usd)}</span>
                      <span>{ms != null ? fmtDuration(ms) : "-"}</span>
                      <span>{fmtDateTime(run.started_at)}</span>
                    </CardContent>
                    <CardFooter>
                      <Badge variant="outline" className="font-mono">
                        {run.model || "no model"}
                      </Badge>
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
                      <TableHead>Status</TableHead>
                      <TableHead>Model</TableHead>
                      <TableHead className="text-right">Cost</TableHead>
                      <TableHead className="text-right">Duration</TableHead>
                      <TableHead>Started</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {runs.map((run) => {
                      const key = `${run.owner}/${run.repo}#${run.pr_number}`;
                      const title = prTitles[key] || key;
                      const ms = runDurationMs(run);
                      return (
                        <TableRow key={run.id}>
                          <TableCell className="min-w-[260px]">
                            {/* The row stays a row: a role="link" on a
                                <tr> overrides the implicit row role and
                                drops the cell/column association. The
                                title carries the real link, as on the
                                home table; the mobile card below is a
                                div and keeps its role. */}
                            <Link
                              href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(run.id)}`}
                              className="block max-w-[420px] truncate font-medium text-foreground hover:underline"
                            >
                              {title}
                            </Link>
                            <span className="font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                              {key}
                            </span>
                          </TableCell>
                          <TableCell>
                            <RunStatusBadge status={run.status} />
                          </TableCell>
                          <TableCell className="font-mono text-[length:var(--boop-font-size-2xs)]">
                            {run.model || "-"}
                          </TableCell>
                          <TableCell className="text-right font-mono">
                            {fmtUSD(run.cost_usd)}
                          </TableCell>
                          <TableCell className="text-right font-mono">
                            {ms != null ? fmtDuration(ms) : "-"}
                          </TableCell>
                          <TableCell className="whitespace-nowrap">
                            {fmtDateTime(run.started_at)}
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
        ) : runs.length > 0 ? (
          <p className="text-sm text-muted-foreground">End of list</p>
        ) : null}
      </div>
    </PageContainer>
  );
}

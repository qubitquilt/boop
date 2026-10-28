"use client";

import { useCallback, useEffect, useState, use } from "react";
import { useRouter } from "next/navigation";
import { Bleed, Button, Input, PageContainer, RunStatusBadge, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type {
  RunStatus,
  TenantRun,
  TenantRunsResponse,
} from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { rowActivationProps } from "@boop/ui/lib/row-activation";
import {
  BoopApiError,
  fmtDuration,
  fmtUSD,
  runDurationMs,
  tenantApi,
} from "@/lib/client-api";

/**
 * BOOP-37 / D6: the cursor-paginated runs list. Filters
 * mirror the spec's query params (repo text, status select,
 * "mine" + "triggered by me" toggles); pagination is the
 * load-more pattern over next_cursor.
 *
 * BOOP-130: the PR column carries the PR's title with
 * owner/repo#N beneath it (titles joined from the PRs feed,
 * best-effort — an unseen PR falls back to the bare key), the
 * dead Duration column renders from runDurationMs instead of
 * the deliberately-unstamped duration_ms, and every row is
 * clickable into the run detail page.
 */

// BOOP-128: the grid declares its columns once; the header row
// and every row template share the same constant. Six columns
// since BOOP-130 folded the Title column into the PR's.
const RUNS_GRID: string = "1.7fr 100px 1fr 90px 90px 1.1fr";
const STATUSES: (RunStatus | "")[] = [
  "",
  "pending",
  "running",
  "succeeded",
  "failed",
];

const labelStyle: React.CSSProperties = {
  display: "inline-flex",
  gap: 6,
  alignItems: "center",
  fontSize: "var(--boop-font-size-sm)",
  color: "var(--boop-fg-soft)",
};

const selectStyle: React.CSSProperties = {
  background: "var(--boop-surface-3)",
  border: "1px solid var(--boop-border)",
  borderRadius: "var(--boop-radius-sm)",
  color: "var(--boop-fg)",
  padding: "5px 9px",
  fontSize: "var(--boop-font-size-sm)",
  fontFamily: "inherit",
};

export default function TenantRunsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [repo, setRepo] = useState("");
  const [status, setStatus] = useState<RunStatus | "">("");
  const [mine, setMine] = useState(false);
  const [triggeredByMe, setTriggeredByMe] = useState(false);

  const [runs, setRuns] = useState<TenantRun[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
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
        const map: Record<string, string> = {};
        for (const pr of body.prs) {
          // A PR the webhook never titled still gets its row; the
          // empty title falls back to the bare key at render.
          if (pr.title) {
            map[`${pr.owner}/${pr.repo}#${pr.pr_number}`] = pr.title;
          }
        }
        setPrTitles(map);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [slug]);
  const router = useRouter();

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
        setError(
          err instanceof BoopApiError ? `boop api ${err.status}` : String(err),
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

  return (
    <PageContainer gap="gap-4">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Filters"
            subtitle="Filter runs by repo, status, mine, or triggered-by-me"
          />
        }
      >
        <div
          style={{
            display: "flex",
            gap: "var(--boop-spacing-md)",
            flexWrap: "wrap",
            alignItems: "center",
          }}
        >
          <Input
            placeholder="repo"
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
            aria-label="Filter by repo"
            style={{ width: 220 }}
          />
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value as RunStatus | "")}
            aria-label="Filter by status"
            style={selectStyle}
          >
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {s === "" ? "all statuses" : s}
              </option>
            ))}
          </select>
          <label style={labelStyle}>
            <input
              type="checkbox"
              checked={mine}
              onChange={(e) => setMine(e.target.checked)}
              style={{ accentColor: "var(--boop-accent)" }}
            />{" "}
            my PRs
          </label>
          <label style={labelStyle}>
            <input
              type="checkbox"
              checked={triggeredByMe}
              onChange={(e) => setTriggeredByMe(e.target.checked)}
              style={{ accentColor: "var(--boop-accent)" }}
            />{" "}
            triggered by me
          </label>
        </div>
      </Surface>

      {error ? (
        <p
          role="alert"
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          Failed to load runs: {error}
        </p>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Runs"
            subtitle={
              loading
                ? "Loading…"
                : `${runs.length} ${cursor ? "+ more" : "total"}`
            }
          />
        }
      >
        {/* One scroll container around the header row AND the body
            rows: they share a fixed grid template, so they have to
            scroll as one unit or the columns drift apart. */}
        <Bleed>
        <div data-boop-scroll-x style={{ minWidth: 0 }}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: RUNS_GRID,
            gap: "var(--boop-spacing-md)",
            padding: "10px var(--boop-surface-inset)",
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-2xs)",
            textTransform: "uppercase",
            letterSpacing: "0.06em",
            borderBottom: "1px solid var(--boop-border)",
          }}
        >
          <span>PR</span>
          <span>Status</span>
          <span>Model</span>
          <span>Cost</span>
          <span>Duration</span>
          <span>Started</span>
        </div>
        <div style={{ display: "flex", flexDirection: "column" }}>
          {runs.map((run) => {
            const key = `${run.owner}/${run.repo}#${run.pr_number}`;
            const title = prTitles[key];
            const ms = runDurationMs(run);
            return (
            <div
              key={run.id}
              onClick={() =>
                router.push(
                  `/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(run.id)}`,
                )
              }
              // The whole row is the click target, so the row joins
              // the tab order and Enter activates it — without this
              // the runs list is mouse-only. The shared activation
              // helper owns the guard that keeps Enter on a child link
              // from running the row action instead; this row is a
              // link, so Space stays inert.
              tabIndex={0}
              role="link"
              {...rowActivationProps(
                () =>
                  router.push(
                    `/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(run.id)}`,
                  ),
                { space: false },
              )}
              style={{
                display: "grid",
                gridTemplateColumns: RUNS_GRID,
                alignItems: "center",
                gap: "var(--boop-spacing-md)",
                padding: "10px var(--boop-surface-inset)",
                borderBottom: "1px solid var(--boop-border-soft)",
                fontSize: "var(--boop-font-size-sm)",
                color: "var(--boop-fg-soft)",
                cursor: "pointer",
              }}
            >
              <span style={{ minWidth: 0 }}>
                {/* BOOP-129: the title links to the PR detail view;
                    owner/repo#N rides beneath as the subtitle. */}
                <span
                  style={{
                    display: "block",
                    color: "var(--boop-fg)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {title || key}
                </span>
                <span
                  style={{
                    display: "block",
                    color: "var(--boop-fg-faint)",
                    fontSize: "var(--boop-font-size-2xs)",
                  }}
                >
                  {key}
                </span>
              </span>
              <span>
                <RunStatusBadge status={run.status} />
              </span>
              <span
                style={{
                  fontFamily:
                    "var(--boop-font-mono, ui-monospace, monospace)",
                  fontSize: "var(--boop-font-size-2xs)",
                  color: "var(--boop-fg-soft)",
                }}
              >
                {run.model || "—"}
              </span>
              <span>{fmtUSD(run.cost_usd)}</span>
              <span>
                {ms != null ? (
                  fmtDuration(ms)
                ) : (
                  <span style={{ color: "var(--boop-fg-faint)" }}>—</span>
                )}
              </span>
              <span>{new Date(run.started_at).toLocaleString()}</span>
            </div>
            );
          })}
          {runs.length === 0 && !loading ? (
            <div
              style={{
                padding: "var(--boop-spacing-xl)",
                color: "var(--boop-fg-faint)",
                fontSize: "var(--boop-font-size-sm)",
                textAlign: "center",
              }}
            >
              No runs match the filters.
            </div>
          ) : null}
          </div>
        </div>
        </Bleed>
      </Surface>

      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <Button disabled={!cursor || loading} onClick={() => void load(cursor, true)}>
          {loading ? "Loading…" : cursor ? "Load more" : "End of list"}
        </Button>
      </div>
    </PageContainer>
  );
}

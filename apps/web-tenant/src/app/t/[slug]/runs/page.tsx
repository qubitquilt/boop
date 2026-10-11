"use client";

import { useCallback, useEffect, useState, use } from "react";
import Link from "next/link";
import {
  Button,
  Input,
  RunStatusBadge,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type {
  RunStatus,
  TenantRun,
  TenantRunsResponse,
} from "@boop/api-client/tenant";
import {
  BoopApiError,
  fmtDuration,
  fmtUSD,
  tenantApi,
} from "@/lib/client-api";

/**
 * BOOP-280d / D6: the cursor-paginated runs list. Filters
 * mirror the spec's query params (repo text, status select,
 * "mine" + "triggered by me" toggles); pagination is the
 * load-more pattern over next_cursor.
 */


// BOOP-379: the grid declares its columns once; the header row
// and every row template share the same constant.
const RUNS_GRID: string = "1.4fr 1.4fr 100px 1fr 90px 90px 1.1fr";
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
  const slug = decodeURIComponent(params.slug);
  const [repo, setRepo] = useState("");
  const [status, setStatus] = useState<RunStatus | "">("");
  const [mine, setMine] = useState(false);
  const [triggeredByMe, setTriggeredByMe] = useState(false);

  const [runs, setRuns] = useState<TenantRun[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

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
    <div
      style={{
        padding: "var(--boop-gutter)",
        // Left-aligned, not centered: at wide viewports the
        // sidebar already anchors the left edge, so `margin: 0 auto`
        // pushed the runs table into the middle of the content area
        // and left a dead gap between the nav and the first column.
        margin: 0,
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-lg)",
      }}
    >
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
        <div data-boop-scroll-x style={{ minWidth: 0 }}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: RUNS_GRID,
            gap: "var(--boop-spacing-md)",
            padding: "10px 14px",
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-2xs)",
            textTransform: "uppercase",
            letterSpacing: "0.06em",
            borderBottom: "1px solid var(--boop-border)",
          }}
        >
          <span>PR</span>
          <span>Title</span>
          <span>Status</span>
          <span>Model</span>
          <span>Cost</span>
          <span>Duration</span>
          <span>Started</span>
        </div>
        <div style={{ display: "flex", flexDirection: "column" }}>
          {runs.map((run) => (
            <div
              key={run.id}
              style={{
                display: "grid",
                gridTemplateColumns: RUNS_GRID,
                alignItems: "center",
                gap: "var(--boop-spacing-md)",
                padding: "10px 14px",
                borderBottom: "1px solid var(--boop-border-soft)",
                fontSize: "var(--boop-font-size-sm)",
                color: "var(--boop-fg-soft)",
              }}
            >
              <Link
                href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(run.id)}`}
                style={{ color: "var(--boop-fg)", textDecoration: "none" }}
              >
                {run.owner}/{run.repo}#{run.pr_number}
              </Link>
              <span
                style={{
                  color: "var(--boop-fg-soft)",
                  fontSize: "var(--boop-font-size-xs)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {run.reason || "—"}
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
              <span>{run.duration_ms ? fmtDuration(run.duration_ms) : "—"}</span>
              <span>{new Date(run.started_at).toLocaleString()}</span>
            </div>
          ))}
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
      </Surface>

      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <Button disabled={!cursor || loading} onClick={() => void load(cursor, true)}>
          {loading ? "Loading…" : cursor ? "Load more" : "End of list"}
        </Button>
      </div>
    </div>
  );
}

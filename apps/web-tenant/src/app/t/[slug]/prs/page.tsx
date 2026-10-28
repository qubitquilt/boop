"use client";

import { useCallback, useEffect, useState, use } from "react";
import Link from "next/link";
import { Bleed, Button, Input, PageContainer, PrStatusBadge, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type {
  PRsResponse,
  TrackedPRReviewStatus,
} from "@boop/api-client/tenant";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";
import { decodeUrlSegment } from "@boop/ui/lib/url";


// BOOP-128: the grid declares its columns once; the header row
// and every row template share the same constant.
const PRS_GRID: string = "1.6fr 100px 110px 1fr 110px 120px";

/**
 * BOOP-42 / D4: the PRs feed. Status badges via
 * <PrStatusBadge>, filters (repo, status, mine,
 * triggered-by), cursor pagination, and the per-row
 * "Review now" button → triggerOnDemandReview.
 */

const STATUSES: (TrackedPRReviewStatus | "")[] = [
  "",
  "none",
  "in_flight",
  "reviewed",
  "skipped",
  "failed",
];

const selectStyle: React.CSSProperties = {
  background: "var(--boop-surface-3)",
  border: "1px solid var(--boop-border)",
  borderRadius: "var(--boop-radius-sm)",
  color: "var(--boop-fg)",
  padding: "5px 9px",
  fontSize: "var(--boop-font-size-sm)",
  fontFamily: "inherit",
};

const labelStyle: React.CSSProperties = {
  display: "inline-flex",
  gap: 6,
  alignItems: "center",
  fontSize: "var(--boop-font-size-sm)",
  color: "var(--boop-fg-soft)",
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

  async function reviewNow(owner: string, repoName: string, number: number) {
    const key = `${owner}/${repoName}#${number}`;
    setReviewBusy(key);
    setNotice(null);
    try {
      const res = await tenantApi().triggerReview(slug, owner, repoName, number);
      setRunLink(res.run_id ?? null);
      setNotice({ kind: "ok", text: `Review queued (${res.status ?? "accepted"})` });
      void load(null, false);
    } catch (e) {
      if (e instanceof BoopApiError && e.status === 429) {
        setNotice({
          kind: "err",
          text: "Rate limited — the tenant is at its on-demand review limit for this hour.",
        });
      } else if (e instanceof BoopApiError && e.status === 409) {
        setNotice({
          kind: "err",
          text: "This exact head SHA is already queued or reviewed.",
        });
      } else {
        setNotice({
          kind: "err",
          text: e instanceof BoopApiError ? `trigger failed (${e.status})` : String(e),
        });
      }
    } finally {
      setReviewBusy(null);
    }
  }

  return (
    <PageContainer gap="gap-4">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Filters"
            subtitle="Filter tracked PRs by repo, status, mine, or triggered-by-me"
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
            onChange={(e) => setStatus(e.target.value as TrackedPRReviewStatus | "")}
            aria-label="Filter by review status"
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

      {notice ? (
        <div
          role="status"
          style={{
            background: "var(--boop-surface-2)",
            border: `1px solid ${notice.kind === "ok" ? "var(--boop-optional-border)" : "var(--boop-blocking-border)"}`,
            color: notice.kind === "ok" ? "var(--boop-optional)" : "var(--boop-blocking)",
            borderRadius: "var(--boop-radius-md)",
            padding: "10px 14px",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          {notice.text}
          {runLink ? (
            <>
              {" "}
              <Link
                href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runLink)}`}
                style={{ color: "var(--boop-accent-on-soft)" }}
              >
                View run →
              </Link>
            </>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p
          role="alert"
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          {error}
        </p>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Tracked PRs"
            subtitle={
              loading
                ? "Loading…"
                : `${prs.length} ${cursor ? "+ more" : "total"}`
            }
          />
        }
      >
        {/* Header + rows scroll as one unit — see runs/audit. */}
        <Bleed>
        <div data-boop-scroll-x style={{ minWidth: 0 }}>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: PRS_GRID,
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
          <span>Author</span>
          <span>Status</span>
          <span>Last seen</span>
          <span>Triggered by</span>
          <span>Action</span>
        </div>
        <div style={{ display: "flex", flexDirection: "column" }}>
          {prs.map((pr) => {
            const key = `${pr.owner}/${pr.repo}#${pr.pr_number}`;
            return (
              <div
                key={key}
                style={{
                  display: "grid",
                  gridTemplateColumns: PRS_GRID,
                  alignItems: "center",
                  gap: "var(--boop-spacing-md)",
                  padding: "10px var(--boop-surface-inset)",
                  borderBottom: "1px solid var(--boop-border-soft)",
                  fontSize: "var(--boop-font-size-sm)",
                  color: "var(--boop-fg-soft)",
                }}
              >
                <span style={{ minWidth: 0 }}>
                  {/* BOOP-129: the title is the heading and
                      owner/repo#N rides beneath as the subtitle —
                      the same order the runs list uses. The title
                      says what the change is; the number says where
                      to find it. */}
                  <Link
                    href={`/t/${encodeURIComponent(slug)}/prs/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}/${pr.pr_number}`}
                    style={{
                      display: "block",
                      color: "var(--boop-fg)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {pr.title || `${pr.owner}/${pr.repo}#${pr.pr_number}`}
                  </Link>
                  <span
                    style={{
                      display: "block",
                      color: "var(--boop-fg-faint)",
                      fontSize: "var(--boop-font-size-2xs)",
                    }}
                  >
                    {pr.owner}/{pr.repo}#{pr.pr_number}
                  </span>
                </span>
                <span>
                  {pr.author_login ? (
                    `@${pr.author_login}`
                  ) : (
                    <span style={{ color: "var(--boop-fg-faint)" }}>—</span>
                  )}
                </span>
                <span>
                  <PrStatusBadge status={pr.review_status} />
                </span>
                <span
                  style={{
                    fontSize: "var(--boop-font-size-2xs)",
                    color: "var(--boop-fg-faint)",
                  }}
                >
                  {fmtDateTime(pr.last_seen_at)}
                </span>
                <span>
                  {pr.triggered_by_login ? (
                    `@${pr.triggered_by_login}`
                  ) : (
                    <span style={{ color: "var(--boop-fg-faint)" }}>—</span>
                  )}
                </span>
                <span>
                  <Button
                    size="sm"
                    disabled={reviewBusy !== null}
                    onClick={() => void reviewNow(pr.owner, pr.repo, pr.pr_number)}
                  >
                    {reviewBusy === key ? "Triggering…" : "Review now"}
                  </Button>
                </span>
              </div>
            );
          })}
          {prs.length === 0 && !loading ? (
            <div
              style={{
                padding: "var(--boop-spacing-xl)",
                color: "var(--boop-fg-faint)",
                fontSize: "var(--boop-font-size-sm)",
                textAlign: "center",
              }}
            >
              No tracked PRs match the filters.
            </div>
          ) : null}
          </div>
        </div>
        </Bleed>
      </Surface>

      <div
        style={{
          display: "flex",
          justifyContent: "flex-end",
        }}
      >
        <Button
          disabled={!cursor || loading}
          onClick={() => void load(cursor, true)}
        >
          {loading ? "Loading…" : cursor ? "Load more" : "End of list"}
        </Button>
      </div>
    </PageContainer>
  );
}

"use client";

import { useCallback, useEffect, useState, use } from "react";
import Link from "next/link";
import { PrStatusBadge } from "@boop/ui";
import type { PRsResponse, TrackedPRReviewStatus } from "@boop/api-client/tenant";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";

/**
 * BOOP-285b / D4: the PRs feed. Status badges via the new
 * <PrStatusBadge>, filters (repo, status, mine,
 * triggered-by), cursor pagination, and the per-row
 * "Review now" button → triggerOnDemandReview. The 429
 * rate-limit ack renders the receiver's message; an
 * already-queued response renders as a status, not an
 * error.
 */

const STATUSES: (TrackedPRReviewStatus | "")[] = ["", "none", "in_flight", "reviewed", "skipped", "failed"];

const page: React.CSSProperties = { padding: "1rem", display: "flex", flexDirection: "column", gap: "1rem" };
const filterBar: React.CSSProperties = { display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "center" };
const input: React.CSSProperties = {
  padding: "0.35rem 0.5rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
};
const label: React.CSSProperties = { display: "inline-flex", gap: "0.35rem", alignItems: "center", fontSize: "0.85rem" };
const table: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" };
const th: React.CSSProperties = { textAlign: "left", borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const td: React.CSSProperties = { borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const button: React.CSSProperties = {
  padding: "0.25rem 0.6rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
  cursor: "pointer",
};
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)" };
const toast: React.CSSProperties = {
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "0.5rem 0.75rem",
  fontSize: "0.85rem",
};

export default function TenantPRsPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [repo, setRepo] = useState("");
  const [status, setStatus] = useState<TrackedPRReviewStatus | "">("");
  const [mine, setMine] = useState(false);
  const [triggeredByMe, setTriggeredByMe] = useState(false);

  const [prs, setPrs] = useState<PRsResponse["prs"]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reviewBusy, setReviewBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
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
        setError(e instanceof BoopApiError ? `load failed (${e.status})` : String(e));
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
        setNotice({ kind: "err", text: "Rate limited — the tenant is at its on-demand review limit for this hour." });
      } else if (e instanceof BoopApiError && e.status === 409) {
        setNotice({ kind: "err", text: "This exact head SHA is already queued or reviewed." });
      } else {
        setNotice({ kind: "err", text: e instanceof BoopApiError ? `trigger failed (${e.status})` : String(e) });
      }
    } finally {
      setReviewBusy(null);
    }
  }

  return (
    <div style={page}>
      <h1 style={{ fontSize: "1.2rem", margin: 0 }}>Pull requests</h1>

      <div style={filterBar}>
        <input style={input} placeholder="repo" value={repo} onChange={(e) => setRepo(e.target.value)} aria-label="Filter by repo" />
        <select style={input} value={status} onChange={(e) => setStatus(e.target.value as TrackedPRReviewStatus | "")} aria-label="Filter by review status">
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {s === "" ? "all statuses" : s}
            </option>
          ))}
        </select>
        <label style={label}>
          <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /> my PRs
        </label>
        <label style={label}>
          <input type="checkbox" checked={triggeredByMe} onChange={(e) => setTriggeredByMe(e.target.checked)} /> triggered by me
        </label>
      </div>

      {notice ? (
        <div style={{ ...toast, borderColor: notice.kind === "ok" ? "var(--boop-accent-good)" : "var(--boop-accent-bad)" }}>
          {notice.text}
          {runLink ? (
            <>
              {" "}
              <Link href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runLink)}`}>View run →</Link>
            </>
          ) : null}
        </div>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}

      <table style={table}>
        <thead>
          <tr>
            <th style={th}>PR</th>
            <th style={th}>Author</th>
            <th style={th}>Review status</th>
            <th style={th}>Last seen</th>
            <th style={th}>Triggered by</th>
            <th style={th}>Action</th>
          </tr>
        </thead>
        <tbody>
          {prs.map((pr) => {
            const key = `${pr.owner}/${pr.repo}#${pr.pr_number}`;
            return (
              <tr key={key}>
                <td style={td}>
                  <a href={`https://github.com/${pr.owner}/${pr.repo}/pull/${pr.pr_number}`} target="_blank" rel="noreferrer">
                    {pr.owner}/{pr.repo}#{pr.pr_number}
                  </a>
                  {pr.title ? <div style={muted}>{pr.title}</div> : null}
                </td>
                <td style={td}>{pr.author_login ? `@${pr.author_login}` : <span style={muted}>—</span>}</td>
                <td style={td}>
                  <PrStatusBadge status={pr.review_status} />
                </td>
                <td style={td}>{fmtDateTime(pr.last_seen_at)}</td>
                <td style={td}>{pr.triggered_by_login ? `@${pr.triggered_by_login}` : <span style={muted}>—</span>}</td>
                <td style={td}>
                  <button style={button} disabled={reviewBusy !== null} onClick={() => void reviewNow(pr.owner, pr.repo, pr.pr_number)}>
                    {reviewBusy === key ? "Triggering…" : "Review now"}
                  </button>
                </td>
              </tr>
            );
          })}
          {prs.length === 0 && !loading ? (
            <tr>
              <td style={td} colSpan={6}>
                No tracked PRs match the filters.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>

      <div>
        <button style={button} disabled={!cursor || loading} onClick={() => void load(cursor, true)}>
          {loading ? "Loading…" : cursor ? "Load more" : "End of list"}
        </button>
      </div>
    </div>
  );
}

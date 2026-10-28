import { notFound } from "next/navigation";
import { PageContainer, PrStatusBadge } from "@boop/ui";
import { serverGet, ServerApiError } from "@/lib/server-api";
import type { TenantPRDetailResponse } from "@boop/api-client/tenant";
import { PRDetailTables } from "./_pr-tables";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { pullRequestPageLabel } from "@/lib/page-labels";

// The tab title names the PR the reader is on; the params carry
// the key, so this needs no extra fetch.
export async function generateMetadata(props: {
  params: Promise<{ owner: string; repo: string; number: string }>;
}) {
  const { owner, repo, number } = await props.params;
  return {
    title: pullRequestPageLabel(owner, repo, number),
  };
}

/**
 * BOOP-129: the PR detail view — the product's answer to "what
 * has Boop found on this PR?" without opening GitHub. One fetch
 * of the BOOP-122 aggregate endpoint answers the whole page: the
 * header facts, every run on the PR, the findings lifecycle
 * (open and resolved), and the telemetry consolidated across
 * those runs.
 */

export default async function PRDetailPage(props: {
  params: Promise<{ slug: string; owner: string; repo: string; number: string }>;
}) {
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);
  const owner = decodeUrlSegment(params.owner);
  const repo = decodeUrlSegment(params.repo);
  const number = Number.parseInt(params.number, 10);
  if (!Number.isInteger(number) || number <= 0) notFound();

  let pr: TenantPRDetailResponse;
  try {
    pr = await serverGet<TenantPRDetailResponse>(
      `/api/tenants/${encodeURIComponent(slug)}/prs/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`,
    );
  } catch (err) {
    // The middleware gate renders a non-member's 403 before this
    // page runs; a 403 or 404 here (a PR belonging to another
    // tenant reads as unknown) folds into the shell's not-found
    // shape, never an empty page.
    if (err instanceof ServerApiError && (err.status === 404 || err.status === 403))
      notFound();
    throw err;
  }

  const githubURL = `https://github.com/${owner}/${repo}/pull/${number}`;
  const p = pr.pr;
  const diff = (p.additions != null || p.deletions != null) && {
    additions: p.additions ?? 0,
    deletions: p.deletions ?? 0,
  };

  return (
    <PageContainer gap="gap-4">
      <header
        style={{
          display: "flex",
          gap: "var(--boop-spacing-md)",
          flexWrap: "wrap",
          alignItems: "center",
        }}
      >
        <h2
          style={{
            margin: 0,
            color: "var(--boop-fg-strong)",
            fontSize: "var(--boop-font-size-2xl)",
            fontWeight: 570,
            letterSpacing: "-0.025em",
          }}
        >
          {/* The title is the heading; owner/repo#N rides beneath it
              as the subtitle. The link out to GitHub stays — this
              view replaces the default destination, not GitHub
              itself. The page's h1 is the topbar's title (the PR
              key, set by TenantTopbar). */}
          <a href={githubURL} target="_blank" rel="noreferrer" style={{ color: "inherit" }}>
            {p.title || `${owner}/${repo}#${number}`}
          </a>
        </h2>
        <PrStatusBadge status={p.review_status} />
        <span
          style={{
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-xs)",
          }}
        >
          {p.state}
        </span>
        {!pr.github_fresh ? (
          <span
            title="GitHub was unreachable or the tenant has no installation; these facts came from the last fetch."
            style={{
              color: "var(--boop-fg-faint)",
              fontSize: "var(--boop-font-size-2xs)",
              border: "1px dashed var(--boop-border-strong)",
              borderRadius: "var(--boop-radius-sm)",
              padding: "2px 10px",
            }}
          >
            cached facts
          </span>
        ) : null}
      </header>

      <div
        style={{
          display: "flex",
          gap: "var(--boop-spacing-md)",
          flexWrap: "wrap",
          alignItems: "center",
          color: "var(--boop-fg-muted)",
          fontSize: "var(--boop-font-size-sm)",
        }}
      >
        <span style={{ fontFamily: "var(--boop-font-mono, monospace)" }}>
          {owner}/{repo}#{number}
        </span>
        {p.author_login ? (
          <span>
            @{p.author_login}
            {p.author_association ? ` · ${p.author_association.toLowerCase()}` : ""}
          </span>
        ) : null}
        {p.draft === true ? <span>draft</span> : null}
        {diff ? (
          <span style={{ fontFamily: "var(--boop-font-mono, monospace)" }}>
            <span style={{ color: "var(--boop-fg)" }}>+{diff.additions}</span>{" "}
            <span style={{ color: "var(--boop-fg-faint)" }}>−{diff.deletions}</span>
          </span>
        ) : null}
        {p.changed_files != null ? <span>{p.changed_files} files</span> : null}
        {p.commits != null ? <span>{p.commits} commits</span> : null}
        {p.review_comments != null ? <span>{p.review_comments} review comments</span> : null}
        {p.mergeable_state && p.mergeable_state !== "unknown" ? (
          <span>merge: {p.mergeable_state}</span>
        ) : null}
        {p.head_sha ? <span>head {p.head_sha.slice(0, 7)}</span> : null}
        {p.labels && p.labels.length > 0 ? (
          <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
            {p.labels.map((l) => (
              <span
                key={l}
                style={{
                  border: "1px solid var(--boop-border-strong)",
                  borderRadius: "var(--boop-radius-sm)",
                  padding: "1px 8px",
                  fontSize: "var(--boop-font-size-2xs)",
                  color: "var(--boop-fg-soft)",
                }}
              >
                {l}
              </span>
            ))}
          </span>
        ) : null}
        {p.requested_reviewers && p.requested_reviewers.length > 0 ? (
          <span>reviewers: {p.requested_reviewers.map((r) => `@${r}`).join(", ")}</span>
        ) : null}
      </div>

      <PRDetailTables
        slug={slug}
        owner={owner}
        repo={repo}
        number={number}
        detail={pr}
      />
    </PageContainer>
  );
}

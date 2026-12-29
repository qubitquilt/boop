import { notFound } from "next/navigation";
import {
  Badge,
  ExternalLinkIcon,
  PageContainer,
  PrStatusBadge,
} from "@boop/ui";
import { serverGet, ServerApiError } from "@/lib/server-api";
import type {
  TenantAcceptanceResultsResponse,
  TenantMergeRecordsResponse,
  TenantPRDetailResponse,
} from "@boop/api-client/tenant";
import { PRAcceptanceView } from "./_acceptance-view";
import { PRDetailTables } from "./_pr-tables";
import { ReviewNowButton } from "./_review-now";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { githubPullURL } from "@/lib/github";
import { pullRequestPageLabel } from "@/lib/page-labels";
import { PR_STATE_LABELS } from "@/lib/pr-state";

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
 * BOOP-129: the PR detail view: the product's answer to "what
 * has Boop found on this PR?" without opening GitHub. The PR is the
 * entity: the latest review, the findings ledger, and the review
 * history live here. The run detail stays the operator drill-down.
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

  const prPath = `/api/tenants/${encodeURIComponent(slug)}/prs/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`;
  let pr: TenantPRDetailResponse;
  try {
    pr = await serverGet<TenantPRDetailResponse>(prPath);
  } catch (err) {
    // The middleware gate renders a non-member's 403 before this
    // page runs; a 403 or 404 here (a PR belonging to another
    // tenant reads as unknown) folds into the shell's not-found
    // shape, never an empty page.
    if (err instanceof ServerApiError && (err.status === 404 || err.status === 403))
      notFound();
    throw err;
  }

  const [acceptanceBody, mergeBody] = await Promise.all([
    serverGet<TenantAcceptanceResultsResponse>(
      `${prPath}/acceptance-results`,
    ).catch((err: unknown) => {
      if (err instanceof ServerApiError && err.status === 404) return { results: [] };
      throw err;
    }),
    serverGet<TenantMergeRecordsResponse>(`${prPath}/merge-records`).catch(
      (err: unknown) => {
        if (err instanceof ServerApiError && err.status === 404) return { records: [] };
        throw err;
      },
    ),
  ]);

  const githubURL = githubPullURL(owner, repo, number);
  const p = pr.pr;
  const diff = (p.additions != null || p.deletions != null) && {
    additions: p.additions ?? 0,
    deletions: p.deletions ?? 0,
  };

  return (
    <PageContainer gap="gap-4">
      <header className="flex flex-col gap-3">
        <div className="grid grid-cols-1 gap-3 min-[640px]:grid-cols-[minmax(0,1fr)_auto] min-[640px]:items-start">
          <div className="flex min-w-0 flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[length:var(--boop-font-size-2xl)] font-[570] leading-tight tracking-[-0.025em] text-foreground">
                <a href={githubURL} target="_blank" rel="noreferrer" className="hover:underline">
                  {p.title || `${owner}/${repo}#${number}`}
                </a>
              </h2>
              <PrStatusBadge status={p.review_status} />
              <Badge variant="outline" title="GitHub state">
                {PR_STATE_LABELS[p.state]}
              </Badge>
              {!pr.github_fresh ? (
                <Badge
                  variant="outline"
                  title="GitHub was unreachable or the tenant has no installation; these facts came from the last fetch."
                >
                  cached facts
                </Badge>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
              <span className="font-mono text-[length:var(--boop-font-size-2xs)]">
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
                <span className="font-mono">
                  <span className="text-foreground">+{diff.additions}</span>{" "}
                  <span className="text-muted-foreground">−{diff.deletions}</span>
                </span>
              ) : null}
              {p.changed_files != null ? <span>{p.changed_files} files</span> : null}
              {p.commits != null ? <span>{p.commits} commits</span> : null}
              {p.review_comments != null ? (
                <span>{p.review_comments} review comments</span>
              ) : null}
              {p.mergeable_state && p.mergeable_state !== "unknown" ? (
                <span>merge: {p.mergeable_state}</span>
              ) : null}
              {p.head_sha ? (
                <span className="font-mono text-[length:var(--boop-font-size-2xs)]">
                  head {p.head_sha.slice(0, 7)}
                </span>
              ) : null}
            </div>

            {p.labels && p.labels.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {p.labels.map((l) => (
                  <Badge key={l} variant="outline">
                    {l}
                  </Badge>
                ))}
              </div>
            ) : null}
            {p.requested_reviewers && p.requested_reviewers.length > 0 ? (
              <p className="text-sm text-muted-foreground">
                Reviewers: {p.requested_reviewers.map((r) => `@${r}`).join(", ")}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-start gap-2">
            <ReviewNowButton
              slug={slug}
              owner={owner}
              repo={repo}
              number={number}
              state={p.state}
            />
            <a
              href={githubURL}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-input bg-background px-3 text-sm font-medium text-foreground hover:bg-accent hover:text-accent-foreground"
            >
              Open on GitHub
              <ExternalLinkIcon className="size-3.5" aria-hidden />
            </a>
          </div>
        </div>
      </header>

      <PRAcceptanceView
        slug={slug}
        results={acceptanceBody.results}
        records={mergeBody.records}
      />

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

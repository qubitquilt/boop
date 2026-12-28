"use client"; // client because DataTable takes render/rowKey functions

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Badge,
  CheckIcon,
  CircleDotIcon,
  DataTable,
  EmptyState,
  MinusIcon,
  RunStatusBadge,
  Surface,
  SurfaceHeaderTitle,
  ToggleGroup,
  ToggleGroupItem,
} from "@boop/ui";
import type { TenantPRDetailResponse, TenantPRFinding } from "@boop/api-client/tenant";
import { fmtDateTime, fmtDuration, fmtUSD, runDurationMs, runStartTime } from "@/lib/client-api";
import { githubPullURL } from "@/lib/github";
import { cn } from "@boop/ui/lib/utils";
import { PromptAgentDialog } from "@/app/_components/prompt-agent-dialog";
import { SortableFeedList } from "@/app/_components/sortable-feed-list";

const MONO = "font-mono text-xs text-muted-foreground";

type FindingStateFilter = "all" | "open" | "resolved";

/**
 * The PR detail is the review hub: what the latest review found, the
 * findings ledger across every review, and the review history. The
 * operator stats live in one compact strip instead of five cards,
 * which on a phone pushed the first finding five screens down.
 */
export function PRDetailTables({
  slug,
  owner,
  repo,
  number,
  detail,
}: {
  slug: string;
  owner: string;
  repo: string;
  number: number;
  detail: TenantPRDetailResponse;
}) {
  const router = useRouter();
  const rollup = detail.telemetry_rollup;
  const [stateFilter, setStateFilter] = useState<FindingStateFilter>("all");

  const latest = [...detail.runs].sort((a, b) => {
    const startA = runStartTime(a);
    const startB = runStartTime(b);
    return (startB ? new Date(startB).getTime() : 0) - (startA ? new Date(startA).getTime() : 0);
  })[0];
  const latestRaised = latest
    ? detail.findings.filter((f) => f.first_seen_run_id === latest.id).length
    : 0;
  const latestResolved = latest
    ? detail.findings.filter((f) => f.resolved_run_id === latest.id).length
    : 0;
  const openCount = detail.findings_rollup.by_state["open"] ?? 0;
  const resolvedCount = detail.findings_rollup.by_state["resolved"] ?? 0;
  const notVerifiableCount = detail.findings_rollup.by_state["not-verifiable"] ?? 0;

  const filteredFindings =
    stateFilter === "all"
      ? detail.findings
      : detail.findings.filter((f) => f.state === stateFilter);

  return (
    <>
      <dl className="grid grid-cols-2 gap-4 rounded-lg border bg-card p-4 min-[640px]:grid-cols-3 min-[900px]:grid-cols-5">
        <Stat label="Runs" value={String(rollup.run_count)} />
        <Stat label="Completed" value={`${rollup.success_count}/${rollup.run_count}`} />
        <Stat label="Total cost" value={fmtUSD(rollup.cost_usd)} />
        <Stat label="Total tokens" value={rollup.total_tokens.toLocaleString()} />
        <Stat
          label="Review time"
          value={rollup.wall_clock_ms > 0 ? fmtDuration(rollup.wall_clock_ms) : "-"}
        />
      </dl>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Latest review"
            subtitle={
              latest
                ? `Review #${latest.review_number} · ${fmtDateTime(latest.started_at)}`
                : "No reviews yet"
            }
          />
        }
        actions={
          latest ? (
            <Link
              href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(latest.id)}?tab=summary`}
              className="text-sm font-medium text-primary hover:underline"
            >
              Open review
            </Link>
          ) : undefined
        }
      >
        {latest ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <RunStatusBadge status={latest.status} audience="tenant" />
              <Badge variant="outline" className="font-mono">
                review #{latest.review_number}
              </Badge>
              <Badge variant="outline" className="font-mono">
                {latest.commit_sha.slice(0, 7)}
              </Badge>
              <span className="text-sm text-muted-foreground">
                {fmtUSD(latest.cost_usd)}
                {runDurationMs(latest) != null ? ` · ${fmtDuration(runDurationMs(latest)!)}` : ""}
              </span>
            </div>
            <p className="text-sm text-muted-foreground">
              This review raised <strong className="text-foreground">{latestRaised}</strong>{" "}
              {latestRaised === 1 ? "finding" : "findings"} and resolved{" "}
              <strong className="text-foreground">{latestResolved}</strong>;{" "}
              <strong className="text-foreground">{openCount}</strong>{" "}
              {openCount === 1 ? "finding remains" : "findings remain"} open on this PR.
            </p>
            <p className="text-sm text-muted-foreground">
              The verdict and the full narrative are in the review summary.
            </p>
          </div>
        ) : (
          <EmptyState
            title="No reviews yet."
            description="Trigger a review from the header, or open a PR in an installed repo and Boop will review it."
          />
        )}
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Findings"
            subtitle={`${openCount} open · ${resolvedCount} resolved · ${notVerifiableCount} not verifiable${
              detail.findings_truncated
                ? ` · showing the 200 newest of ${detail.findings_total}`
                : ""
            }`}
          />
        }
        actions={
          <PromptAgentDialog
            slug={slug}
            source={{ kind: "pr", owner, repo, number }}
          />
        }
      >
        {detail.findings.length === 0 ? (
          <EmptyState
            title="No findings recorded on this PR."
            description="Each review adds the findings it posts here, with its open or resolved lifecycle."
          />
        ) : (
          <div className="flex flex-col gap-3">
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              value={stateFilter}
              onValueChange={(v) => {
                if (v) setStateFilter(v as FindingStateFilter);
              }}
              aria-label="Filter findings by state"
            >
              <ToggleGroupItem value="all">
                All <span className="ml-1 text-muted-foreground">{detail.findings.length}</span>
              </ToggleGroupItem>
              <ToggleGroupItem value="open">
                Open <span className="ml-1 text-muted-foreground">{openCount}</span>
              </ToggleGroupItem>
              <ToggleGroupItem value="resolved">
                Resolved <span className="ml-1 text-muted-foreground">{resolvedCount}</span>
              </ToggleGroupItem>
            </ToggleGroup>
            <FindingsTable
              owner={owner}
              repo={repo}
              number={number}
              findings={filteredFindings}
            />
          </div>
        )}
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Reviews"
            subtitle={`Every review of this PR, newest first · ${detail.runs.length}`}
          />
        }
      >
        {detail.runs.length === 0 ? (
          <EmptyState
            title="No reviews on this PR."
            description="The first review will appear here with its commit, cost, and duration."
          />
        ) : (
          <SortableFeedList
            columns={[
              {
                key: "started_at",
                header: "Started",
                render: (r) => <span className="whitespace-nowrap">{fmtDateTime(r.started_at)}</span>,
              },
              {
                key: "review_number",
                header: "Review",
                render: (r) => <span className="font-mono">#{r.review_number}</span>,
              },
              {
                key: "status",
                header: "Status",
                render: (r) => <RunStatusBadge status={r.status} audience="tenant" />,
              },
              {
                key: "reason",
                header: "Trigger",
                render: (r) => (
                  <span className="text-muted-foreground">{reasonLabel(r.reason)}</span>
                ),
              },
              {
                key: "cost_usd",
                header: "Cost",
                align: "right",
                render: (r) => <span className="font-mono">{fmtUSD(r.cost_usd)}</span>,
              },
              {
                key: "duration",
                header: "Duration",
                align: "right",
                value: (r) => runDurationMs(r) ?? -1,
                render: (r) => {
                  const ms = runDurationMs(r);
                  return <span className="font-mono">{ms != null ? fmtDuration(ms) : "-"}</span>;
                },
              },
              {
                key: "commit_sha",
                header: "Commit",
                render: (r) => (
                  <span className="font-mono text-[length:var(--boop-font-size-2xs)]">
                    {r.commit_sha.slice(0, 7)}
                  </span>
                ),
              },
            ]}
            rows={[...detail.runs].sort((a, b) => {
              const startA = runStartTime(a);
              const startB = runStartTime(b);
              return (startB ? new Date(startB).getTime() : 0) - (startA ? new Date(startA).getTime() : 0);
            })}
            rowKey={(r) => r.id}
            defaultSortKey="started_at"
            defaultSortDir="desc"
            pageSize={100}
            titleKey="review_number"
            onRowClick={(r) =>
              router.push(`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(r.id)}`)
            }
            emptyLabel="No reviews of this PR yet."
            csvFilename="reviews-pr.csv"
          />
        )}
      </Surface>
    </>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-[length:var(--boop-font-size-2xs)] uppercase tracking-[0.07em] text-muted-foreground">
        {label}
      </dt>
      <dd className="mt-1 font-mono text-xl font-semibold text-foreground">{value}</dd>
    </div>
  );
}

function FindingsTable({
  owner,
  repo,
  number,
  findings,
}: {
  owner: string;
  repo: string;
  number: number;
  findings: TenantPRFinding[];
}) {
  const threadBase = githubPullURL(owner, repo, number);
  return (
    <DataTable
      columns={[
        // Lens and severity are filter dimensions, not columns
        // (BOOP-128): the same two values stopped repeating down
        // every row the moment they became tags.
        { key: "lens", header: "Lens", asFilter: true },
        { key: "severity", header: "Severity", asFilter: true },
        {
          key: "location",
          header: "Location",
          render: (f) =>
            f.path ? (
              <span className={MONO}>
                {f.path}
                {f.line ? `:${f.line}` : ""}
              </span>
            ) : (
              <span className="text-muted-foreground">-</span>
            ),
        },
        {
          key: "headline",
          header: "Finding",
          render: (f) => (
            <div>
              <strong className="font-[540] text-foreground">{f.headline}</strong>
              {f.rationale ? (
                <div className="mt-0.5 text-[length:var(--boop-font-size-2xs)] leading-relaxed text-muted-foreground">
                  {f.rationale}
                </div>
              ) : null}
            </div>
          ),
        },
        {
          key: "state",
          header: "State",
          value: (f) => f.state,
          render: (f) => (
            <div className="flex flex-col gap-1">
              <FindingStateBadge state={f.state} />
              {f.state === "resolved" && f.resolved_run_id ? (
                <span className="text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                  by {f.resolved_run_id.slice(-7)}
                </span>
              ) : null}
            </div>
          ),
        },
        {
          key: "discussion",
          header: "Discussion",
          render: (f) =>
            f.posted_comment_id ? (
              <a
                href={`${threadBase}#issuecomment-${f.posted_comment_id}`}
                target="_blank"
                rel="noreferrer"
                className="text-[length:var(--boop-font-size-2xs)] font-medium text-primary hover:underline"
              >
                GitHub thread
              </a>
            ) : (
              <span className="text-muted-foreground">-</span>
            ),
        },
      ]}
      rows={findings}
      rowKey={(f) => f.fingerprint}
      emptyLabel="No findings in this state."
      csvFilename="findings-pr.csv"
    />
  );
}

function FindingStateBadge({ state }: { state: TenantPRFinding["state"] }) {
  const config =
    state === "resolved"
      ? { icon: CheckIcon, label: "Resolved", className: "text-status-succeeded-fg" }
      : state === "not-verifiable"
        ? { icon: MinusIcon, label: "Not verifiable", className: "text-muted-foreground" }
        : { icon: CircleDotIcon, label: "Open", className: "text-status-running-fg" };
  const Icon = config.icon;
  return (
    <Badge
      variant="outline"
      className={cn("w-fit gap-1.5 rounded-sm border-border bg-transparent px-1.5 py-0 font-medium", config.className)}
    >
      <Icon aria-hidden />
      {config.label}
    </Badge>
  );
}

// The receiver's reason vocabulary is the canonical list: the webhook
// handler's reviewRequestRegex and the on-demand path
// (apps/receiver/internal/webhook/handler.go), documented in
// docs/webhook-contract.md. This is a presentation label, not a second
// enum; a new reason falls through to its wire value until someone
// gives it a friendlier name here.
function reasonLabel(reason?: string): string {
  if (!reason) return "-";
  if (reason.startsWith("pull_request.synchronize")) return "Push";
  if (reason.startsWith("pull_request.opened")) return "Opened";
  if (reason.startsWith("issue_comment")) return "Comment";
  if (reason.includes("on-demand") || reason.includes("manual")) return "Manual";
  return reason;
}

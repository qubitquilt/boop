import Link from "next/link";
import { notFound } from "next/navigation";
import {
  PageContainer,
  ProfileBadge,
  RunStatusBadge,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import { serverGet, ServerApiError } from "@/lib/server-api";
import type { TenantRun } from "@boop/api-client/tenant";
import {
  fmtDateTime,
  fmtDuration,
  fmtUSD,
  runDurationMs,
} from "@/lib/client-api";
import { SummaryTab } from "./summary-tab";
import { FindingsTab } from "./findings-tab";
import { TelemetryTab } from "./telemetry-tab";
import { FeedbackTab } from "./feedback-tab";
import { HistoryTab } from "./history-tab";
import { StagesTab } from "./stages-tab";
import { RunTabsNav } from "./_run-tabs-nav";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { runApiPath } from "./_run-api";
import { PromptAgentDialog } from "@/app/_components/prompt-agent-dialog";

// Static page title. The page renders as "Run detail" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Run detail" };

/**
 * BOOP-38: the run-detail shell: header bar + tab
 * navigation. BOOP-479: each tab is a server component that
 * fetches its own slice when rendered, so a tab switch costs
 * one upstream read (plus the run itself) instead of the
 * seven the eager fetch used to pay. The timeline and feedback
 * tabs render client components below their server data fetch. History derives
 * from the runs list (D2) and summary deep-links to GitHub
 * (D3).
 */

const TABS = [
  "summary",
  "stages",
  "findings",
  "telemetry",
  "feedback",
  "history",
] as const;

type TabKey = (typeof TABS)[number];

export default async function RunDetailPage(props: {
  params: Promise<{ slug: string; id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const searchParams = await props.searchParams;
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);
  const runID = decodeUrlSegment(params.id);
  const tab: TabKey =
    TABS.find((t) => t === (searchParams.tab ?? "summary")) ?? "summary";

  let run: TenantRun;
  try {
    run = await serverGet<TenantRun>(runApiPath(slug, runID));
  } catch (err) {
    if (
      err instanceof ServerApiError &&
      (err.status === 404 || err.status === 403)
    )
      notFound();
    throw err;
  }
  const runDuration = runDurationMs(run);

  const isPRRun = run.pr_number > 0;
  const runTitle = isPRRun
    ? `${run.owner}/${run.repo}#${run.pr_number}`
    : `${run.owner}/${run.repo}`;
  const runSubtitle = isPRRun
    ? `Review #${run.review_number}`
    : `${run.facet ?? "workflow"} run`;

  return (
    <PageContainer gap="gap-4">
      <div>
        <Link
          href={`/t/${encodeURIComponent(slug)}/runs`}
          className="text-sm font-medium text-link underline-offset-4 hover:underline"
        >
          ← Back to runs
        </Link>
      </div>
      <Surface
        className="[&>[data-slot=card-header]]:flex-wrap [&>[data-slot=card-header]>div:first-child]:w-full sm:[&>[data-slot=card-header]>div:first-child]:w-auto [&>[data-slot=card-header]>div:last-child]:max-w-full [&>[data-slot=card-header]>div:last-child]:flex-wrap"
        header={
          <SurfaceHeaderTitle
            title={runTitle}
            subtitle={runSubtitle}
          />
        }
        actions={
          <>
            <RunStatusBadge status={run.status} audience="tenant" />
            <ProfileBadge profile={run.facet ?? "review"} />
            {isPRRun ? (
              <PromptAgentDialog slug={slug} source={{ kind: "run", runID }} />
            ) : null}
            {isPRRun ? (
              <Link
                href={`/t/${encodeURIComponent(slug)}/prs/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.repo)}/${run.pr_number}`}
                className="inline-flex min-h-8 items-center rounded-sm border border-input px-2.5 text-sm font-medium text-foreground hover:bg-accent hover:text-accent-foreground"
              >
                View pull request
              </Link>
            ) : null}
          </>
        }
      >
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-5">
          <RunFact label="Model" value={run.model || "Default model"} />
          <RunFact label="Cost" value={fmtUSD(run.cost_usd)} mono />
          <RunFact label="Started" value={fmtDateTime(run.started_at)} />
          <RunFact
            label="Duration"
            value={
              runDuration === null ? "In progress" : fmtDuration(runDuration)
            }
          />
          <RunFact label="Commit" value={run.commit_sha.slice(0, 7)} mono />
        </dl>
        {run.reason ? (
          <p className="mt-4 border-t border-border pt-3 text-sm text-muted-foreground">
            Triggered by {run.reason}
          </p>
        ) : null}
      </Surface>

      <RunTabsNav />

      {/* BOOP-478: the panel the Tabs bar's aria-controls points at.
          One panel is rendered at a time (BOOP-479), so the id follows
          the active key. */}
      <div
        id={`boop-tabpanel-${tab}`}
        role="tabpanel"
        aria-labelledby={`boop-tab-${tab}`}
        className="pt-2"
      >
        {tab === "summary" ? (
          <SummaryTab slug={slug} runID={runID} run={run} />
        ) : null}
        {tab === "stages" ? (
          <StagesTab slug={slug} runID={runID} run={run} />
        ) : null}
        {tab === "findings" ? (
          <FindingsTab slug={slug} runID={runID} run={run} />
        ) : null}
        {tab === "telemetry" ? <TelemetryTab slug={slug} runID={runID} /> : null}
        {tab === "feedback" ? <FeedbackTab slug={slug} runID={runID} /> : null}
        {tab === "history" ? <HistoryTab slug={slug} run={run} /> : null}
      </div>
    </PageContainer>
  );
}

function RunFact({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={
          mono
            ? "mt-1 truncate font-mono text-sm text-foreground"
            : "mt-1 truncate text-sm text-foreground"
        }
      >
        {value}
      </dd>
    </div>
  );
}

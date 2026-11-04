"use client"; // exists because DataTable is a client component (RSC cannot pass render/value/rowKey functions)

import type { ComponentType, SVGProps } from "react";
import {
  Badge,
  CheckIcon,
  CircleIcon,
  DataTable,
  EmptyState,
  Surface,
  SurfaceHeaderTitle,
  XIcon,
} from "@boop/ui";
import { cn } from "@boop/ui/lib/utils";
import { githubPullURL } from "@/lib/github";
import type { TenantFinding, TenantRun } from "@boop/api-client/tenant";

/**
 * BOOP-38: the findings table: the findings tab's client render
 * half. One row per finding: lens, severity, path:line,
 * rationale, posted/rejected state. Posted rows link to the
 * inline GitHub comment when the comment anchor is derivable.
 * The tab's server half (`findings-tab.tsx`) fetches the rows.
 */

// A finding's posting state is its own meaning, not a run status.
// The run-status badges here read "Completed" / "Canceled" for what is
// actually "posted to the thread" / "rejected by the kill filter".
type FindingState = "posted" | "rejected" | "not-posted";

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

const FINDING_STATES: Record<
  FindingState,
  { icon: Icon; label: string; className: string; testid: string }
> = {
  posted: {
    icon: CheckIcon,
    label: "Posted",
    className: "text-status-succeeded-fg",
    testid: "finding-state-posted",
  },
  rejected: {
    icon: XIcon,
    label: "Rejected",
    className: "text-status-failed-fg",
    testid: "finding-state-rejected",
  },
  "not-posted": {
    icon: CircleIcon,
    label: "Not posted",
    className: "text-muted-foreground",
    testid: "finding-state-not-posted",
  },
};

function FindingStateBadge({ state }: { state: FindingState }) {
  const s = FINDING_STATES[state];
  const Icon = s.icon;
  return (
    <Badge
      variant="outline"
      data-testid={s.testid}
      className={cn(
        "gap-1.5 rounded-sm border-border bg-transparent px-1.5 py-0 font-medium",
        s.className,
      )}
    >
      <Icon aria-hidden />
      {s.label}
    </Badge>
  );
}

type FindingRow = TenantFinding & { thread_base: string };

export function FindingsTable({
  run,
  findings,
}: {
  run: TenantRun;
  findings: TenantFinding[];
}) {
  if (findings.length === 0) {
    return (
      <Surface
        header={<SurfaceHeaderTitle title="Findings" subtitle="This run recorded no findings" />}
      >
        <EmptyState
          title="No findings in this run."
          description="A clean review is a result. The summary tab records what the run inspected."
        />
      </Surface>
    );
  }
  const threadBase = githubPullURL(run.owner, run.repo, run.pr_number);
  const rows: FindingRow[] = findings.map((f) => ({ ...f, thread_base: threadBase }));
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Findings"
          subtitle={`${findings.length} ${findings.length === 1 ? "finding" : "findings"} · ${findings.filter((f) => f.posted).length} posted`}
        />
      }
    >
      <DataTable<FindingRow>
        columns={[
          // BOOP-131: lens and severity are filter dimensions, not
          // columns: the same two values stopped repeating down
          // every row the moment they became BOOP-128 tags.
          { key: "lens", header: "Lens", asFilter: true },
          { key: "severity", header: "Severity", asFilter: true },
          {
            key: "location",
            header: "Location",
            render: (f) =>
              f.path ? (
                <code
                  style={{
                    fontFamily:
                      "var(--boop-font-mono, ui-monospace, monospace)",
                    color: "var(--boop-fg-soft)",
                    fontSize: "var(--boop-font-size-2xs)",
                  }}
                >
                  {f.path}
                  {f.line != null ? `:${f.line}` : ""}
                </code>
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
            render: (f) =>
              f.posted ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <FindingStateBadge state="posted" />
                  {f.posted_comment_id ? (
                    <a
                      href={`${f.thread_base}#issuecomment-${f.posted_comment_id}`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[length:var(--boop-font-size-2xs)] font-medium text-primary hover:underline"
                    >
                      view on GitHub
                    </a>
                  ) : (
                    <a
                      href={f.thread_base}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[length:var(--boop-font-size-2xs)] font-medium text-primary hover:underline"
                    >
                      PR thread
                    </a>
                  )}
                </div>
              ) : (
                <div>
                  <FindingStateBadge state={f.rejected_reason ? "rejected" : "not-posted"} />
                  {f.rejected_reason ? (
                    <div className="mt-0.5 text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                      {f.rejected_reason}
                    </div>
                  ) : null}
                </div>
              ),
          },
        ]}
        rows={rows}
        rowKey={(f) => String(f.pk)}
        emptyLabel="No findings."
        csvFilename={`findings-${run.id}.csv`}
      />
    </Surface>
  );
}

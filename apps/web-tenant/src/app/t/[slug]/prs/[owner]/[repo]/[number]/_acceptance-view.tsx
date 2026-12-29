import {
  ACCEPTANCE_DIMENSION_LABELS,
  AcceptanceStrip,
  Badge,
  Surface,
  SurfaceHeaderTitle,
  acceptanceOutcome,
} from "@boop/ui";
import type {
  AcceptanceResult,
  MergeRecord,
} from "@boop/api-client/tenant";
import { acceptanceCriteriaFromResults } from "@/lib/acceptance";
import { LocalTime } from "@/app/_components/local-time";

/**
 * BOOP-556 (#1066): the PR hub's acceptance strip and merge record.
 *
 * One strip holds the newest review's results, one row per criterion,
 * with the question, verdict, confidence, and threshold. The merge
 * record names the foreman run that merged (or the branch-protection
 * refusal), the criteria that passed, and when it happened.
 */
export function PRAcceptanceView({
  slug,
  results,
  records,
}: {
  slug: string;
  results: AcceptanceResult[];
  records: MergeRecord[];
}) {
  const criteria = acceptanceCriteriaFromResults(results);
  const failed = criteria.some((c) => acceptanceOutcome(c) === "not-met");
  const passedLabels = criteria
    .filter((c) => acceptanceOutcome(c) === "met")
    .map((c) => ACCEPTANCE_DIMENSION_LABELS[c.dimension] ?? c.dimension);

  if (criteria.length === 0 && records.length === 0) return null;

  return (
    <div className="flex flex-col gap-4" data-testid="pr-acceptance-view">
      {criteria.length > 0 ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Acceptance"
              subtitle="The newest review's criteria results"
            />
          }
        >
          <AcceptanceStrip criteria={criteria} />
          {failed ? (
            <p
              data-testid="acceptance-not-passed"
              className="mt-3 mb-0 text-sm font-medium text-status-failed-fg"
            >
              The acceptance criteria did not pass.
            </p>
          ) : null}
        </Surface>
      ) : null}

      {records.length > 0
        ? [...records].reverse().map((record) => {
            const refused =
              record.outcome === "merge_refused_by_branch_protection";
            return (
              <Surface
                key={record.id}
                header={
                  <SurfaceHeaderTitle
                    title="Merge record"
                    subtitle="Who merged this pull request, and against which criteria"
                  />
                }
              >
                <div
                  data-testid="merge-record"
                  className="flex flex-col gap-2 text-sm"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant="outline"
                      className={
                        refused
                          ? "gap-1.5 text-status-failed-fg border-tier-blocking-border"
                          : "gap-1.5 text-status-succeeded-fg border-tier-optional-border"
                      }
                    >
                      {refused
                        ? "Merge refused by branch protection"
                        : "Merged"}
                    </Badge>
                    <span className="text-muted-foreground">
                      by the BoopPr foreman
                      {record.foreman_run_id ? (
                        <>
                          {" "}
                          (
                          <a
                            href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(record.foreman_run_id)}`}
                            className="font-mono text-xs text-primary hover:underline"
                          >
                            run {record.foreman_run_id}
                          </a>
                          )
                        </>
                      ) : null}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      <LocalTime iso={record.created_at} />
                    </span>
                  </div>
                  <p className="m-0 text-muted-foreground">
                    Criteria passed:{" "}
                    {passedLabels.length > 0
                      ? passedLabels.join(", ")
                      : "none"}
                  </p>
                  {refused ? (
                    <p
                      data-testid="merge-record-refusal"
                      className="m-0 text-muted-foreground"
                    >
                      Branch protection refused the merge. The plan halted and
                      the item was blocked.
                    </p>
                  ) : record.merge_commit_sha ? (
                    <p className="m-0 font-mono text-xs text-muted-foreground">
                      Merge commit {record.merge_commit_sha.slice(0, 7)}
                    </p>
                  ) : null}
                </div>
              </Surface>
            );
          })
        : null}
    </div>
  );
}

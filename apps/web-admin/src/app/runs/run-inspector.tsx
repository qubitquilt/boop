"use client";

import Link from "next/link";

import { BoopMascot, ProfileBadge, RunStatusBadge, Surface } from "@boop/ui";
import { fmtDuration } from "@boop/ui/lib/duration";
import type { AdminRunsResponse } from "@boop/api-client/admin";
import { runExecutionStart, runStartTime } from "../../lib/run-time";

/**
 * The run inspector — the right-hand panel of the runs split view.
 *
 * It is a preview, not the detail: the full trace (the stage
 * waterfall, the logs, the artifacts) lives on `/runs/[id]`, and the
 * panel links there. What the panel does is answer "which run am I
 * looking at, and did it pass" without leaving the list.
 */

type Run = AdminRunsResponse["runs"][number];

export type RunInspectorProps = {
  run: Run | null;
};


function runDurationMs(run: Run): number | null {
  if (typeof run.duration_ms === "number" && run.duration_ms > 0) return run.duration_ms;
  const start = runExecutionStart(run);
  if (!run.ended_at || !start) return null;
  const ms = new Date(run.ended_at).getTime() - new Date(start).getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-border py-2 last:border-b-0">
      <span className="text-[length:var(--boop-font-size-xs)] text-muted-foreground">
        {label}
      </span>
      <span className="truncate text-right font-mono text-[length:var(--boop-font-size-xs)] text-foreground">
        {children}
      </span>
    </div>
  );
}

export function RunInspector({ run }: RunInspectorProps) {
  if (!run) {
    return (
      <Surface className="flex h-full flex-col items-center justify-center gap-3 p-5 text-center">
        <BoopMascot variant="head" size={48} />
        <p className="text-[length:var(--boop-font-size-sm)] text-muted-foreground">
          Pick a run to inspect it.
        </p>
      </Surface>
    );
  }

  const ms = runDurationMs(run);
  const telemetry = run.telemetry;
  const isSucceeded = run.status === "succeeded";
  const isFailed = run.status === "failed";
  const isCanceled = run.status === "canceled";
  const isInFlight = !isSucceeded && !isFailed && !isCanceled;

  const verdictCardClass = isSucceeded
    ? "mt-4 rounded-md border border-tier-optional-border bg-tier-optional-bg p-4"
    : isFailed
      ? "mt-4 rounded-md border border-tier-blocking-border bg-tier-blocking-bg p-4"
      : isCanceled
        ? "mt-4 rounded-md border border-border bg-muted p-4"
        : "mt-4 rounded-md border border-border bg-secondary p-4";
  const verdictLabelClass = isSucceeded
    ? "flex items-center gap-1.5 text-[length:var(--boop-font-size-2xs)] font-bold uppercase tracking-wider text-tier-optional"
    : isFailed
      ? "flex items-center gap-1.5 text-[length:var(--boop-font-size-2xs)] font-bold uppercase tracking-wider text-tier-blocking"
      : isCanceled
        ? "flex items-center gap-1.5 text-[length:var(--boop-font-size-2xs)] font-bold uppercase tracking-wider text-muted-foreground"
        : "flex items-center gap-1.5 text-[length:var(--boop-font-size-2xs)] font-bold uppercase tracking-wider text-link";
  const verdictHeading = isSucceeded
    ? "Run completed"
    : isFailed
      ? "Run failed"
      : isCanceled
        ? "Run canceled"
        : "Run in progress";
  const verdictBody = isSucceeded
    ? "This run completed without errors. Open it to inspect the full stage trace, telemetry, and findings."
    : isFailed
      ? (run.error ??
          run.failure_class ??
          "This run failed. Open it for failure details and logs.")
      : isCanceled
        ? "This run was canceled."
        : "This run is in progress. Open it to follow live stages and logs.";

  return (
    <Surface className="flex h-full flex-col justify-between p-5" data-testid="run-inspector">
      <div>
        <div className="flex items-center gap-3 border-b border-border pb-4">
          <BoopMascot variant="head" size={48} />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate font-mono text-[length:var(--boop-font-size-sm)] font-bold text-foreground">
                {run.owner}/{run.repo}#{run.pr_number}
              </span>
            </div>
            <p className="mt-0.5 text-[length:var(--boop-font-size-xs)] text-muted-foreground">
              {run.tenant_id ?? "legacy tenant"} · {run.commit_sha.slice(0, 7)}
            </p>
          </div>
        </div>

        {/* Status summary — reflects the run's actual lifecycle state. */}
        <div className={verdictCardClass}>
          <div className="mb-2 flex items-center justify-between">
            <span className={verdictLabelClass}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
                {isSucceeded ? (
                  <path
                    d="m5 12 4 4L19 6"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                ) : isFailed ? (
                  <path
                    d="M12 8v5m0 3.5v.5"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                  />
                ) : isInFlight ? (
                  <circle cx="12" cy="12" r="7" stroke="currentColor" strokeWidth="2.2" />
                ) : (
                  <path d="M7 12h10" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
                )}
              </svg>
              {verdictHeading}
            </span>
            <span className="font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
              {ms != null ? fmtDuration(ms) : "—"}
            </span>
          </div>
          <p className="text-[length:var(--boop-font-size-xs)] leading-relaxed text-foreground">
            {verdictBody}
          </p>
        </div>

        {/* The telemetry breakdown. */}
        <div className="mt-4">
          <Row label="Status">
            <RunStatusBadge status={run.status} />
          </Row>
          <Row label="Profile">
            <ProfileBadge profile={run.facet ?? "review"} />
          </Row>
          <Row label="Model">{telemetry?.model ?? "—"}</Row>
          <Row label="Tokens (in / out)">
            {telemetry
              ? `${telemetry.input_tokens.toLocaleString()} / ${telemetry.output_tokens.toLocaleString()}`
              : "—"}
          </Row>
          <Row label="Cost">
            {telemetry ? `$${telemetry.cost_usd.toFixed(4)}` : "—"}
          </Row>
          <Row label="Started / waited">
            {runStartTime(run)?.slice(0, 16).replace("T", " ") ?? "—"}
          </Row>
        </div>
      </div>

      <div className="mt-6 flex items-center justify-between border-t border-border pt-4">
        <span className="text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
          The full trace lives on the run page.
        </span>
        <Link
          href={`/runs/${encodeURIComponent(run.id)}`}
          data-testid="run-inspector-open"
          className="inline-flex items-center gap-1 rounded-md border border-input bg-card px-3 py-1.5 text-[length:var(--boop-font-size-xs)] font-bold text-foreground hover:bg-accent hover:text-accent-foreground"
        >
          Open the run
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden>
            <path
              d="m9 18 6-6-6-6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </Link>
      </div>
    </Surface>
  );
}

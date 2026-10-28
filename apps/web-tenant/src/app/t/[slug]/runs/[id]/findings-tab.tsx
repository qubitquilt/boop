"use client"; // exists because DataTable is a client component (RSC cannot pass render/value/rowKey functions)

import { Badge, DataTable, Surface, SurfaceHeaderTitle } from "@boop/ui";
import { cn } from "@boop/ui/lib/utils";
import type { TenantFinding, TenantRun } from "@boop/api-client/tenant";

/**
 * BOOP-38: the findings tab. One row per finding — lens,
 * severity, path:line, rationale, posted/rejected state.
 * Posted rows link to the inline GitHub comment when the
 * comment anchor is derivable.
 */

// A finding's posting state is its own meaning — not a run status.
// The run-status badges here read "Completed" / "Canceled" for what is
// actually "posted to the thread" / "rejected by the kill filter".
type FindingState = "posted" | "rejected" | "not-posted";

const FINDING_STATES: Record<
  FindingState,
  { glyph: string; label: string; className: string; testid: string }
> = {
  posted: { glyph: "✓", label: "Posted", className: "text-status-succeeded-fg", testid: "finding-state-posted" },
  rejected: { glyph: "✕", label: "Rejected", className: "text-status-failed-fg", testid: "finding-state-rejected" },
  "not-posted": { glyph: "○", label: "Not posted", className: "text-muted-foreground", testid: "finding-state-not-posted" },
};

function FindingStateBadge({ state }: { state: FindingState }) {
  const s = FINDING_STATES[state];
  return (
    <Badge
      variant="outline"
      data-testid={s.testid}
      className={cn(
        "gap-1.5 rounded-sm bg-transparent border-border px-1.5 py-0 font-medium",
        s.className,
      )}
    >
      <span aria-hidden>{s.glyph}</span>
      {s.label}
    </Badge>
  );
}

type FindingRow = TenantFinding & { thread_base: string };

export function FindingsTab({
  run,
  findings,
}: {
  run: TenantRun;
  findings: TenantFinding[];
}) {
  if (findings.length === 0) {
    return (
      <p
        style={{
          color: "var(--boop-fg-faint)",
          fontSize: "var(--boop-font-size-sm)",
        }}
      >
        This run recorded no findings.
      </p>
    );
  }
  const threadBase = `https://github.com/${run.owner}/${run.repo}/pull/${run.pr_number}`;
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
          // columns — the same two values stopped repeating down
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
                <span style={{ color: "var(--boop-fg-faint)" }}>—</span>
              ),
          },
          {
            key: "headline",
            header: "Finding",
            render: (f) => (
              <div>
                <strong
                  style={{
                    color: "var(--boop-fg)",
                    fontWeight: 540,
                  }}
                >
                  {f.headline}
                </strong>
                {f.rationale ? (
                  <div
                    style={{
                      color: "var(--boop-fg-muted)",
                      fontSize: "var(--boop-font-size-2xs)",
                      marginTop: 2,
                      lineHeight: 1.5,
                    }}
                  >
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
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <FindingStateBadge state="posted" />
                  {f.posted_comment_id ? (
                    <a
                      href={`${f.thread_base}#issuecomment-${f.posted_comment_id}`}
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: "var(--boop-accent-on-soft)", fontSize: "var(--boop-font-size-2xs)" }}
                    >
                      view on GitHub
                    </a>
                  ) : (
                    <a
                      href={f.thread_base}
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: "var(--boop-accent-on-soft)", fontSize: "var(--boop-font-size-2xs)" }}
                    >
                      PR thread
                    </a>
                  )}
                </div>
              ) : (
                <div>
                  <FindingStateBadge state={f.rejected_reason ? "rejected" : "not-posted"} />
                  {f.rejected_reason ? (
                    <div
                      style={{
                        color: "var(--boop-fg-faint)",
                        fontSize: "var(--boop-font-size-2xs)",
                        marginTop: 2,
                      }}
                    >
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

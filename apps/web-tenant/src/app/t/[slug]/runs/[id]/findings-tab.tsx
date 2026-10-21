"use client"; // exists because DataTable is a client component (RSC cannot pass render/value/rowKey functions)

import { DataTable, RunStatusBadge, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { TenantFinding, TenantRun } from "@boop/api-client/tenant";

/**
 * BOOP-38: the findings tab. One row per finding — lens,
 * severity, path:line, rationale, posted/rejected state.
 * Posted rows link to the inline GitHub comment when the
 * comment anchor is derivable.
 */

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
          subtitle={`${findings.length} findings · ${findings.filter((f) => f.posted).length} posted`}
        />
      }
      padding={0}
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
                  <RunStatusBadge status="succeeded" />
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
                  <RunStatusBadge status="canceled" />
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

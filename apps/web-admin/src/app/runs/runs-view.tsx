"use client";

import { useState } from "react";

import { Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { AdminRunsResponse, AdminTenantEntry } from "@boop/api-client/admin";

import { RunInspector } from "./run-inspector";
import { RunsFilters } from "./runs-filters";
import { RunsKpis } from "./runs-kpis";
import { RunsTable } from "./runs-table";

/**
 * The runs split view.
 *
 * The table on the left, the inspector on the right. Clicking a row
 * selects it for the inspector rather than navigating: the point of a
 * split view is comparing runs without losing your place, and the
 * inspector's "Open the run" leads to the full trace.
 */

type Run = AdminRunsResponse["runs"][number];

export type RunsViewProps = {
  runs: Run[];
  tenants: AdminTenantEntry[];
  /** The page's fetch limit. */
  limit: number;
  /** The filter values as they came off the URL. */
  filters: {
    status: string;
    tenant: string;
    owner: string;
    repo: string;
    from: string;
    to: string;
  };
  /** The error from the fetch, if it failed. */
  error: string | null;
};

export function RunsView({ runs, tenants, limit, filters, error }: RunsViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = runs.find((r) => r.id === selectedId) ?? null;

  return (
    <div
      className="flex flex-col gap-6"
      style={{ padding: "var(--boop-gutter)" }}
    >
      <RunsKpis runs={runs} limit={limit} />

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Filters"
            subtitle={error ? `Failed to load: ${error}` : `${runs.length} runs`}
          />
        }
        padding="var(--boop-spacing-lg)"
      >
        <RunsFilters
          status={filters.status}
          tenant={filters.tenant}
          owner={filters.owner}
          repo={filters.repo}
          from={filters.from}
          to={filters.to}
          tenants={tenants}
        />
      </Surface>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
        <Surface
          className="xl:col-span-2"
          header={
            <SurfaceHeaderTitle
              title="Runs"
              subtitle="Click a row to inspect it."
            />
          }
          padding={0}
        >
          <RunsTable
            runs={runs}
            selectedId={selectedId}
            onSelect={(run) => setSelectedId(run.id === selectedId ? null : run.id)}
          />
        </Surface>
        <RunInspector run={selected} />
      </div>
    </div>
  );
}

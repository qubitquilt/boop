"use client";

import { useState, useSyncExternalStore } from "react";

import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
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
 * inspector's "Open the run" leads to the full trace. On tablet/phone
 * viewports below `xl`, the inspector opens in a slide-over Sheet so
 * tapping a row gives immediate feedback while keeping one inspector in
 * the DOM at any viewport.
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

// Matches Tailwind v4's `xl:` breakpoint (`--breakpoint-xl: 80rem` / 1280px).
const DESKTOP_INSPECTOR_QUERY = "(min-width: 80rem)";

function subscribeDesktopInspector(onChange: () => void): () => void {
  const media = window.matchMedia(DESKTOP_INSPECTOR_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function getDesktopInspectorSnapshot(): boolean {
  return window.matchMedia(DESKTOP_INSPECTOR_QUERY).matches;
}

function getDesktopInspectorServerSnapshot(): boolean {
  return false;
}

export function RunsView({ runs, tenants, limit, filters, error }: RunsViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const isDesktop = useSyncExternalStore(
    subscribeDesktopInspector,
    getDesktopInspectorSnapshot,
    getDesktopInspectorServerSnapshot,
  );
  const selected = runs.find((r) => r.id === selectedId) ?? null;

  return (
    <div className="flex flex-col gap-6 p-[var(--boop-gutter)]">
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
        >
          <RunsTable
            runs={runs}
            selectedId={selectedId}
            onSelect={(run) => setSelectedId(run.id === selectedId ? null : run.id)}
          />
        </Surface>
        <div className="hidden xl:block">
          <RunInspector run={isDesktop ? selected : null} />
        </div>
      </div>

      {!isDesktop ? (
        <Sheet
          open={selected !== null}
          onOpenChange={(open) => {
            if (!open) setSelectedId(null);
          }}
        >
          <SheetContent side="right" className="overflow-y-auto p-3">
            <SheetHeader className="sr-only">
              <SheetTitle>Run inspector</SheetTitle>
              <SheetDescription>Inspect the selected run summary and open its full trace.</SheetDescription>
            </SheetHeader>
            {selected ? <RunInspector run={selected} /> : null}
          </SheetContent>
        </Sheet>
      ) : null}
    </div>
  );
}

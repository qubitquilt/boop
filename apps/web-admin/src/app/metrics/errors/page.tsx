import { Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { components } from "@boop/api-client/admin";
import { adminSystemHealth } from "@boop/api-client/admin";
import { adminApi } from "../../../lib/admin-api";
import { AdminApiProvider } from "../../../lib/admin-api-client";
import { SeriesExplorer } from "../series-explorer";
import { FailureClassTable } from "../../system/failure-class-table";


// Static page title. The page renders as "Error overlay" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Error overlay" };

// BOOP-141: the /metrics/errors deep dive — the same series
// endpoint with the errors overlay sliced, plus the
// failure-class breakdown from BOOP-140. The health endpoint's
// split is a fixed 30-day window, so the table is captioned
// accordingly even when the chart shows a custom range.

export const dynamic = "force-dynamic";

export default async function ErrorsPage() {
  let failureClasses: components["schemas"]["SystemHealthFailureClass"][] = [];
  try {
    const api = await adminApi();
    const health = await adminSystemHealth(api);
    failureClasses = health.performance.failure_classes;
  } catch {
    // The chart is the page's job; the table degrades to empty.
  }
  return (
    <div style={{ padding: "var(--boop-gutter)", maxWidth: 1280, display: "flex", flexDirection: "column", gap: "var(--boop-spacing-xl)" }}>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Errors"
            subtitle="Error overlay over the runs series"
          />
        }
      >
        <AdminApiProvider>
          <SeriesExplorer overlayErrors />
        </AdminApiProvider>
      </Surface>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Failure classes (30d)"
            subtitle="How failed runs were classified by the reconciler"
          />
        }
      >
        <FailureClassTable rows={failureClasses} />
      </Surface>
    </div>
  );
}

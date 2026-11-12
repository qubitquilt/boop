import { Surface, SurfaceHeaderTitle } from "@boop/ui";
import { AdminApiProvider } from "../../../lib/admin-api-client";
import { SeriesExplorer } from "../series-explorer";


// Static page title. The page renders as "Series explorer" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Series explorer" };

// BOOP-141: the /metrics/series deep dive — the orphaned
// SeriesExplorer (BOOP-44) finally mounted. TimeRangePicker +
// the series fetch + SeriesChart, exactly the component's
// contract; wiring it is deletion of dead weight, not new UI.
// The provider wrapper is the established server-page →
// client-inner pattern (persona-preview, feature-flags).

export default function SeriesPage() {
  return (
    <div className="mx-auto w-full max-w-7xl p-[var(--boop-gutter)]">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Series"
            subtitle="Time-series runs and errors over a custom window"
          />
        }
      >
        <AdminApiProvider>
          <SeriesExplorer />
        </AdminApiProvider>
      </Surface>
    </div>
  );
}

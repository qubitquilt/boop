import Link from "next/link";
import { Surface, SurfaceHeaderTitle } from "@boop/ui";
import { AdminApiProvider } from "../../../lib/admin-api-client";
import { SeriesExplorer } from "../series-explorer";

export const metadata = { title: "Series explorer" };

export default function SeriesPage() {
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-6 p-[var(--boop-gutter)]">
      <div>
        <Link
          href="/metrics"
          className="text-sm font-medium text-link underline-offset-4 hover:underline"
        >
          ← Back to metrics
        </Link>
      </div>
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

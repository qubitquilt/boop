import { AdminApiProvider } from "../../../lib/admin-api-client";
import { SeriesExplorer } from "../series-explorer";

// BOOP-287b: the /metrics/series deep dive.

export default function SeriesPage() {
  return (
    <div style={{ padding: "1rem" }}>
      <h1 style={{ marginTop: 0 }}>Series</h1>
      <AdminApiProvider>
        <SeriesExplorer />
      </AdminApiProvider>
    </div>
  );
}

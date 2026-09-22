import { AdminApiProvider } from "../../../lib/admin-api-client";
import { SeriesExplorer } from "../series-explorer";

// BOOP-287b: the /metrics/errors deep dive — the same
// series endpoint with the errors field sliced (D5: no new
// endpoint; the chart shows the error share per bucket).

export default function ErrorsPage() {
  return (
    <div style={{ padding: "1rem" }}>
      <h1 style={{ marginTop: 0 }}>Errors</h1>
      <AdminApiProvider>
        <SeriesExplorer overlayErrors />
      </AdminApiProvider>
    </div>
  );
}

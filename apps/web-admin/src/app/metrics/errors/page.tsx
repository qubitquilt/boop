import Link from "next/link";
import { Alert, AlertDescription, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { components } from "@boop/api-client/admin";
import { adminSystemHealth } from "@boop/api-client/admin";
import { adminApi } from "../../../lib/admin-api";
import { AdminApiProvider } from "../../../lib/admin-api-client";
import { SeriesExplorer } from "../series-explorer";
import { FailureClassTable } from "../../system/failure-class-table";

export const metadata = { title: "Error overlay" };

export const dynamic = "force-dynamic";

export default async function ErrorsPage() {
  let failureClasses: components["schemas"]["SystemHealthFailureClass"][] = [];
  let healthError: string | null = null;
  try {
    const api = await adminApi();
    const health = await adminSystemHealth(api);
    failureClasses = health.performance.failure_classes;
  } catch (err) {
    healthError = err instanceof Error ? err.message : String(err);
  }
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
        {healthError ? (
          <Alert variant="destructive" role="alert">
            <AlertDescription>
              Failed to load failure classes: {healthError}
            </AlertDescription>
          </Alert>
        ) : (
          <FailureClassTable rows={failureClasses} />
        )}
      </Surface>
    </div>
  );
}

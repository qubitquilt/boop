import type { components } from "@boop/api-client";
import { Surface, SurfaceHeaderTitle } from "@boop/ui";
import { adminApi } from "../../../lib/admin-api";
import { SecretRotationTable } from "./secret-rotation-table";


// Static page title. The page renders as "Secret rotation" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Secret rotation" };

// BOOP-44 (D8): the secret-rotation status page.
// Read-only; the receiver reports what it knows from its
// env + KMS metadata — fingerprints only, never secret
// bytes. last_rotated is null where the source cannot know;
// the docs/secrets.md runbook is the operator record.

export const dynamic = "force-dynamic";

type SecretRotationEntry = components["schemas"]["AdminSecretRotationResponse"]["secrets"][number];

export default async function SecretRotationPage() {
  let secrets: SecretRotationEntry[] = [];
  let error: string | null = null;
  try {
    const data = await (await adminApi()).adminSecretRotation();
    secrets = data.secrets ?? [];
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return (
    <div className="mx-auto w-full max-w-[980px] p-[var(--boop-gutter)]">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Secret rotation"
            subtitle={
              error
                ? `Failed to load: ${error}`
                : "Rotation status for every secret the receiver boots with"
            }
          />
        }
      >
        <SecretRotationTable secrets={secrets} />
        <p className="mt-4 mb-0 text-xs text-muted-foreground">
          Rotation runbooks live in docs/secrets.md. A secret that is
          not Configured means the receiver booted without it — check
          the boot logs.
        </p>
      </Surface>
    </div>
  );
}

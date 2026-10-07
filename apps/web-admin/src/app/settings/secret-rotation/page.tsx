import type { components } from "@boop/api-client";
import { Surface, SurfaceHeaderTitle, DataTable } from "@boop/ui";
import { adminApi } from "../../../lib/admin-api";

// BOOP-287e (D8): the secret-rotation status page.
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
    <div
      style={{
        padding: "var(--boop-spacing-xl) var(--boop-spacing-2xl)",
        maxWidth: 980,
        margin: "0 auto",
      }}
    >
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
        <DataTable<SecretRotationEntry>
          columns={[
            {
              key: "name",
              header: "Secret",
              render: (s) => (
                <code
                  style={{
                    fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
                    color: "var(--boop-fg-soft)",
                  }}
                >
                  {s.name}
                </code>
              ),
            },
            {
              key: "configured",
              header: "Configured",
              value: (s) => (s.configured ? "yes" : "NO"),
            },
            { key: "fingerprint", header: "Fingerprint" },
            {
              key: "last_rotated",
              header: "Last rotated",
              value: (s) => s.last_rotated ?? "unknown (env-stamped)",
            },
            { key: "source", header: "Source" },
          ]}
          rows={secrets}
          rowKey={(s) => s.name}
          emptyLabel="No rotation records."
          csvFilename="secret-rotation.csv"
        />
        <p
          style={{
            color: "var(--boop-fg-faint)",
            fontSize: "var(--boop-font-size-2xs)",
            margin: "var(--boop-spacing-md) 0 0",
          }}
        >
          Rotation runbooks live in docs/secrets.md. A secret that is
          not Configured means the receiver booted without it — check
          the boot logs.
        </p>
      </Surface>
    </div>
  );
}

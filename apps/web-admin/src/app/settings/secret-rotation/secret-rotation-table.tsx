"use client";

import type { components } from "@boop/api-client";
import { DataTable } from "@boop/ui";

type SecretRotationEntry = components["schemas"]["AdminSecretRotationResponse"]["secrets"][number];

export function SecretRotationTable({ secrets }: { secrets: SecretRotationEntry[] }) {
  return (
    <DataTable<SecretRotationEntry>
      columns={[
        {
          key: "name",
          header: "Secret",
          render: (s) => (
            <code style={{ fontFamily: "var(--boop-font-mono, ui-monospace, monospace)", color: "var(--boop-fg-soft)" }}>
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
  );
}

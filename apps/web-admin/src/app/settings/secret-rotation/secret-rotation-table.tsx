"use client";

import type { components } from "@boop/api-client";
import { Badge, DataTable } from "@boop/ui";

type SecretRotationEntry = components["schemas"]["AdminSecretRotationResponse"]["secrets"][number];

export function SecretRotationTable({ secrets }: { secrets: SecretRotationEntry[] }) {
  return (
    <DataTable<SecretRotationEntry>
      columns={[
        {
          key: "name",
          header: "Secret",
          render: (s) => (
            <code className="font-mono text-muted-foreground">
              {s.name}
            </code>
          ),
        },
        {
          key: "configured",
          header: "Configured",
          value: (s) => (s.configured ? "yes" : "NO"),
          render: (s) =>
            s.configured ? (
              <Badge
                variant="outline"
                className="border-tier-optional-border text-status-succeeded-fg"
              >
                Configured
              </Badge>
            ) : (
              <Badge variant="destructive">Missing</Badge>
            ),
        },
        {
          key: "fingerprint",
          header: "Fingerprint",
          value: (s) => s.fingerprint ?? "",
          render: (s) => (
            <code className="font-mono text-xs text-muted-foreground">
              {s.fingerprint || "—"}
            </code>
          ),
        },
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

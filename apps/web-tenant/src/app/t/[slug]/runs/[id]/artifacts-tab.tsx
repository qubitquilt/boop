"use client";

import { useState } from "react";
import {
  Button,
  DataTable,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { TenantArtifactsResponse } from "@boop/api-client/tenant";
import { BoopApiError, tenantApi } from "@/lib/client-api";

/**
 * BOOP-281d / D4: the artifacts tab. Click → presign →
 * open; the presigned URL hits RustFS directly (no
 * streaming proxy) and lives for 5 minutes.
 */

export function ArtifactsTab({
  slug,
  runID,
  artifacts,
}: {
  slug: string;
  runID: string;
  artifacts: TenantArtifactsResponse;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function download(kind: string) {
    setBusy(kind);
    setError(null);
    try {
      const dl = await tenantApi().presignArtifactDownload(slug, runID, kind);
      window.open(dl.url, "_blank", "noopener");
    } catch (err) {
      setError(
        err instanceof BoopApiError
          ? `presign failed (${err.status})`
          : String(err),
      );
    } finally {
      setBusy(null);
    }
  }

  if (artifacts.artifacts.length === 0) {
    return (
      <p
        style={{
          color: "var(--boop-fg-faint)",
          fontSize: "var(--boop-font-size-sm)",
        }}
      >
        No artifacts recorded for this run.
      </p>
    );
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-md)",
        maxWidth: 900,
      }}
    >
      {error ? (
        <p
          role="alert"
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          {error}
        </p>
      ) : null}
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Artifacts"
            subtitle="Downloads open a presigned URL valid for 5 minutes"
          />
        }
      >
        <DataTable<typeof artifacts.artifacts[number]>
          columns={[
            { key: "kind", header: "Kind" },
            {
              key: "s3_key",
              header: "Key",
              render: (a) => (
                <code
                  style={{
                    fontFamily:
                      "var(--boop-font-mono, ui-monospace, monospace)",
                    color: "var(--boop-fg-soft)",
                    fontSize: "var(--boop-font-size-2xs)",
                  }}
                >
                  {a.s3_key}
                </code>
              ),
            },
            {
              key: "size_bytes",
              header: "Size",
              align: "right",
              value: (a) => `${(a.size_bytes / 1024).toFixed(1)} KiB`,
            },
            {
              key: "sha256",
              header: "SHA-256",
              render: (a) => (
                <code
                  style={{
                    fontFamily:
                      "var(--boop-font-mono, ui-monospace, monospace)",
                    color: "var(--boop-fg-soft)",
                    fontSize: "var(--boop-font-size-2xs)",
                  }}
                >
                  {a.sha256.slice(0, 12)}…
                </code>
              ),
            },
            {
              key: "uploaded",
              header: "State",
              value: (a) => (a.uploaded ? "uploaded" : "pending upload"),
            },
            {
              key: "actions",
              header: "",
              render: (a) => (
                <Button
                  size="sm"
                  disabled={!a.uploaded || busy === a.kind}
                  onClick={() => void download(a.kind)}
                >
                  {busy === a.kind ? "Signing…" : "Download"}
                </Button>
              ),
            },
          ]}
          rows={artifacts.artifacts}
          rowKey={(a) => String(a.id)}
          emptyLabel="No artifacts."
          csvFilename={`artifacts-${runID}.csv`}
        />
      </Surface>
    </div>
  );
}

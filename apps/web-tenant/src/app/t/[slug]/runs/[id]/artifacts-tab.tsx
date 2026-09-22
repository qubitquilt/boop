"use client";

import { useState } from "react";
import type { TenantArtifactsResponse } from "@boop/api-client/src/tenant";
import { BoopApiError, tenantApi } from "@/lib/client-api";

/**
 * BOOP-281d / D4: the artifacts tab. Click → presign →
 * open; the presigned URL hits RustFS directly (no
 * streaming proxy) and lives for 5 minutes — the UI says
 * so. Metadata: kind, size, truncated sha256, uploaded.
 */

const table: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" };
const th: React.CSSProperties = { textAlign: "left", borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const td: React.CSSProperties = { borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const button: React.CSSProperties = {
  padding: "0.25rem 0.6rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
  cursor: "pointer",
};
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)" };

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
      // The URL is only good for 5 minutes (BOOP-274d); open
      // it immediately rather than copying it around.
      window.open(dl.url, "_blank", "noopener");
    } catch (err) {
      setError(err instanceof BoopApiError ? `presign failed (${err.status})` : String(err));
    } finally {
      setBusy(null);
    }
  }

  if (artifacts.artifacts.length === 0) {
    return <p style={muted}>No artifacts recorded for this run.</p>;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem", maxWidth: 900 }}>
      {error ? <p role="alert">{error}</p> : null}
      <table style={table}>
        <thead>
          <tr>
            <th style={th}>Kind</th>
            <th style={th}>Key</th>
            <th style={th}>Size</th>
            <th style={th}>SHA-256</th>
            <th style={th}>State</th>
            <th style={th}>Download</th>
          </tr>
        </thead>
        <tbody>
          {artifacts.artifacts.map((a) => (
            <tr key={a.id}>
              <td style={td}>{a.kind}</td>
              <td style={td}>
                <code style={{ fontSize: "0.75rem" }}>{a.s3_key}</code>
              </td>
              <td style={td}>{(a.size_bytes / 1024).toFixed(1)} KiB</td>
              <td style={td}>
                <code style={{ fontSize: "0.75rem" }}>{a.sha256.slice(0, 12)}…</code>
              </td>
              <td style={td}>{a.uploaded ? "uploaded" : "pending upload"}</td>
              <td style={td}>
                <button style={button} disabled={!a.uploaded || busy === a.kind} onClick={() => void download(a.kind)}>
                  {busy === a.kind ? "Signing…" : "Download"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p style={{ ...muted, fontSize: "0.75rem" }}>
        Downloads open a presigned URL valid for 5 minutes — the bytes come straight from object storage, not through
        this app.
      </p>
    </div>
  );
}

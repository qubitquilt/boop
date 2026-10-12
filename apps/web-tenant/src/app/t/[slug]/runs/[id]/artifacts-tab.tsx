"use client";

import { useState } from "react";
import {
  Button,
  DataTable,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { TenantArtifactsResponse } from "@boop/api-client/tenant";
import { tenantApi } from "@/lib/client-api";
import {
  downloadViaBlob,
  summarizeOutcomes,
  type DownloadOutcome,
} from "@/lib/presign-download";

/**
 * BOOP-281d / D4, reshaped by BOOP-382, download mechanics by
 * BOOP-415: every download mints its presign at click time and hands
 * the bytes to the browser as a Blob — the presigned URL (5-minute
 * TTL) never reaches the address bar, and nothing expires between
 * mint and click. "Download selected / all" runs the same helper per
 * artifact, awaited in order: browser multiple-download consent
 * fires once, and no popup-blocker race can eat the later files.
 */

type ArtifactRow = TenantArtifactsResponse["artifacts"][number];

/** filenameOf reduces the s3_key to its last segment. */
function filenameOf(s3Key: string): string {
  const i = s3Key.lastIndexOf("/");
  return i >= 0 ? s3Key.slice(i + 1) : s3Key;
}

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
  // Selection keyed by artifact id; ids are stable across sorts
  // and filters.
  const [selected, setSelected] = useState<Record<number, boolean>>({});

  const uploaded = artifacts.artifacts.filter((a) => a.uploaded);

  async function downloadOne(id: number) {
    const row = artifacts.artifacts.find((a) => a.id === id);
    setBusy(`a${id}`);
    setError(null);
    try {
      const outcome = await downloadViaBlob(
        filenameOf(row?.s3_key ?? `artifact-${id}`),
        () => tenantApi().presignArtifactDownloadByID(slug, runID, id),
      );
      if (!outcome.ok) setError(outcome.reason);
    } finally {
      setBusy(null);
    }
  }

  async function downloadMany(ids: number[], label: string) {
    setBusy(label);
    setError(null);
    try {
      // BOOP-415: sequential awaited blob downloads — one presign per
      // artifact, minted at the moment of its own download.
      const outcomes: DownloadOutcome[] = [];
      for (const id of ids) {
        const row = artifacts.artifacts.find((a) => a.id === id);
        outcomes.push(
          await downloadViaBlob(
            filenameOf(row?.s3_key ?? `artifact-${id}`),
            () => tenantApi().presignArtifactDownloadByID(slug, runID, id),
          ),
        );
      }
      setError(summarizeOutcomes(label, outcomes));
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

  const selectedIds = uploaded
    .filter((a) => selected[a.id])
    .map((a) => a.id);

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-md)",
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
            subtitle="Downloads mint a presigned URL at click time and save the file directly"
          />
        }
      >
        <div
          style={{
            display: "flex",
            gap: "var(--boop-spacing-sm)",
            justifyContent: "flex-end",
            marginBottom: "var(--boop-spacing-sm)",
          }}
        >
          <Button
            size="sm"
            disabled={selectedIds.length === 0 || busy !== null}
            onClick={() => void downloadMany(selectedIds, "selected")}
          >
            {busy === "selected"
              ? "Signing…"
              : `Download selected (${selectedIds.length})`}
          </Button>
          <Button
            size="sm"
            disabled={uploaded.length === 0 || busy !== null}
            onClick={() => void downloadMany(uploaded.map((a) => a.id), "all")}
          >
            {busy === "all" ? "Signing…" : `Download all (${uploaded.length})`}
          </Button>
        </div>
        <DataTable<ArtifactRow>
          columns={[
            {
              key: "select",
              header: "",
              render: (a) =>
                a.uploaded ? (
                  <input
                    type="checkbox"
                    aria-label={`Select ${filenameOf(a.s3_key)}`}
                    checked={selected[a.id] === true}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) =>
                      setSelected((s) => ({ ...s, [a.id]: e.target.checked }))
                    }
                    style={{ cursor: "pointer" }}
                  />
                ) : null,
            },
            // Kind is a filter dimension, not a column (BOOP-379):
            // with `response` appearing once per LLM call stage the
            // column repeated the same value dozens of times.
            { key: "kind", header: "Kind", asFilter: true },
            {
              key: "filename",
              header: "File",
              render: (a) => (
                <code
                  style={{
                    fontFamily:
                      "var(--boop-font-mono, ui-monospace, monospace)",
                    color: "var(--boop-fg-soft)",
                    fontSize: "var(--boop-font-size-2xs)",
                  }}
                >
                  {filenameOf(a.s3_key)}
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
              key: "actions",
              header: "",
              render: (a) => (
                <Button
                  size="sm"
                  disabled={!a.uploaded || busy !== null}
                  onClick={() => void downloadOne(a.id)}
                >
                  {busy === `a${a.id}` ? "Signing…" : "Download"}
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
"use client";

import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { Bleed, EmptyState, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { AdminRunWithDiagnostics } from "@boop/api-client/admin";

// The run's artifacts as a file browser: a grouped file list on the
// left (download rides each row) and a viewer on the right. Bytes are
// read from the same-origin /api/admin/runs/{id}/artifacts/{id}/raw
// route — a presigned RustFS URL is cross-origin and the bucket
// serves no CORS headers, so the browser could never fetch it.

type Artifact = AdminRunWithDiagnostics["artifacts"][number];

function filenameOf(s3Key: string): string {
  const i = s3Key.lastIndexOf("/");
  return i >= 0 ? s3Key.slice(i + 1) : s3Key;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

// TEXT_EXTENSIONS are the extensions the in-browser viewer renders.
// Everything else is download-only — we do not guess at a binary's
// content type.
const TEXT_EXTENSIONS = [".json", ".jsonl", ".ndjson", ".md", ".txt", ".diff", ".patch", ".log", ".yaml", ".yml", ".csv"];

function isTextual(name: string): boolean {
  const lower = name.toLowerCase();
  return TEXT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function rawURL(runID: string, artifactID: number): string {
  return `/api/admin/runs/${encodeURIComponent(runID)}/artifacts/${artifactID}/raw`;
}

export function ArtifactsTab({
  runID,
  artifacts,
}: {
  runID: string;
  artifacts: Artifact[];
}) {
  const [selectedId, setSelectedId] = useState<number | null>(artifacts[0]?.id ?? null);
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const groups = useMemo(() => {
    const bykind = new Map<string, Artifact[]>();
    for (const a of artifacts) {
      const list = bykind.get(a.kind) ?? [];
      list.push(a);
      bykind.set(a.kind, list);
    }
    return [...bykind.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [artifacts]);

  const selected = artifacts.find((a) => a.id === selectedId) ?? null;

  useEffect(() => {
    if (!selected || !selected.uploaded || !isTextual(filenameOf(selected.s3_key))) {
      setContent(null);
      setError(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    fetch(rawURL(runID, selected.id), { credentials: "include" })
      .then(async (res) => {
        if (!res.ok) throw new Error(`boop api ${res.status}`);
        return res.text();
      })
      .then((text) => {
        if (!alive) return;
        setContent(prettyIfJSON(filenameOf(selected.s3_key), text));
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setContent(null);
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [runID, selected]);

  if (artifacts.length === 0) {
    return (
      <Surface header={<SurfaceHeaderTitle title="Artifacts" subtitle="Captured per call" />}>
        <EmptyState title="No artifacts" description="This run recorded no artifacts." />
      </Surface>
    );
  }

  return (
    <Surface
      header={
        <SurfaceHeaderTitle title="Artifacts" subtitle={`${artifacts.length} files · downloads are same-origin`} />
      }
    >
      <Bleed>
      <div style={{ display: "grid", gridTemplateColumns: "minmax(220px, 300px) 1fr", minHeight: 420 }}>
        {/* File tree: one group per artifact kind, each row carries a
            download affordance. */}
        <div
          style={{
            borderRight: "1px solid var(--boop-border)",
            overflowY: "auto",
            maxHeight: 620,
            padding: "var(--boop-spacing-sm)",
          }}
        >
          {groups.map(([kind, list]) => (
            <div key={kind} style={{ marginBottom: "var(--boop-spacing-md)" }}>
              <div
                style={{
                  fontSize: "var(--boop-font-size-2xs)",
                  color: "var(--boop-fg-faint)",
                  textTransform: "uppercase",
                  letterSpacing: "0.07em",
                  padding: "2px 6px",
                }}
              >
                {kind} · {list.length}
              </div>
              {list.map((a) => {
                const name = filenameOf(a.s3_key);
                const active = a.id === selectedId;
                return (
                  <div
                    key={a.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      borderRadius: "var(--boop-radius-sm)",
                      background: active ? "var(--boop-surface-hover, var(--boop-surface-2))" : "transparent",
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedId(a.id)}
                      title={a.s3_key}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        textAlign: "left",
                        border: 0,
                        background: "transparent",
                        color: a.uploaded ? "var(--boop-fg)" : "var(--boop-fg-faint)",
                        font: "inherit",
                        fontSize: "var(--boop-font-size-xs)",
                        padding: "5px 6px",
                        cursor: "pointer",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {name}
                      {!a.uploaded ? " (pending)" : ""}
                    </button>
                    {a.uploaded ? (
                      <a
                        href={rawURL(runID, a.id)}
                        download={name}
                        title={`Download ${name}`}
                        style={{
                          fontSize: "var(--boop-font-size-2xs)",
                          color: "var(--boop-fg-muted)",
                          padding: "4px 6px",
                        }}
                      >
                        ↓
                      </a>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ))}
        </div>

        {/* Viewer. */}
        <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
          {selected ? (
            <>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "var(--boop-spacing-md)",
                  padding: "var(--boop-spacing-sm) var(--boop-spacing-md)",
                  borderBottom: "1px solid var(--boop-border)",
                  fontSize: "var(--boop-font-size-2xs)",
                  color: "var(--boop-fg-muted)",
                }}
              >
                <code style={{ fontFamily: "var(--boop-font-mono, monospace)", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {selected.s3_key}
                </code>
                <span style={{ whiteSpace: "nowrap" }}>
                  {fmtBytes(selected.size_bytes)} · {selected.sha256.slice(0, 12)}
                </span>
              </div>
              <div style={{ flex: 1, overflow: "auto", maxHeight: 560 }}>
                {renderViewer({ selected, content, error, loading, runID })}
              </div>
            </>
          ) : (
            <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)", padding: "var(--boop-spacing-md)" }}>
              Select a file.
            </p>
          )}
        </div>
      </div>
      </Bleed>
    </Surface>
  );
}

function renderViewer({
  selected,
  content,
  error,
  loading,
  runID,
}: {
  selected: Artifact;
  content: string | null;
  error: string | null;
  loading: boolean;
  runID: string;
}): ReactNode {
  const name = filenameOf(selected.s3_key);
  if (!selected.uploaded) {
    return <p style={viewerMuted}>This artifact was registered but never uploaded.</p>;
  }
  if (!isTextual(name)) {
    return (
      <div style={{ padding: "var(--boop-spacing-md)", display: "flex", flexDirection: "column", gap: 8 }}>
        <p style={viewerMuted}>No in-browser preview for this file type.</p>
        <a
          href={rawURL(runID, selected.id)}
          download={name}
          style={{
            alignSelf: "flex-start",
            display: "inline-flex",
            alignItems: "center",
            height: 26,
            padding: "0 9px",
            borderRadius: "var(--boop-radius)",
            border: "1px solid var(--boop-border-strong)",
            background: "var(--boop-surface-3)",
            color: "var(--boop-fg-soft)",
            fontSize: "var(--boop-font-size-2xs)",
            textDecoration: "none",
          }}
        >
          Download {name}
        </a>
      </div>
    );
  }
  if (loading) return <p style={viewerMuted}>Loading…</p>;
  if (error) return <p style={{ ...viewerMuted, color: "var(--boop-blocking)" }}>{error}</p>;
  return (
    <pre
      data-testid="artifact-viewer"
      style={{
        margin: 0,
        padding: "var(--boop-spacing-md)",
        fontFamily: "var(--boop-font-mono, monospace)",
        fontSize: "var(--boop-font-size-2xs)",
        lineHeight: 1.5,
        whiteSpace: "pre-wrap",
        wordBreak: "break-word",
        color: "var(--boop-fg-soft)",
      }}
    >
      {content}
    </pre>
  );
}

const viewerMuted: CSSProperties = {
  color: "var(--boop-fg-muted)",
  fontSize: "var(--boop-font-size-sm)",
  padding: "var(--boop-spacing-md)",
};

// prettyIfJSON re-indents a whole-file or JSONL payload; a payload
// that is not JSON renders verbatim.
function prettyIfJSON(name: string, text: string): string {
  const lower = name.toLowerCase();
  try {
    if (lower.endsWith(".json")) return JSON.stringify(JSON.parse(text), null, 2);
    if (lower.endsWith(".jsonl") || lower.endsWith(".ndjson")) {
      return text
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => {
          try {
            return JSON.stringify(JSON.parse(l));
          } catch {
            return l;
          }
        })
        .join("\n");
    }
  } catch {
    // not JSON — show as-is
  }
  return text;
}

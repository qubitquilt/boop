"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Bleed, CodeBlock, CodeBlockContent, EmptyState, Surface, SurfaceHeaderTitle } from "@boop/ui";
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
      <div className="grid min-h-[420px] grid-cols-1 md:grid-cols-[minmax(220px,300px)_1fr]">
        {/* File tree: one group per artifact kind, each row carries a
            download affordance. */}
        <div className="max-h-[240px] overflow-y-auto border-b p-2 md:max-h-[620px] md:border-r md:border-b-0">
          {groups.map(([kind, list]) => (
            <div key={kind} className="mb-4">
              <div className="px-1.5 py-0.5 text-xs tracking-wider text-muted-foreground uppercase">
                {kind} · {list.length}
              </div>
              {list.map((a) => {
                const name = filenameOf(a.s3_key);
                const active = a.id === selectedId;
                return (
                  <div key={a.id} className={`flex items-center gap-1.5 rounded-sm ${active ? "bg-accent" : ""}`}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(a.id)}
                      title={a.s3_key}
                      className={`min-w-0 flex-1 cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap border-0 bg-transparent px-1.5 py-1 text-left text-xs ${a.uploaded ? "text-foreground" : "text-muted-foreground"}`}
                    >
                      {name}
                      {!a.uploaded ? " (pending)" : ""}
                    </button>
                    {a.uploaded ? (
                      <a
                        href={rawURL(runID, a.id)}
                        download={name}
                        title={`Download ${name}`}
                        className="px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground"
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
        <div className="flex min-w-0 flex-col">
          {selected ? (
            <>
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs text-muted-foreground"
              >
                <code data-boop-break="" className="min-w-0 font-mono">
                  {selected.s3_key}
                </code>
                <span className="whitespace-nowrap">
                  {fmtBytes(selected.size_bytes)} · {selected.sha256.slice(0, 12)}
                </span>
              </div>
              <div className="max-h-[560px] flex-1 overflow-auto">
                {renderViewer({ selected, content, error, loading, runID })}
              </div>
            </>
          ) : (
            <p className="p-4 text-sm text-muted-foreground">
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
    return <p className={VIEWER_MUTED}>This artifact was registered but never uploaded.</p>;
  }
  if (!isTextual(name)) {
    return (
      <div className="flex flex-col gap-2 p-4">
        <p className={VIEWER_MUTED}>No in-browser preview for this file type.</p>
        <a
          href={rawURL(runID, selected.id)}
          download={name}
          className="inline-flex h-7 items-center self-start rounded-md border bg-muted px-2 text-xs text-muted-foreground no-underline hover:text-foreground"
        >
          Download {name}
        </a>
      </div>
    );
  }
  if (loading) return <p className={VIEWER_MUTED}>Loading…</p>;
  if (error) return <p className={`${VIEWER_MUTED} text-destructive`}>{error}</p>;
  return (
    <CodeBlock size="sm" className="rounded-none border-0">
      <CodeBlockContent data-testid="artifact-viewer" wrap aria-label={`${name} artifact`}>
        {content}
      </CodeBlockContent>
    </CodeBlock>
  );
}

const VIEWER_MUTED = "p-4 text-sm text-muted-foreground";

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

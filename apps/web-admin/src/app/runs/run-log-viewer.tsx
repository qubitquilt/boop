"use client";

import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import { adminJson, type components } from "@boop/api-client/admin";

// BOOP-390: the run log viewer. Two sources:
//
//   - terminal run -> adminRunGetLogs, download the artifact
//     bytes from the presigned URL in-browser, parse JSONL
//   - running run  -> EventSource on the BOOP-389 SSE stream;
//     `event: end` flips the UI to the artifact path without a
//     manual reload. If EventSource errors twice (a proxy in
//     the path that breaks SSE), fall back to polling the run
//     detail (stages + heartbeat still go live) and switch to
//     the artifact the moment the run turns terminal — the
//     receiver has no polling tail endpoint, so the detail
//     feed is what polling can honestly serve.
//
// Non-JSON lines (K8s probe noise, panic text) render verbatim
// in a distinct style — never dropped silently.

type AdminRunLogsResponse = components["schemas"]["AdminRunLogsResponse"];

export type LogLine =
  | { kind: "json"; level: string; stage: string; msg: string; raw: string }
  | { kind: "raw"; text: string };

export function parseLogLines(text: string): LogLine[] {
  const out: LogLine[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        out.push({
          kind: "json",
          level: typeof rec["level"] === "string" ? rec["level"] : "",
          stage: typeof rec["stage"] === "string" ? rec["stage"] : "",
          msg: typeof rec["msg"] === "string" ? rec["msg"] : "",
          raw: line,
        });
        continue;
      }
    } catch {
      // not JSON
    }
    out.push({ kind: "raw", text: line });
  }
  return out;
}

// RENDER_CAP bounds the DOM; "load earlier" walks backwards
// through the log in RENDER_CAP steps.
const RENDER_CAP = 2000;

async function fetchArtifactLines(runId: string): Promise<LogLine[]> {
  const logs = await adminJson<AdminRunLogsResponse>(
    `/api/admin/runs/${encodeURIComponent(runId)}/logs`,
  );
  const url = logs.logs_url ?? "";
  // The presigned URL points at RustFS (cross-origin). If the
  // browser's fetch fails (CORS, offline), rewrite to the
  // same-origin /api path as a fallback before giving up.
  let text: string | null = null;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`log artifact fetch failed: ${res.status}`);
    text = await res.text();
  } catch {
    try {
      const res2 = await fetch(`/api/admin/runs/${encodeURIComponent(runId)}/logs`);
      const raw = await res2.json();
      const fallbackUrl = new URL(raw.logs_url ?? url);
      if (fallbackUrl.host === window.location.host) throw new Error("same origin");
      const res3 = await fetch(`${fallbackUrl.pathname}${fallbackUrl.search}`);
      if (!res3.ok) throw new Error(`fallback fetch failed: ${res3.status}`);
      text = await res3.text();
    } catch {
      // fall through to the raw-log message below
    }
  }
  if (text == null) {
    window.open(url, "_blank", "noopener");
    throw new Error(
      "Could not fetch the log bytes in-browser — the raw log opened in a new tab instead.",
    );
  }
  return parseLogLines(text);
}

export function RunLogViewer({
  runId,
  running,
}: {
  runId: string;
  running: boolean;
}) {
  // mode: artifact = the parsed run.jsonl; stream = live SSE;
  // poll-fallback = EventSource failed twice, show run-detail
  // polling only.
  const [mode, setMode] = useState<"artifact" | "stream" | "poll-fallback">(running ? "stream" : "artifact");
  const [lines, setLines] = useState<LogLine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(running);
  const [streamWaiting, setStreamWaiting] = useState(false);
  const [stageFilter, setStageFilter] = useState("");
  const [levelFilter, setLevelFilter] = useState("");
  const [shown, setShown] = useState(RENDER_CAP);
  // streamEpoch: bumped to recreate the EventSource when an
  // `end` event arrives while the run is STILL in flight (a
  // pod retry, not completion) — the source reconnects.
  const [streamEpoch, setStreamEpoch] = useState(0);

  // Artifact path (terminal run, or the flip after end).
  const loadArtifact = useCallback(() => {
    setMode("artifact");
    setLive(false);
    fetchArtifactLines(runId)
      .then((parsed) => {
        setLines(parsed);
        setError(null);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
      });
  }, [runId]);

  useEffect(() => {
    if (!running) {
      loadArtifact();
    }
  }, [running, loadArtifact]);

  // Live path: EventSource on the BOOP-389 stream.
  useEffect(() => {
    if (!running || mode !== "stream") return;
    let errors = 0;
    let closed = false;
    const es = new EventSource(`/api/admin/runs/${encodeURIComponent(runId)}/logs/stream`);
    es.onmessage = (ev) => {
      if (closed) return;
      setStreamWaiting(false);
      setLines((prev) => [...prev, parseLogLines(ev.data)[0] ?? { kind: "raw", text: ev.data }]);
    };
    es.addEventListener("waiting", () => {
      if (!closed) setStreamWaiting(true);
    });
    es.addEventListener("end", () => {
      if (closed) return;
      closed = true;
      es.close();
      // An end event with the run already terminal is the
      // artifact hand-off; an end event while still in flight
      // is a pod retry — reconnect.
      void adminJson<components["schemas"]["AdminRunWithDiagnostics"]>(`/api/admin/runs/${encodeURIComponent(runId)}`)
        .then((fresh) => {
          if (closed) return;
          if (fresh.status === "running" || fresh.status === "pending") {
            setStreamEpoch((e) => e + 1);
          } else {
            loadArtifact();
          }
        })
        .catch(() => {
          if (!closed) loadArtifact();
        });
    });
    es.onerror = () => {
      if (closed) return;
      errors += 1;
      // A permanently-failed source reports CLOSED; a
      // reconnecting one reports CONNECTING. Two strikes —
      // or one permanent one — is the fallback threshold.
      if (errors >= 2 || es.readyState === EventSource.CLOSED) {
        // SSE is broken in this environment; fall back to
        // run-detail polling until the run ends.
        closed = true;
        es.close();
        setMode("poll-fallback");
      }
    };
    return () => {
      closed = true;
      es.close();
    };
  }, [running, mode, runId, streamEpoch, loadArtifact]);

  const stages = useMemo(
    () => [...new Set(lines.map((l) => (l.kind === "json" ? l.stage : "")).filter(Boolean))].sort(),
    [lines],
  );
  const levels = useMemo(
    () => [...new Set(lines.map((l) => (l.kind === "json" ? l.level : "")).filter(Boolean))].sort(),
    [lines],
  );

  const filtered = useMemo(
    () =>
      lines.filter((l) => {
        if (l.kind !== "json") return stageFilter === "" && levelFilter === "";
        if (stageFilter && l.stage !== stageFilter) return false;
        if (levelFilter && l.level !== levelFilter) return false;
        return true;
      }),
    [lines, stageFilter, levelFilter],
  );

  const visibleStart = Math.max(0, filtered.length - shown);
  const visible = filtered.slice(visibleStart);

  if (mode === "poll-fallback") {
    return (
      <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)" }} data-testid="log-fallback">
        Live log stream unavailable in this environment — run progress above keeps polling; the persisted log
        appears here when the run ends.
      </p>
    );
  }

  if (error) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)" }}>{error}</p>
        <button
          type="button"
          onClick={loadArtifact}
          style={{
            alignSelf: "flex-start",
            padding: "3px 10px",
            borderRadius: "var(--boop-radius-sm)",
            border: "1px solid var(--boop-border)",
            background: "transparent",
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-xs)",
            cursor: "pointer",
          }}
        >
          Retry
        </button>
      </div>
    );
  }

  if (mode === "stream" && lines.length === 0 && !error) {
    return (
      <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)" }} data-testid="log-live">
        {streamWaiting ? "Waiting for the Job's pod to schedule…" : "Streaming live output…"}
      </p>
    );
  }

  const selectStyle: CSSProperties = {
    padding: "4px 8px",
    borderRadius: "var(--boop-radius-sm)",
    border: "1px solid var(--boop-border)",
    background: "var(--boop-surface)",
    color: "var(--boop-fg)",
    fontSize: "var(--boop-font-size-xs)",
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-sm)" }}>
      <div style={{ display: "flex", gap: "var(--boop-spacing-sm)", alignItems: "center", flexWrap: "wrap" }}>
        <select value={stageFilter} onChange={(e) => setStageFilter(e.target.value)} style={selectStyle} data-testid="log-stage-filter">
          <option value="">All stages</option>
          {stages.map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <select value={levelFilter} onChange={(e) => setLevelFilter(e.target.value)} style={selectStyle} data-testid="log-level-filter">
          <option value="">All levels</option>
          {levels.map((l) => (
            <option key={l} value={l}>{l}</option>
          ))}
        </select>
        <span style={{ fontSize: "var(--boop-font-size-2xs)", color: "var(--boop-fg-muted)" }}>
          {live ? "live" : `${filtered.length} lines`}
        </span>
      </div>
      {visibleStart > 0 && (
        <button
          type="button"
          onClick={() => setShown((s) => s + RENDER_CAP)}
          style={{
            alignSelf: "flex-start",
            padding: "3px 10px",
            borderRadius: "var(--boop-radius-sm)",
            border: "1px solid var(--boop-border)",
            background: "transparent",
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-xs)",
            cursor: "pointer",
          }}
        >
          Load earlier ({visibleStart} hidden)
        </button>
      )}
      <div
        data-testid="log-lines"
        style={{
          maxHeight: 420,
          overflowY: "auto",
          border: "1px solid var(--boop-border)",
          borderRadius: "var(--boop-radius-sm)",
          padding: "var(--boop-spacing-sm)",
          fontFamily: "var(--boop-font-mono)",
          fontSize: "var(--boop-font-size-2xs)",
          lineHeight: 1.5,
        }}
      >
        {visible.map((l, i) =>
          l.kind === "json" ? (
            <div
              key={`${visibleStart + i}`}
              style={{
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                color: l.level === "ERROR" ? "var(--boop-blocking)" : "var(--boop-fg-soft)",
                fontWeight: l.level === "ERROR" ? 600 : 400,
                background: l.level === "ERROR" ? "var(--boop-blocking-bg)" : undefined,
              }}
            >
              <span style={{ color: "var(--boop-fg-muted)" }}>[{l.stage || "??"}] </span>
              {l.msg}
            </div>
          ) : (
            <div
              key={`${visibleStart + i}`}
              style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", color: "var(--boop-fg-muted)", fontStyle: "italic" }}
            >
              {l.text}
            </div>
          ),
        )}
      </div>
    </div>
  );
}

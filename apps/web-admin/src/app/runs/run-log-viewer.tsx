"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Button } from "@boop/ui";

// The run-log viewer (BOOP-139, reshaped into a terminal).
//
// Two sources:
//
//   - terminal run -> GET /api/admin/runs/{id}/logs/raw, the
//     persisted run.jsonl streamed same-origin. The old path minted a
//     presigned RustFS URL and fetched it from the browser; that fetch
//     is cross-origin and the bucket serves no CORS headers, so it
//     always failed and dropped to "opened in a new tab instead".
//   - running run  -> EventSource on the BOOP-138 SSE stream;
//     `event: end` flips to the artifact path without a manual
//     reload. If EventSource fails, fall back to polling the run
//     detail and switch to the artifact the moment the run turns
//     terminal.
//
// Non-JSON lines (K8s probe noise, panic text) render verbatim in a
// distinct style — never dropped silently.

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

// RENDER_CAP bounds the DOM; "load earlier" walks backwards through
// the log in RENDER_CAP steps.
const RENDER_CAP = 2000;

async function fetchArtifactLines(runId: string): Promise<LogLine[]> {
  const res = await fetch(`/api/admin/runs/${encodeURIComponent(runId)}/logs/raw`, {
    credentials: "include",
  });
  if (!res.ok) throw new Error(`boop api ${res.status}`);
  return parseLogLines(await res.text());
}

type RunStatusBody = { status?: string };

export function RunLogViewer({ runId, running }: { runId: string; running: boolean }) {
  const [mode, setMode] = useState<"artifact" | "stream" | "poll-fallback">(
    running ? "stream" : "artifact",
  );
  const [lines, setLines] = useState<LogLine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(running);
  const [streamWaiting, setStreamWaiting] = useState(false);
  const [stageFilter, setStageFilter] = useState("");
  const [levelFilter, setLevelFilter] = useState("");
  const [shown, setShown] = useState(RENDER_CAP);
  const [follow, setFollow] = useState(true);
  // streamEpoch bumps to recreate the EventSource when an `end`
  // event arrives while the run is STILL in flight (a pod retry).
  const [streamEpoch, setStreamEpoch] = useState(0);
  const bodyRef = useRef<HTMLDivElement | null>(null);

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
    if (!running) loadArtifact();
  }, [running, loadArtifact]);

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
      void fetch(`/api/admin/runs/${encodeURIComponent(runId)}`, { credentials: "include" })
        .then((res) => res.json() as Promise<RunStatusBody>)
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
      if (errors >= 2 || es.readyState === EventSource.CLOSED) {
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

  // Follow the tail: scroll to the bottom when new lines land.
  useEffect(() => {
    if (!follow) return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visible.length, follow]);

  if (mode === "poll-fallback") {
    return (
      <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)" }} data-testid="log-fallback">
        Live log stream unavailable in this environment — run progress keeps polling; the persisted log appears here
        when the run ends.
      </p>
    );
  }

  if (error) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)" }}>{error}</p>
        <Button size="sm" onClick={loadArtifact}>
          Retry
        </Button>
      </div>
    );
  }

  if (mode === "stream" && lines.length === 0) {
    return (
      <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)" }} data-testid="log-live">
        {streamWaiting ? "Waiting for the Job's pod to schedule…" : "Streaming live output…"}
      </p>
    );
  }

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
        <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: "var(--boop-font-size-2xs)", color: "var(--boop-fg-muted)" }}>
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} style={{ accentColor: "var(--boop-accent)" }} />
          Follow
        </label>
        {visibleStart > 0 && (
          <Button size="sm" onClick={() => setShown((s) => s + RENDER_CAP)}>
            Load earlier ({visibleStart} hidden)
          </Button>
        )}
      </div>
      <div
        ref={bodyRef}
        data-testid="log-lines"
        style={{
          maxHeight: 480,
          overflowY: "auto",
          border: "1px solid var(--boop-border)",
          borderRadius: "var(--boop-radius-sm)",
          background: "var(--boop-bg)",
          padding: "var(--boop-spacing-sm)",
          fontFamily: "var(--boop-font-mono)",
          fontSize: "var(--boop-font-size-2xs)",
          lineHeight: 1.6,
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

const selectStyle: CSSProperties = {
  padding: "4px 8px",
  borderRadius: "var(--boop-radius-sm)",
  border: "1px solid var(--boop-border)",
  background: "var(--boop-surface)",
  color: "var(--boop-fg)",
  fontSize: "var(--boop-font-size-xs)",
};

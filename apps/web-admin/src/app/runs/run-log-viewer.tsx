"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Checkbox,
  CodeBlock,
  CodeBlockContent,
  Label,
  ScrollTextIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
  toRunLiveState,
  type RunLiveState,
} from "@boop/ui";

// The run-log viewer (BOOP-139 / #1050, reshaped into a terminal).
//
// Sources by liveState:
//
//   - terminal -> GET /api/admin/runs/{id}/logs/raw, the persisted
//     run.jsonl streamed same-origin.
//   - queued / parked -> no Job is streaming; show waiting copy without
//     opening EventSource or fetching /logs/raw.
//   - running -> EventSource on the BOOP-138 SSE stream (paused when
//     the user pauses Live updates); `event: end` flips to the artifact
//     path without a manual reload once the run is terminal. If
//     EventSource fails, fall back to polling the run detail and switch
//     to the artifact the moment the run turns terminal.
//
// Non-JSON lines (K8s probe noise, panic text) render verbatim in a
// distinct style - never dropped silently.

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

export function RunLogViewer({
  runId,
  liveState,
  paused = false,
}: {
  runId: string;
  liveState: RunLiveState;
  paused?: boolean;
}) {
  const running = liveState === "running";
  const waiting = liveState === "queued" || liveState === "parked";

  const [mode, setMode] = useState<"artifact" | "stream" | "waiting" | "poll-fallback">(
    running ? "stream" : waiting ? "waiting" : "artifact",
  );
  const [lines, setLines] = useState<LogLine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(running && !paused);
  const [streamWaiting, setStreamWaiting] = useState(false);
  const [stageFilter, setStageFilter] = useState("");
  const [levelFilter, setLevelFilter] = useState("");
  const [shown, setShown] = useState(RENDER_CAP);
  const [follow, setFollow] = useState(true);
  // streamEpoch bumps to recreate the EventSource when an `end`
  // event arrives while the run is STILL in flight (a pod retry).
  const [streamEpoch, setStreamEpoch] = useState(0);
  const bodyRef = useRef<HTMLPreElement | null>(null);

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
    if (liveState === "terminal") {
      loadArtifact();
      return;
    }
    if (waiting) {
      setMode("waiting");
      setLive(false);
      return;
    }
    // Transitioned into "running" (e.g. from queued/parked).
    setMode((current) => (current === "poll-fallback" ? current : "stream"));
    setLive(!paused);
  }, [liveState, waiting, paused, loadArtifact]);

  useEffect(() => {
    if (!running || paused || mode !== "stream") return;
    let errors = 0;
    let closed = false;
    let ended = false;
    setLive(true);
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
      if (closed || ended) return;
      ended = true;
      es.close();
      void fetch(`/api/admin/runs/${encodeURIComponent(runId)}`, { credentials: "include" })
        .then((res) => res.json() as Promise<RunStatusBody>)
        .then((fresh) => {
          if (closed) return;
          const nextState = toRunLiveState(fresh.status);
          if (nextState === "running") {
            setStreamEpoch((e) => e + 1);
          } else if (nextState === "queued" || nextState === "parked") {
            setMode("waiting");
            setLive(false);
          } else {
            loadArtifact();
          }
        })
        .catch(() => {
          if (!closed) loadArtifact();
        });
    });
    es.onerror = () => {
      if (closed || ended) return;
      errors += 1;
      if (errors >= 2 || es.readyState === EventSource.CLOSED) {
        closed = true;
        es.close();
        setMode("poll-fallback");
        setLive(false);
      }
    };
    return () => {
      closed = true;
      es.close();
    };
  }, [running, paused, mode, runId, streamEpoch, loadArtifact]);

  const stages = useMemo(
    () =>
      [...new Set(lines.map((l) => (l.kind === "json" ? l.stage : "")).filter(Boolean))].sort(
        (a, b) => a.localeCompare(b),
      ),
    [lines],
  );
  const levels = useMemo(
    () =>
      [...new Set(lines.map((l) => (l.kind === "json" ? l.level : "")).filter(Boolean))].sort(
        (a, b) => a.localeCompare(b),
      ),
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
  }, [lines.length, visible.length, follow]);

  if (mode === "waiting" && lines.length === 0) {
    return (
      <p role="status" className="text-sm text-muted-foreground" data-testid="log-waiting">
        {liveState === "queued"
          ? "Run is queued — live log output will appear once execution starts."
          : "Run is parked — live log output will resume when execution continues."}
      </p>
    );
  }

  if (mode === "poll-fallback") {
    return (
      <p className="text-sm text-muted-foreground" data-testid="log-fallback">
        Live log stream unavailable in this environment - run progress keeps polling; the persisted log appears here
        when the run ends.
      </p>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col gap-2">
        <p className="text-sm text-muted-foreground">{error}</p>
        <Button size="sm" onClick={loadArtifact}>
          Retry
        </Button>
      </div>
    );
  }

  if (mode === "stream" && lines.length === 0) {
    return (
      <p role="status" className="text-sm text-muted-foreground" data-testid="log-live">
        {paused
          ? "Live log stream paused — resume Live updates to connect."
          : streamWaiting
            ? "Waiting for the Job's pod to schedule…"
            : "Streaming live output…"}
      </p>
    );
  }

  return (
    <Trace>
      <TraceCollapsible defaultOpen>
        <TraceCollapsibleTrigger>
          <TraceLine status={live ? "running" : undefined}>
            <TraceIcon><ScrollTextIcon /></TraceIcon>
            <TraceTitle>{live ? "Streaming run log" : paused && running ? "Run log (paused)" : "Run log"}</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Select value={stageFilter ? `stage:${stageFilter}` : "all"} onValueChange={(value) => setStageFilter(value === "all" ? "" : value.slice(6))}>
              <SelectTrigger size="sm" aria-label="Filter logs by stage" data-testid="log-stage-filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All stages</SelectItem>
                {stages.map((stage) => <SelectItem key={stage} value={`stage:${stage}`}>{stage}</SelectItem>)}
              </SelectContent>
            </Select>
            <Select value={levelFilter ? `level:${levelFilter}` : "all"} onValueChange={(value) => setLevelFilter(value === "all" ? "" : value.slice(6))}>
              <SelectTrigger size="sm" aria-label="Filter logs by level" data-testid="log-level-filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All levels</SelectItem>
                {levels.map((level) => <SelectItem key={level} value={`level:${level}`}>{level}</SelectItem>)}
              </SelectContent>
            </Select>
            <span className="text-xs text-muted-foreground">
              {live ? "live" : paused && running ? "paused" : `${filtered.length} lines`}
            </span>
            <div className="inline-flex items-center gap-1.5">
              <Checkbox id="log-follow" checked={follow} onCheckedChange={(v) => setFollow(v === true)} />
              <Label htmlFor="log-follow" className="text-xs text-muted-foreground">
                Follow
              </Label>
            </div>
            {visibleStart > 0 && (
              <Button size="sm" onClick={() => setShown((shownCount) => shownCount + RENDER_CAP)}>
                Load earlier ({visibleStart} hidden)
              </Button>
            )}
          </div>
          <CodeBlock size="sm">
            <CodeBlockContent ref={bodyRef} data-testid="log-lines" wrap className="max-h-120 bg-background text-xs" aria-label="Run log">
              {visible.map((line, index) =>
                line.kind === "json" ? (
                  <span
                    key={visibleStart + index}
                    data-level={line.level}
                    className="block text-muted-foreground data-[level=ERROR]:bg-tier-blocking-bg data-[level=ERROR]:font-semibold data-[level=ERROR]:text-tier-blocking"
                  >
                    <span className="text-muted-foreground">[{line.stage || "??"}] </span>
                    {line.msg}
                  </span>
                ) : (
                  <span key={visibleStart + index} className="block italic text-muted-foreground">{line.text}</span>
                ),
              )}
            </CodeBlockContent>
          </CodeBlock>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

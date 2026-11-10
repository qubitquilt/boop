import { createHash, randomUUID } from "node:crypto";
import { runUrl } from "./dashboard.ts";
import { withinWrappedTool } from "./tool_capture_context.ts";
import type { ArtifactReference, ArtifactsRuntime } from "./artifacts.ts";
import type { Ctx, FetchLike, LogFn } from "../types.ts";

export type RunEventStatus = "running" | "passed" | "failed" | "retrying" | "unknown";
export type RunEventKind = "stage" | "expert" | "model_call" | "tool_call";
export type RunEvent = {
  event_id: string;
  span_id: string;
  parent_span_id?: string;
  kind: RunEventKind;
  status: RunEventStatus;
  scope: string;
  stage: string;
  name: string;
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cost_usd?: number;
  duration_ms?: number;
  artifact_kind?: "response" | "tool_invocation";
  artifact_filename?: string;
};

type Metadata = Pick<RunEvent, "model" | "input_tokens" | "output_tokens" | "cost_usd" | "duration_ms" | "artifact_kind" | "artifact_filename">;
export type EventSink = { emit(event: RunEvent): void; flush(): Promise<void>; track?(task: Promise<void>): void };
export type EventContext = { sink: EventSink; spanId?: string; scope: string; stage: string };
export type EventSpan = { context: EventContext; transition(status: RunEventStatus, metadata?: Metadata): void };

// Only identifiers from runner-owned vocabularies reach the event stream. Custom
// lens names are hashed by the caller; unknown tool names are never echoed.
function symbol(value: string, fallback: string): string {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value) &&
    !value.includes("..") && !/(?:sk-|token|secret|password|credential)/i.test(value) ? value : fallback;
}

export function expertEventName(name: string, builtIn: boolean): string {
  return builtIn ? symbol(name, "expert") : `custom-${createHash("sha256").update(name).digest("hex").slice(0, 16)}`;
}

export function startEventSpan(
  parent: EventContext | undefined,
  kind: RunEventKind,
  name: string,
  location?: { scope: string; stage: string },
): EventSpan | undefined {
  if (!parent) return undefined;
  try {
    const spanId = randomUUID();
    const rawScope = location ? location.scope : parent.scope;
    const scope = rawScope === "" ? "" : symbol(rawScope, "unscoped");
    const stage = symbol(location ? location.stage : parent.stage, "unscoped");
    const safeName = symbol(name, kind);
    const started = Date.now();
    const context = { sink: parent.sink, spanId, scope, stage };
    const transition = (status: RunEventStatus, metadata: Metadata = {}): void => {
      try {
        const event: RunEvent = {
          event_id: randomUUID(), span_id: spanId,
          ...(parent.spanId ? { parent_span_id: parent.spanId } : {}),
          kind, status, scope, stage, name: safeName,
        };
        if (metadata.model && /^[a-zA-Z0-9][a-zA-Z0-9_.:/+-]{0,127}$/.test(metadata.model) &&
            metadata.model.includes("/") && !metadata.model.includes("//") && !metadata.model.includes("..") &&
            !/(?:sk-|token|secret|password|credential)/i.test(metadata.model)) {
          event.model = metadata.model;
        }
        for (const key of ["input_tokens", "output_tokens", "cost_usd", "duration_ms"] as const) {
          const value = metadata[key];
          if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER &&
              (key === "cost_usd" || Number.isInteger(value))) {
            event[key] = value;
          }
        }
        // Event filenames are generated identifiers, never caller-supplied text.
        if ((kind === "model_call" && metadata.artifact_kind === "response" &&
             /^model-[0-9a-f-]{36}-response\.json$/.test(metadata.artifact_filename ?? "")) ||
            (kind === "tool_call" && metadata.artifact_kind === "tool_invocation" &&
             /^tool-[0-9a-f-]{36}\.json$/.test(metadata.artifact_filename ?? ""))) {
          event.artifact_kind = metadata.artifact_kind;
          event.artifact_filename = metadata.artifact_filename;
        }
        if (status !== "running" && status !== "retrying" && event.duration_ms === undefined) {
          event.duration_ms = Math.max(0, Date.now() - started);
        }
        parent.sink.emit(event);
      } catch {
        // Observability must not affect the review.
      }
    };
    transition("running");
    return { context, transition };
  } catch {
    return undefined;
  }
}

// A scoped view keeps the existing shared deps mutations (for example the
// read-coverage tracker), while each concurrent branch gets its own context.
export function withEventContext<T extends object>(deps: T, context: EventContext | undefined): T {
  if (!context) return deps;
  return new Proxy(deps, {
    get(target, key, receiver) {
      return key === "runEvents" ? context : Reflect.get(target, key, receiver);
    },
    ownKeys(target) {
      const keys = Reflect.ownKeys(target);
      return keys.includes("runEvents") ? keys : [...keys, "runEvents"];
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === "runEvents") return { configurable: true, enumerable: true, writable: true, value: context };
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
}

/** Attach only after the upload and index succeeded. Never delay the review. */
export function linkArtifact(
  span: EventSpan | undefined,
  status: RunEventStatus,
  pending: void | Promise<ArtifactReference | undefined>,
  metadata: Metadata = {},
): void {
  if (!pending) return;
  try {
    const task = Promise.resolve(pending).then((ref) => {
      if (span && ref) span.transition(status, { ...metadata, artifact_kind: ref.kind, artifact_filename: ref.filename });
    }).catch(() => {});
    span?.context.sink.track?.(task);
  } catch {
    // A broken artifact or event sink cannot affect the review.
  }
}

const MAX_QUEUE = 512;
const MAX_BODY_BYTES = 60 * 1024;
const MAX_BATCH = 100;
const REQUEST_TIMEOUT_MS = 1000;
const FLUSH_TIMEOUT_MS = 1500;

/** One ordered sender per run. Overflow and exhausted batches are dropped. */
export function createRunEventSink(ctx: Ctx, fetchImpl: FetchLike, log?: LogFn): EventSink | undefined {
  if (!ctx.dashboardUrl || !ctx.dashboardToken || !ctx.jobName || !fetchImpl) return undefined;
  const url = runUrl(ctx, "events");
  const queue: RunEvent[] = [];
  const pending = new Set<Promise<void>>();
  let pump: Promise<void> | undefined;
  let closed = false;
  let dropped = 0;
  let inFlightCount = 0;
  let controller: AbortController | undefined;

  const send = async (body: string): Promise<boolean> => {
    for (let attempt = 0; attempt < 2 && !closed; attempt++) {
      controller = new AbortController();
      const active = controller;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<false>((resolve) => {
          timer = setTimeout(() => { active.abort(); resolve(false); }, REQUEST_TIMEOUT_MS);
        });
        const request = Promise.resolve().then(() => fetchImpl(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-BOOP-Runner-Token": ctx.dashboardToken },
          body,
          signal: active.signal,
        })).then((res) => res.status >= 200 && res.status < 300, () => false);
        if (await Promise.race([request, timeout])) return true;
      } catch {
        // Do not log errors: transport errors can contain credentials or URLs.
      } finally {
        if (timer) clearTimeout(timer);
        if (controller === active) controller = undefined;
      }
    }
    return false;
  };

  const drain = async (): Promise<void> => {
    while (!closed && queue.length) {
      const batch: RunEvent[] = [];
      while (queue.length && batch.length < MAX_BATCH) {
        const next = queue[0]!;
        const candidate = JSON.stringify({ events: [...batch, next] });
        if (Buffer.byteLength(candidate) > MAX_BODY_BYTES) {
          if (!batch.length) {
            queue.shift();
            dropped++;
          }
          break;
        }
        batch.push(queue.shift()!);
      }
      if (batch.length) {
        inFlightCount = batch.length;
        if (!(await send(JSON.stringify({ events: batch })))) dropped += batch.length;
        inFlightCount = 0;
      }
    }
  };
  const schedule = (): void => {
    if (pump || closed) return;
    pump = Promise.resolve().then(drain).catch(() => {}).finally(() => {
      pump = undefined;
      if (queue.length && !closed) schedule();
    });
  };
  return {
    emit(event) {
      if (closed) return;
      if (queue.length >= MAX_QUEUE) {
        dropped++;
        return;
      }
      queue.push(event);
      schedule();
    },
    track(task) {
      if (closed || pending.size >= MAX_QUEUE) return;
      pending.add(task);
      void task.finally(() => pending.delete(task)).catch(() => {});
    },
    async flush() {
      if (closed) return;
      schedule();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            while (pending.size || pump) {
              if (pending.size) await Promise.allSettled([...pending]);
              if (pump) await pump;
            }
          })(),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, FLUSH_TIMEOUT_MS); }),
        ]);
      } catch {
        // A flush is always best-effort.
      } finally {
        if (timer) clearTimeout(timer);
        closed = true;
        dropped += queue.length + inFlightCount;
        queue.length = 0;
        pending.clear();
        controller?.abort();
        if (dropped > 0) {
          try {
            log?.("run-events", "execution events dropped", { count: dropped });
          } catch {
            // Logging cannot affect the review.
          }
        }
      }
    },
  };
}

const KNOWN_TOOLS = new Set(["run_command", "read_file", "git_diff", "code_search", "git_log", "edit_file", "read_learnings", "edit_learnings"]);

const TOOL_CAPTURE_CHARS = 65_536;

function capturedInput(value: unknown): unknown {
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return null;
    return text.length > TOOL_CAPTURE_CHARS ? `${text.slice(0, TOOL_CAPTURE_CHARS)}\n[truncated]` : JSON.parse(text);
  } catch {
    return "[unserializable]";
  }
}

function capturedJson(value: unknown): string {
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
    return text.length > TOOL_CAPTURE_CHARS ? `${text.slice(0, TOOL_CAPTURE_CHARS)}\n[truncated]` : text;
  } catch {
    return "[unserializable]";
  }
}

/** Wrap only actual SDK execute hooks, never inferred stream or log events. */
export function instrumentTools(tools: unknown[], parent: EventContext | undefined, artifacts?: ArtifactsRuntime): unknown[] {
  if (!parent) return tools;
  return tools.map((item) => {
    if (!item || typeof item !== "object") return item;
    const wrapper = item as { function?: { name?: unknown; execute?: unknown } };
    const fn = wrapper.function;
    if (!fn || typeof fn.execute !== "function") return item;
    const name = typeof fn.name === "string" && KNOWN_TOOLS.has(fn.name) ? fn.name : "tool";
    const execute = fn.execute as (...args: unknown[]) => unknown;
    return { ...wrapper, function: { ...fn, execute: async (...args: unknown[]) => {
      const span = startEventSpan(parent, "tool_call", name);
      const started = Date.now();
      const capture = (status: RunEventStatus, result: unknown, failed: boolean): void => {
        try {
          if (!artifacts) return;
          const boundedInput = capturedInput(args[0]);
          const output = result && typeof result === "object" ? result as { exitCode?: unknown; stderr?: unknown } : undefined;
          const ref = artifacts.recordToolInvocation({
            tool: name,
            args: boundedInput,
            exitCode: typeof output?.exitCode === "number" ? output.exitCode : status === "failed" ? 1 : 0,
            // The canonical stdout contains exactly the SDK-visible result.
            stdout: failed ? "" : capturedJson(result),
            stderr: failed ? capturedJson(result instanceof Error ? result.message : result) : typeof output?.stderr === "string" ? output.stderr : "",
          }, { eventReference: true, location: { stage: parent.stage, scope: parent.scope } });
          linkArtifact(span, status, ref, { duration_ms: Math.max(0, Date.now() - started) });
        } catch {
          // Capture failures cannot change the tool's result.
        }
      };
      try {
        const result = await (artifacts ? withinWrappedTool(() => execute.apply(fn, args)) : execute.apply(fn, args));
        let outcome: RunEventStatus = "unknown";
        try {
          const r = result && typeof result === "object" ? result as { exitCode?: unknown; error?: unknown; errorName?: unknown } : undefined;
          const failed = (typeof r?.exitCode === "number" && r.exitCode !== 0) || Boolean(r?.error) || Boolean(r?.errorName);
          outcome = failed ? "failed" : "passed";
        } catch {
          // A hostile result accessor must not change the tool result.
        }
        span?.transition(outcome);
        capture(outcome, result, false);
        return result;
      } catch (err) {
        span?.transition("failed");
        capture("failed", err, true);
        throw err;
      }
    } } };
  });
}

// Presentation boundary for the local review CLI.
//
// The runner is a library, not a terminal application. This presenter
// owns every user-facing line so the OpenTUI renderer can take over the
// terminal without another module writing to stdout behind its back.

import {
  applyRunnerLog,
  applyStageEvent,
  formatDuration,
  initialProgressState,
  type ProgressState,
  type ReviewMeta,
  type RunnerLogRecord,
  type StageEvent,
} from "./progress.ts";
import {
  type LocalCommand,
  type LocalReviewMode,
  type RerunRequest,
} from "./commands.ts";
import {
  buildFinalSummary,
  formatFinalSummary,
  type FinalSummaryInput,
} from "./summary.ts";

export type PresenterMode = "plain" | "verbose" | "tui";

export type TuiPort = {
  update: (state: ProgressState, now?: number) => void;
  // A message the operator asked for (the palette's configuration
  // view). It has to land on a visible surface: the final panel is
  // up after a review finishes, and the live view is hidden.
  notify: (message: string) => void;
  showFinal: (lines: string[]) => void;
  waitForExit: () => Promise<void>;
  close: () => Promise<void>;
};

export type PresenterOptions = {
  mode: PresenterMode;
  meta: ReviewMeta;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
  now?: () => number;
  reviewMode?: LocalReviewMode;
  verbose?: boolean;
};

export type PresenterModeInput = {
  verbose: boolean;
  noTui: boolean;
  preview: boolean;
  isTTY: boolean;
  ci: boolean;
};

/**
 * Pick the output mode.
 *
 * The full-screen view needs a real terminal and must never take over a
 * CI job's log, even when the runner hands that job a TTY.
 */
export function selectPresenterMode(input: PresenterModeInput): PresenterMode {
  if (input.verbose) return "verbose";
  if (input.noTui || input.preview || !input.isTTY || input.ci) {
    return "plain";
  }
  return "tui";
}

function mergeRerunMode(
  current: RerunRequest["rerunMode"] | undefined,
  requested: RerunRequest["rerunMode"],
): RerunRequest["rerunMode"] {
  if (!current) return requested;
  if (current === "full" || requested === "full") return "full";
  if (current === "partial" || requested === "partial") return "partial";
  return "resume";
}

export class LocalReviewPresenter {
  readonly state: ProgressState;
  private mode: PresenterMode;
  private readonly stdout: NodeJS.WriteStream;
  private readonly stderr: NodeJS.WriteStream;
  private readonly now: () => number;
  private tui: TuiPort | null = null;
  private closed = false;
  // Messages the full-screen view showed only on its own canvas. The
  // alternate screen takes the terminal with it, so they are replayed
  // on stderr once the terminal is back.
  private deferred: string[] = [];
  private reviewMode: LocalReviewMode;
  private verbose: boolean;
  private pendingRerun: RerunRequest | null = null;

  constructor(options: PresenterOptions) {
    this.mode = options.mode;
    this.stdout = options.stdout || process.stdout;
    this.stderr = options.stderr || process.stderr;
    this.now = options.now || Date.now;
    this.reviewMode = options.reviewMode || "local";
    this.verbose = options.verbose ?? this.mode === "verbose";
    this.state = initialProgressState(options.meta, this.now());
  }

  attachTui(tui: TuiPort): void {
    this.tui = tui;
    tui.update(this.state, this.now());
  }

  fallbackToPlain(reason: string): void {
    if (this.mode !== "tui") return;
    this.mode = "plain";
    this.stderr.write(`[review] OpenTUI unavailable: ${reason}\n`);
    this.stderr.write("[review] continuing with plain progress output\n");
  }

  info(message: string): void {
    this.state.latestEvent = message;
    this.tui?.update(this.state, this.now());
    if (this.mode !== "tui") {
      this.stdout.write(`[review] ${message}\n`);
    }
  }

  warn(message: string): void {
    const compact = message.replace(/\s+/g, " ").trim();
    const shown = compact.length > 240 ? `${compact.slice(0, 239)}…` : compact;
    this.state.warnings.push({ stage: "review", message: shown });
    this.state.latestEvent = shown;
    this.tui?.update(this.state, this.now());
    if (this.mode !== "tui") {
      this.stderr.write(`[review] ${shown}\n`);
    } else {
      this.deferred.push(shown);
    }
  }

  error(message: string): void {
    this.warn(message);
  }

  raw(line: string): void {
    if (this.mode !== "verbose") return;
    try {
      this.stdout.write(line);
    } catch {
      // A closed stdout cannot make the review fail.
    }
  }

  /**
   * A closed stderr cannot make the review fail either.
   *
   * The replay paths run inside the teardown, where a throwing write
   * would replace the failure that put the run there and would drop
   * the messages that follow it.
   */
  private writeStderr(line: string): void {
    try {
      this.stderr.write(line);
    } catch {
      // The terminal is gone; there is nowhere left to report.
    }
  }

  logWriter(): (line: string) => boolean {
    return (line: string) => {
      this.raw(line);
      const record = parseRunnerLog(line);
      if (record) {
        applyRunnerLog(this.state, record, this.now());
        this.tui?.update(this.state, this.now());
      }
      return true;
    };
  }

  stage(event: StageEvent): void {
    applyStageEvent(this.state, event, this.now());
    this.tui?.update(this.state, this.now());

    // Plain output reports macro-stage completions only. The 32
    // sub-stages stay inside the Review phase, matching the TUI.
    if (
      this.mode !== "tui" &&
      !event.scope &&
      (event.status === "passed" || event.status === "failed")
    ) {
      const stage = this.state.stages[event.id];
      if (!stage) return;
      const mark = event.status === "passed" ? "✓" : "✗";
      const duration =
        stage.durationMs === null ? "" : ` · ${formatDuration(stage.durationMs)}`;
      const attempts = stage.attempts > 1 ? ` · ${stage.attempts} attempts` : "";
      this.stdout.write(
        `[review] ${mark} ${stage.label}${duration}${attempts}\n`,
      );
    }
  }

  handleCommand(command: LocalCommand): boolean {
    switch (command.type) {
      case "set-model": {
        const value = command.value.trim();
        if (!value) {
          this.warn("model unchanged: no model id was entered");
          return false;
        }
        this.state.meta.model = value;
        this.pendingRerun = {
          ...(this.pendingRerun || {}),
          model: value,
          // A model change invalidates expert findings produced by the
          // previous model. A full rerun is the only safe merge.
          rerunMode: mergeRerunMode(
            this.pendingRerun?.rerunMode,
            "full",
          ),
        };
        this.state.latestEvent = `model set to ${value} · rerun queued`;
        this.tui?.update(this.state, this.now());
        return true;
      }
      case "set-mode": {
        this.reviewMode = command.value;
        this.pendingRerun = {
          ...(this.pendingRerun || {}),
          mode: command.value,
          rerunMode: mergeRerunMode(
            this.pendingRerun?.rerunMode,
            "resume",
          ),
        };
        this.state.latestEvent = `clone mode set to ${command.value} · rerun queued`;
        this.tui?.update(this.state, this.now());
        return true;
      }
      case "rerun":
        this.pendingRerun = {
          ...(this.pendingRerun || {}),
          rerunMode: mergeRerunMode(
            this.pendingRerun?.rerunMode,
            command.mode,
          ),
        };
        this.state.latestEvent = `rerun queued (${command.mode})`;
        this.tui?.update(this.state, this.now());
        return true;
      case "show-config": {
        const message = `model ${this.state.meta.model} · mode ${this.reviewMode} · verbose ${this.verbose ? "on" : "off"}`;
        this.state.latestEvent = message;
        this.tui?.update(this.state, this.now());
        this.tui?.notify(message);
        return false;
      }
      case "exit":
        return true;
    }
  }

  takeRerunRequest(): RerunRequest | null {
    const request = this.pendingRerun;
    this.pendingRerun = null;
    return request;
  }

  async finish(
    input: FinalSummaryInput,
    extraLines: string[] = [],
  ): Promise<void> {
    const summary = buildFinalSummary(input);
    const summaryLines = [...formatFinalSummary(summary), ...extraLines];
    if (this.tui) {
      this.tui.showFinal([
        ...summaryLines,
        ...summary.warnings.map((warning) => `[review] warning: ${warning}`),
      ]);
      await this.tui.waitForExit();
    }
    await this.closeTui();
    for (const line of summaryLines) {
      this.stdout.write(`${line}\n`);
    }
    for (const warning of summary.warnings) {
      this.writeStderr(`[review] warning: ${warning}\n`);
    }
  }

  async closeTui(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const tui = this.tui;
    this.tui = null;
    if (tui) await tui.close();
    for (const message of this.deferred) {
      this.writeStderr(`[review] ${message}\n`);
    }
    this.deferred = [];
  }
}

export function parseRunnerLog(line: string): RunnerLogRecord | null {
  try {
    const value = JSON.parse(line) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return null;
    }
    return value as RunnerLogRecord;
  } catch {
    return null;
  }
}

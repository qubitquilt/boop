// OpenTUI presentation for the local review command.
//
// The layout is intentionally small: the seven macro phases, the active
// sub-stage under Review, run counters, and live model activity. The
// command palette (Ctrl/Cmd+K) configures the next run and can queue a
// rerun. Arrow keys select a phase; Enter expands its sub-stage tree.

import {
  BoxRenderable,
  TextRenderable,
  createCliRenderer,
  type CliRenderer,
  type CliRendererConfig,
} from "@opentui/core";

import {
  type LocalCommand,
  type LocalReviewMode,
} from "./commands.ts";
import {
  elapsedMs,
  formatDuration,
  formatStageRow,
  initialProgressState,
  type ActivityEvent,
  type ProgressStage,
  type ProgressState,
  type ReviewMeta,
} from "./progress.ts";
import type { TuiPort } from "./presenter.ts";
import {
  formatStreamActivity,
  readStreamActivity,
} from "./stream-activity.ts";

const COLORS = {
  foreground: "#E2E8F0",
  muted: "#94A3B8",
  accent: "#60A5FA",
  success: "#4ADE80",
  warning: "#FBBF24",
  failed: "#F87171",
  background: "#0B1220",
  panel: "#111C2E",
  border: "#334155",
};

const MACRO_STAGE_IDS = [
  "handshake",
  "fetch",
  "sniff",
  "summary",
  "inlines",
  "fix",
  "cleanup",
] as const;

type KeyLike = {
  name: string;
  ctrl: boolean;
  meta: boolean;
  sequence?: string;
  raw?: string;
};

type PaletteItem = {
  id: string;
  title: string;
  hint: string;
  argument?: "model" | "mode";
  command?: LocalCommand;
};

const PALETTE_ITEMS: PaletteItem[] = [
  {
    id: "set-model",
    title: "Set model and rerun",
    hint: "enter a model id",
    argument: "model",
  },
  {
    id: "set-mode",
    title: "Set clone mode and rerun",
    hint: "local or runner-clone",
    argument: "mode",
  },
  {
    id: "rerun",
    title: "Rerun review",
    hint: "resume completed work",
    command: { type: "rerun", mode: "resume" },
  },
  {
    id: "rerun-full",
    title: "Rerun from scratch",
    hint: "clear workdir and output",
    command: { type: "rerun", mode: "full" },
  },
  {
    id: "rerun-partial",
    title: "Resume failed experts",
    hint: "ask the triage model what to redo",
    command: { type: "rerun", mode: "partial" },
  },
  {
    id: "show-config",
    title: "Show current configuration",
    hint: "model, clone mode, and log level",
    command: { type: "show-config" },
  },
];

function stageColor(stage: ProgressStage): string {
  switch (stage.status) {
    case "passed":
      return COLORS.success;
    case "failed":
      return COLORS.failed;
    case "running":
      return COLORS.accent;
    case "skipped":
      return COLORS.muted;
    default:
      return COLORS.muted;
  }
}

function activityLine(event: ActivityEvent): string {
  const subject = event.expert ? `${event.stage}/${event.expert}` : event.stage;
  return `${subject} · ${event.message}`;
}

export type CliRendererFactory = (
  config: CliRendererConfig,
) => Promise<CliRenderer>;

export async function createTuiController(
  meta: ReviewMeta,
  rendererFactory: CliRendererFactory = createCliRenderer,
  onCommand: (command: LocalCommand) => boolean = () => false,
  onCancel: () => void = () => process.exit(130),
): Promise<TuiPort> {
  const renderer: CliRenderer = await rendererFactory({
    exitOnCtrlC: true,
    screenMode: "alternate-screen",
    consoleMode: "disabled",
    backgroundColor: COLORS.background,
    targetFps: 30,
  });

  try {
    const root = new BoxRenderable(renderer, {
      id: "root",
      width: "100%",
      height: "100%",
      flexDirection: "column",
      paddingX: 1,
    });
    renderer.root.add(root);

    const header = new BoxRenderable(renderer, {
      id: "header",
      flexDirection: "column",
      flexShrink: 0,
    });
    const brand = new TextRenderable(renderer, {
      id: "brand",
      content: "BOOP REVIEW · local mode",
      fg: COLORS.accent,
    });
    const repo = new TextRenderable(renderer, {
      id: "repo",
      content: meta.pr,
      fg: COLORS.foreground,
    });
    const details = new TextRenderable(renderer, {
      id: "details",
      content: `${meta.base} · ${meta.head} · ${meta.files ?? "?"} files · ${meta.model}`,
      fg: COLORS.muted,
    });
    header.add(brand);
    header.add(repo);
    header.add(details);
    root.add(header);

    const body = new BoxRenderable(renderer, {
      id: "body",
      flexDirection: "row",
      flexGrow: 1,
      minHeight: 0,
      marginTop: 1,
    });
    root.add(body);

    const stages = new BoxRenderable(renderer, {
      id: "stages",
      width: "66%",
      flexDirection: "column",
    });
    body.add(stages);

    const stats = new BoxRenderable(renderer, {
      id: "stats",
      width: "34%",
      border: true,
      borderColor: COLORS.border,
      backgroundColor: COLORS.panel,
      paddingX: 1,
      flexDirection: "column",
    });
    body.add(stats);

    const stageRows = new Map<string, TextRenderable>();
    for (const id of MACRO_STAGE_IDS) {
      const row = new TextRenderable(renderer, {
        id: `stage-${id}`,
        content: "",
        fg: COLORS.muted,
      });
      stageRows.set(id, row);
      stages.add(row);
    }
    const substage = new TextRenderable(renderer, {
      id: "substage",
      content: "",
      fg: COLORS.muted,
    });
    stages.add(substage);
    const expanded = new TextRenderable(renderer, {
      id: "expanded",
      content: "",
      fg: COLORS.muted,
    });
    stages.add(expanded);

    const statRows = new Map<string, TextRenderable>();
    for (const [id, label] of [
      ["elapsed", "Elapsed"],
      ["experts", "Experts"],
      ["findings", "Findings"],
      ["warnings", "Warnings"],
    ] as const) {
      const row = new TextRenderable(renderer, {
        id: `stat-${id}`,
        content: `${label} —`,
        fg: COLORS.muted,
      });
      statRows.set(id, row);
      stats.add(row);
    }
    const activityTitle = new TextRenderable(renderer, {
      id: "activity-title",
      content: "Activity / reasoning",
      fg: COLORS.accent,
      marginTop: 1,
      flexShrink: 0,
    });
    stats.add(activityTitle);
    const activity = new TextRenderable(renderer, {
      id: "activity",
      content: "waiting for model activity…",
      fg: COLORS.muted,
      flexGrow: 1,
    });
    stats.add(activity);

    const event = new TextRenderable(renderer, {
      id: "event",
      content: "Latest starting",
      fg: COLORS.foreground,
      flexShrink: 0,
      marginTop: 1,
    });
    root.add(event);

    const footer = new TextRenderable(renderer, {
      id: "footer",
      content:
        "↑↓ select · Enter expand · Ctrl+K commands · Ctrl+C cancel · raw logs in output/run.jsonl",
      fg: COLORS.muted,
      flexShrink: 0,
    });
    root.add(footer);

    const palette = new BoxRenderable(renderer, {
      id: "palette",
      position: "absolute",
      top: 4,
      left: "10%",
      width: "80%",
      height: 14,
      border: true,
      borderColor: COLORS.accent,
      backgroundColor: COLORS.panel,
      paddingX: 1,
      zIndex: 20,
      visible: false,
    });
    renderer.root.add(palette);
    const paletteTitle = new TextRenderable(renderer, {
      id: "palette-title",
      content: "Commands",
      fg: COLORS.accent,
    });
    const paletteInput = new TextRenderable(renderer, {
      id: "palette-input",
      content: "> ",
      fg: COLORS.foreground,
    });
    const paletteList = new TextRenderable(renderer, {
      id: "palette-list",
      content: "",
      fg: COLORS.muted,
    });
    const paletteHint = new TextRenderable(renderer, {
      id: "palette-hint",
      content: "Type to filter · ↑↓ select · Enter run · Esc close",
      fg: COLORS.muted,
    });
    palette.add(paletteTitle);
    palette.add(paletteInput);
    palette.add(paletteList);
    palette.add(paletteHint);

    const finalPanel = new BoxRenderable(renderer, {
      id: "final-panel",
      position: "absolute",
      top: "4%",
      left: "9%",
      width: "82%",
      height: "78%",
      border: true,
      borderColor: COLORS.success,
      backgroundColor: COLORS.panel,
      paddingX: 1,
      zIndex: 15,
      visible: false,
    });
    renderer.root.add(finalPanel);
    const finalText = new TextRenderable(renderer, {
      id: "final-text",
      content: "",
      fg: COLORS.foreground,
    });
    finalPanel.add(finalText);

    let closed = false;
    let finalMode = false;
    let finalLines: string[] = [];
    let exitRequested = false;
    let selectedStageIndex = 2;
    let expandedStageId: string | null = null;
    let paletteOpen = false;
    let paletteMode: "commands" | "argument" = "commands";
    let paletteQuery = "";
    let paletteArgument = "";
    let paletteArgumentKind: "model" | "mode" | null = null;
    let paletteSelected = 0;
    let paletteError = "";
    let resolveExit: (() => void) | null = null;
    let cancelHandler: () => void = () => {};
    let lastState = initialProgressState(meta);
    void renderer.closed.then(
      () => {
        exitRequested = true;
        resolveExit?.();
      },
      () => {
        exitRequested = true;
        resolveExit?.();
      },
    );

    const filteredPaletteItems = (): PaletteItem[] => {
      const query = paletteQuery.trim().toLowerCase();
      if (!query) return PALETTE_ITEMS;
      return PALETTE_ITEMS.filter((item) =>
        `${item.title} ${item.hint}`.toLowerCase().includes(query),
      );
    };

    const renderPalette = (): void => {
      palette.visible = paletteOpen;
      if (!paletteOpen) return;
      if (paletteMode === "argument") {
        paletteTitle.content = "Command argument";
        paletteInput.content = `> ${paletteArgument}`;
        paletteList.content = "";
        paletteHint.content = paletteError || "Enter to apply · Esc cancels";
        return;
      }
      const items = filteredPaletteItems();
      if (paletteSelected >= items.length) paletteSelected = Math.max(0, items.length - 1);
      paletteTitle.content = "Commands";
      paletteInput.content = `> ${paletteQuery}`;
      paletteList.content = items
        .map(
          (item, index) =>
            `${index === paletteSelected ? "›" : " "} ${item.title} — ${item.hint}`,
        )
        .join("\n");
      paletteHint.content =
        paletteError || "Type to filter · ↑↓ select · Enter run · Esc close";
    };

    const openPalette = (): void => {
      paletteOpen = true;
      paletteMode = "commands";
      paletteQuery = "";
      paletteArgument = "";
      paletteArgumentKind = null;
      paletteSelected = 0;
      paletteError = "";
      renderPalette();
    };

    const closePalette = (): void => {
      paletteOpen = false;
      paletteMode = "commands";
      paletteQuery = "";
      paletteArgument = "";
      paletteArgumentKind = null;
      paletteError = "";
      renderPalette();
    };

    const executePaletteItem = (item: PaletteItem): void => {
      if (item.argument) {
        paletteMode = "argument";
        paletteArgument = "";
        paletteArgumentKind = item.argument;
        paletteError = "";
        renderPalette();
        return;
      }
      if (!item.command) return;
      const shouldExit = onCommand(item.command);
      closePalette();
      if (shouldExit) {
        exitRequested = true;
        resolveExit?.();
      }
    };

    const handlePaletteKey = (key: KeyLike): boolean => {
      if ((key.ctrl || key.meta) && key.name.toLowerCase() === "k") {
        closePalette();
        return false;
      }
      if (key.name === "escape") {
        if (paletteMode === "argument") {
          paletteMode = "commands";
          paletteArgument = "";
          paletteArgumentKind = null;
          paletteError = "";
        } else {
          closePalette();
        }
        renderPalette();
        return false;
      }
      if (key.name === "up" || key.name === "down") {
        if (paletteMode === "commands") {
          const count = filteredPaletteItems().length;
          if (count > 0) {
            paletteSelected =
              (paletteSelected + (key.name === "up" ? -1 : 1) + count) % count;
          }
        }
        renderPalette();
        return false;
      }
      if (key.name === "backspace") {
        if (paletteMode === "argument") paletteArgument = paletteArgument.slice(0, -1);
        else paletteQuery = paletteQuery.slice(0, -1);
        paletteError = "";
        renderPalette();
        return false;
      }
      if (key.name === "return" || key.name === "enter") {
        if (paletteMode === "argument") {
          const value = paletteArgument.trim();
          let command: LocalCommand | null = null;
          if (paletteArgumentKind === "model") {
            if (!value) paletteError = "Enter a model id";
            else command = { type: "set-model", value };
          } else if (value === "local" || value === "runner-clone") {
            command = { type: "set-mode", value: value as LocalReviewMode };
          } else {
            paletteError = "Mode must be local or runner-clone";
          }
          if (command) {
            const shouldExit = onCommand(command);
            closePalette();
            if (shouldExit) {
              exitRequested = true;
              resolveExit?.();
            }
          } else {
            renderPalette();
          }
          return false;
        }
        const items = filteredPaletteItems();
        const item = items[paletteSelected];
        if (item) executePaletteItem(item);
        return false;
      }
      if (key.name === "space" && !key.ctrl && !key.meta) {
        if (paletteMode === "argument") paletteArgument += " ";
        else paletteQuery += " ";
        paletteError = "";
        renderPalette();
        return false;
      }
      if (
        !key.ctrl &&
        !key.meta &&
        key.name.length === 1 &&
        /[a-zA-Z0-9._/:@-]/.test(key.name)
      ) {
        if (paletteMode === "argument") paletteArgument += key.name;
        else paletteQuery += key.name;
        paletteError = "";
        renderPalette();
      }
      return false;
    };

    const handleStageKey = (key: KeyLike): boolean => {
      if ((key.ctrl || key.meta) && key.name.toLowerCase() === "k") {
        openPalette();
        return false;
      }
      if (finalMode) {
        if (key.name === "return" || key.name === "enter" || key.name === "q") {
          exitRequested = true;
          resolveExit?.();
        }
        return false;
      }
      if (key.name === "up" || key.name === "down") {
        selectedStageIndex =
          (selectedStageIndex +
            (key.name === "up" ? -1 : 1) +
            MACRO_STAGE_IDS.length) %
          MACRO_STAGE_IDS.length;
        update(lastState, Date.now());
        return false;
      }
      if (key.name === "return" || key.name === "enter" || key.name === "space") {
        const id = MACRO_STAGE_IDS[selectedStageIndex];
        if (!id) return false;
        expandedStageId = expandedStageId === id ? null : id;
        update(lastState, Date.now());
        return false;
      }
      if (key.name.toLowerCase() === "d") {
        const id = MACRO_STAGE_IDS[selectedStageIndex];
        if (!id) return false;
        expandedStageId = expandedStageId === id ? null : id;
        update(lastState, Date.now());
      }
      return false;
    };

    const update = (state: ProgressState, now: number = Date.now()): void => {
      if (closed || renderer.isDestroyed) return;
      lastState = state;
      details.content = `${state.meta.base} · ${state.meta.head} · ${state.meta.files ?? "?"} files · ${state.meta.model}`;

      for (const [index, id] of MACRO_STAGE_IDS.entries()) {
        const stage = state.stages[id];
        if (!stage) continue;
        const row = stageRows.get(id);
        if (!row) continue;
        const selector = index === selectedStageIndex ? "›" : " ";
        row.content = `${selector} ${formatStageRow(stage, now)}`;
        row.fg = index === selectedStageIndex ? COLORS.accent : stageColor(stage);
      }

      const active = state.activeSubstage;
      if (active) {
        const duration =
          active.durationMs ??
          (active.startedAtMs === null
            ? null
            : Math.max(0, now - active.startedAtMs));
        substage.content = `  ↳ ${active.label} · ${formatDuration(duration)}`;
        substage.fg = stageColor(active);
      } else {
        substage.content = "  ↳ waiting for the first stage";
        substage.fg = COLORS.muted;
      }

      if (expandedStageId) {
        const children = state.substageHistory.filter(
          (stage) => stage.scope === expandedStageId,
        );
        const visibleChildren = children.slice(-12);
        expanded.content =
          children.length > 0
            ? [
                ...(children.length > visibleChildren.length
                  ? [`    … ${children.length - visibleChildren.length} earlier stage(s)`]
                  : []),
                ...visibleChildren.map(
                  (stage) => `    ${formatStageRow(stage, now)}`,
                ),
              ].join("\n")
            : "    (no sub-stage history)";
      } else {
        expanded.content = "";
      }

      const elapsed = elapsedMs(state, now);
      const expertText =
        state.expertTotal > 0
          ? `${state.completedExperts.length} / ${state.expertTotal}`
          : "—";
      const warningText =
        state.warnings.length > 0 ? String(state.warnings.length) : "0";
      const values: Record<string, string> = {
        elapsed: formatDuration(elapsed),
        experts: expertText,
        findings: String(state.findings),
        warnings: warningText,
      };
      for (const [id, row] of statRows) {
        const label =
          id === "elapsed"
            ? "Elapsed"
            : id === "experts"
              ? "Experts"
              : id === "findings"
                ? "Findings"
                : "Warnings";
        row.content = `${label}  ${values[id] || "—"}`;
        row.fg =
          id === "warnings" && state.warnings.length > 0
            ? COLORS.warning
            : COLORS.muted;
      }

      event.content = `Latest  ${state.latestEvent}`;
    };

    const refreshActivity = async (): Promise<void> => {
      if (closed || renderer.isDestroyed) return;
      const streamed = await readStreamActivity(lastState.meta.streamsDir, 6);
      if (streamed.length > 0) {
        activity.content = streamed.map(formatStreamActivity).join("\n");
        return;
      }
      const recent = lastState.activity.slice(-6);
      activity.content =
        recent.length > 0
          ? recent.map(activityLine).join("\n")
          : "waiting for model activity…";
    };

    const timer = setInterval(() => {
      update(lastState, Date.now());
      void refreshActivity();
    }, 1_000);
    timer.unref?.();

    const keyHandler = (key: KeyLike): void => {
      if (key.ctrl && key.name.toLowerCase() === "c") {
        cancelHandler();
        return;
      }
      if (paletteOpen) {
        handlePaletteKey(key);
        return;
      }
      handleStageKey(key);
    };
    renderer.keyInput.on("keypress", keyHandler);

    const renderFinal = (): void => {
      finalText.content = `${finalLines.join("\n")}\n\nEnter exit · Ctrl+K configure or rerun · Ctrl+C cancel`;
    };

    const showFinal = (lines: string[]): void => {
      finalMode = true;
      // The completed result replaces the live view. Keeping the old
      // stage tree visible around an overlay made the final screen
      // look like two terminals at once.
      root.visible = false;
      finalLines = [...lines];
      renderFinal();
      finalPanel.visible = true;
    };

    // A message the operator asked for has to reach a visible
    // surface. After the review finishes the live view is hidden, so
    // the final panel carries it.
    const notify = (message: string): void => {
      if (finalMode) {
        finalLines.push(message);
        renderFinal();
        return;
      }
      event.content = `Latest  ${message}`;
    };

    const waitForExit = async (): Promise<void> => {
      if (exitRequested) return;
      await new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
    };

    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      exitRequested = true;
      resolveExit?.();
      process.off("SIGINT", cancelHandler);
      clearInterval(timer);
      renderer.keyInput.off("keypress", keyHandler);
      try {
        renderer.destroy();
        await renderer.closed;
      } catch {
        // The terminal may already be gone. The review result still gets
        // printed by the caller after the alternate screen is restored.
      }
    };

    cancelHandler = (): void => {
      void close().finally(onCancel);
    };
    process.on("SIGINT", cancelHandler);

    return { update, notify, showFinal, waitForExit, close };
  } catch (err) {
    try {
      renderer.destroy();
      await renderer.closed;
    } catch {
      // The terminal may already be gone.
    }
    throw err;
  }
}

// Commands exposed by the local review command palette.

export type LocalReviewMode = "local" | "runner-clone";
export type LocalRerunMode = "resume" | "full" | "partial";

export type LocalCommand =
  | { type: "set-model"; value: string }
  | { type: "set-mode"; value: LocalReviewMode }
  | { type: "rerun"; mode: LocalRerunMode }
  | { type: "show-config" }
  | { type: "exit" };

export type RerunRequest = {
  model?: string;
  mode?: LocalReviewMode;
  rerunMode: LocalRerunMode;
};

export type RerunOverrides = {
  model?: string;
  mode?: LocalReviewMode;
  rerun: LocalRerunMode | null;
};

/**
 * The settings a run starts from.
 *
 * The command palette changes these between runs, so both the
 * overrides and the settings they land on share one shape.
 */
export type RunSettings = {
  model: string | null;
  mode: LocalReviewMode;
  rerun: LocalRerunMode | null;
};

/**
 * Turn a queued palette request into the settings the next run uses.
 *
 * The values travel as overrides because the next run re-parses argv:
 * mutating the parsed arguments of the finished run would be
 * discarded on the way back in.
 */
export function rerunOverrides(
  request: RerunRequest,
  current: { model?: string | null; mode?: LocalReviewMode },
): RerunOverrides {
  return {
    ...(request.model || current.model
      ? { model: request.model || (current.model ?? undefined) }
      : {}),
    ...(request.mode || current.mode
      ? { mode: request.mode || current.mode }
      : {}),
    rerun: request.rerunMode === "resume" ? null : request.rerunMode,
  };
}

/**
 * Apply the queued overrides to the settings of the next run.
 *
 * The next run re-parses argv, so the palette's choices have to be
 * merged back into the parsed settings. An override that is absent
 * leaves the setting alone; `rerun: null` clears the rerun flag,
 * which is how a resume request travels.
 */
export function applyOverrides<T extends RunSettings>(
  settings: T,
  overrides: Partial<RerunOverrides>,
): T {
  const next = { ...settings };
  if (overrides.model) next.model = overrides.model;
  if (overrides.mode) next.mode = overrides.mode;
  if (overrides.rerun !== undefined) next.rerun = overrides.rerun;
  return next;
}

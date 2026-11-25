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

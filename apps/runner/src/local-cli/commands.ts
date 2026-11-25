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

// BOOP-300: the chunk plan for an oversized change set.
//
// A PR is reviewed as one blob today: the expert panel sees the
// whole range, the context window overflows, and whatever fell out
// of it is silently unreviewed. This module decides how to split
// the change set so each piece fits a budget.
//
// The planner is pure. It reads no git, calls no model, and
// decides nothing about quality — only how to pack files into
// chunks. Same files, same options, same plan: the dispatch stage
// runs the panel once per chunk and merges the results with the
// reducer in `chunk_merge.ts`.
//
// Two rules make the plan honest rather than convenient:
//
//   - A file is never split. A file that alone exceeds the line
//     budget gets a chunk to itself: big files are exactly the ones
//     that must not be silently truncated.
//   - Files the chunk budget cannot cover are reported, not
//     dropped. `ChunkPlan.uncovered` carries them, and the
//     summary's coverage block states them to the author.

/** One file the planner can pack. */
export type ChunkableFile = {
  /** Repo-relative path. */
  path: string;
  /**
   * Added + deleted lines in this file's diff. Absent when the
   * size was never measured. An unsized file is reviewed on its
   * own: a file the planner cannot size must not be packed into a
   * chunk with others, or the line budget would not bind on it.
   */
  changedLines?: number;
};

/** The budgets one chunk must fit inside. */
export type ChunkOptions = {
  /** Max files in one chunk. */
  maxFilesPerChunk: number;
  /** Max changed lines in one chunk. */
  maxChangedLinesPerChunk: number;
  /** Max chunks one run may spend. */
  maxChunks: number;
};

/** One planned chunk: the files one panel pass reviews. */
export type ReviewChunk = {
  /** 0-based position in the plan. */
  index: number;
  /** The files this chunk covers, in plan order. */
  paths: string[];
  /** Added + deleted lines across the chunk. */
  changedLines: number;
};

/** The whole plan: what is covered, and what is not. */
export type ChunkPlan = {
  /** The chunks to review, in order. */
  chunks: ReviewChunk[];
  /** Files no chunk covers — the chunk budget ran out. */
  uncovered: string[];
  /** Files the plan was given. */
  totalFiles: number;
  /** Changed lines the plan was given. */
  totalChangedLines: number;
};

/**
 * The default budgets. A chunk is sized so one panel pass over it
 * stays inside the review window: 20 files or 800 changed lines,
 * whichever binds first, and at most 6 chunks per run.
 *
 * The numbers are a starting point, not a law: they are read from
 * the environment by the dispatch stage, and a deployment that
 * serves a different model can move them without a code change.
 */
export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = {
  maxFilesPerChunk: 20,
  maxChangedLinesPerChunk: 800,
  maxChunks: 6,
};

const MAX_CHUNK_FILES_SHOWN = 20;

/**
 * measuredLines is a file's diff size, or 0 when it was never
 * measured. An unsized file is packed on its own (see
 * `planChunks`), so the 0 never hides a big file inside a chunk.
 */
function measuredLines(file: ChunkableFile): number {
  if (typeof file.changedLines !== "number" || !Number.isFinite(file.changedLines)) return 0;
  return Math.max(0, Math.floor(file.changedLines));
}

/**
 * budgetOrDefault reads a budget value, falling back to the
 * default when the value is absent or unusable. A typo in the
 * deployment must not make every change set one enormous chunk.
 */
function budgetOrDefault(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  return rounded > 0 ? rounded : fallback;
}

/**
 * planChunks packs the files into chunks that fit the budgets.
 *
 * The order of the input is the order of the plan: the files keep
 * their place, so the same change set always produces the same
 * chunks and a re-review compares like with like.
 */
export function planChunks(
  files: readonly ChunkableFile[],
  options?: Partial<ChunkOptions>,
): ChunkPlan {
  const opts: ChunkOptions = {
    maxFilesPerChunk: budgetOrDefault(options?.maxFilesPerChunk, DEFAULT_CHUNK_OPTIONS.maxFilesPerChunk),
    maxChangedLinesPerChunk: budgetOrDefault(
      options?.maxChangedLinesPerChunk,
      DEFAULT_CHUNK_OPTIONS.maxChangedLinesPerChunk,
    ),
    maxChunks: budgetOrDefault(options?.maxChunks, DEFAULT_CHUNK_OPTIONS.maxChunks),
  };

  const usable = (files || []).filter(
    (f) => f && typeof f.path === "string" && f.path.length > 0,
  );
  const totalChangedLines = usable.reduce(
    (sum, f) => sum + measuredLines(f),
    0,
  );

  const chunks: ReviewChunk[] = [];
  const uncovered: string[] = [];
  let current: ReviewChunk | null = null;
  // A chunk holding an unsized file is closed: the planner cannot
  // say whether another file fits beside it, so it does not try.
  let currentHoldsUnsized = false;

  for (const file of usable) {
    const changedLines = measuredLines(file);
    const sized = typeof file.changedLines === "number" && Number.isFinite(file.changedLines);
    if (chunks.length >= opts.maxChunks) {
      // The chunk budget is spent. The file is reported as
      // uncovered — never dropped, and never reviewed by a chunk
      // that does not exist.
      uncovered.push(file.path);
      continue;
    }
    if (
      current &&
      !currentHoldsUnsized &&
      sized &&
      current.paths.length < opts.maxFilesPerChunk &&
      current.changedLines + changedLines <= opts.maxChangedLinesPerChunk
    ) {
      current.paths.push(file.path);
      current.changedLines += changedLines;
      continue;
    }
    current = {
      index: chunks.length,
      paths: [file.path],
      changedLines,
    };
    currentHoldsUnsized = !sized;
    chunks.push(current);
  }

  return {
    chunks,
    uncovered,
    totalFiles: usable.length,
    totalChangedLines,
  };
}

/**
 * needsChunking reports whether the plan is more than one chunk.
 * A change set that fits one chunk takes the single-pass path, so
 * the ordinary review is untouched by this feature.
 */
export function needsChunking(
  files: readonly ChunkableFile[],
  options?: Partial<ChunkOptions>,
): boolean {
  return planChunks(files, options).chunks.length > 1;
}

/**
 * The wall-clock budget one chunked dispatch may spend. The chunks
 * run in series and each one runs the whole panel, so a change set
 * that needs many chunks can outlast the Job's deadline — and a
 * killed Job posts no review at all. The budget bounds the
 * dispatch; the chunks that do not fit are reported as unreached.
 */
export const DEFAULT_CHUNK_TIME_BUDGET_MS = 1_200_000;

/**
 * chunkTimeBudgetMs reads the dispatch's time budget from the
 * environment. An unset or unusable value falls back to the
 * default.
 */
export function chunkTimeBudgetMs(
  env: Record<string, string | undefined> | null | undefined,
): number {
  const raw = env?.BOOP_CHUNK_TIME_BUDGET_MS;
  if (typeof raw !== "string" || raw.trim() === "") return DEFAULT_CHUNK_TIME_BUDGET_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_CHUNK_TIME_BUDGET_MS;
  return Math.floor(parsed);
}

/**
 * chunkOptionsFromEnv reads the budgets from the environment.
 *
 * The env is the deployment's knob: a runner serving a different
 * model moves the chunk size without a code change. An unset or
 * unusable value falls back to the default — a typo must not make
 * every change set one enormous chunk.
 */
export function chunkOptionsFromEnv(
  env: Record<string, string | undefined> | null | undefined,
): ChunkOptions {
  const read = (name: string): number | undefined => {
    const raw = env?.[name];
    if (typeof raw !== "string" || raw.trim() === "") return undefined;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
    return Math.floor(parsed);
  };
  return {
    maxFilesPerChunk:
      read("BOOP_CHUNK_MAX_FILES") ?? DEFAULT_CHUNK_OPTIONS.maxFilesPerChunk,
    maxChangedLinesPerChunk:
      read("BOOP_CHUNK_MAX_LINES") ?? DEFAULT_CHUNK_OPTIONS.maxChangedLinesPerChunk,
    maxChunks: read("BOOP_CHUNK_MAX_CHUNKS") ?? DEFAULT_CHUNK_OPTIONS.maxChunks,
  };
}

/**
 * The coverage block the summary carries when the review ran in
 * chunks. It states what the chunking covered and what it did not,
 * so a chunked review never reads as a complete one.
 *
 * The marker is `**Chunk coverage:**`, distinct from the selection
 * footer's `**Coverage:**`: the two blocks answer different
 * questions (which files were skipped by selection vs which files
 * the chunking did not reach) and both can appear.
 */
export const CHUNK_COVERAGE_MARKER = "**Chunk coverage:**";

const CHUNK_SCOPE_MAX_FILES = 40;

/**
 * renderChunkScope is the prompt block that tells an expert which
 * chunk it is reviewing. A chunked review must not read like a
 * whole-PR review: the model is told the chunk's position, the
 * files it covers, and that the diff tool is scoped to them.
 */
export function renderChunkScope(
  paths: readonly string[],
  index: number,
  count: number,
): string {
  const files = paths || [];
  if (files.length === 0) return "";
  const lines: string[] = [
    "# Review chunk",
    "",
    `This review covers chunk ${index + 1} of ${count} of a larger change set.`,
    "Review only these files:",
    "",
  ];
  for (const p of files.slice(0, CHUNK_SCOPE_MAX_FILES)) lines.push(`- ${p}`);
  if (files.length > CHUNK_SCOPE_MAX_FILES) {
    lines.push(`- …and ${files.length - CHUNK_SCOPE_MAX_FILES} more.`);
  }
  lines.push(
    "",
    "`git_diff` is scoped to these files, so a diff call for a file",
    "outside this chunk returns nothing. Report findings only on the",
    "files listed here.",
  );
  return lines.join("\n");
}

/**
 * The coverage facts the summary's chunk block renders.
 *
 * A run that did not chunk at all is not a coverage record with
 * zeros in it: it is its own shape, and the two are told apart by
 * the `skipped` field.
 */
export type ChunkCoverage = ChunkCoverageRecord | ChunkSkippedRecord;

/** A run that was reviewed in chunks. */
export type ChunkCoverageRecord = {
  /** Chunks the plan produced. */
  chunkCount: number;
  /** Chunks that were reviewed. */
  chunksRun: number;
  /** Chunks whose review failed. */
  chunksFailed: number;
  /** Files in scope for the review. */
  filesInScope: number;
  /** Files the chunks covered. */
  filesCovered: number;
  /**
   * Files no chunk covered because the chunk budget ran out.
   * A different fact from a failed chunk, and the summary states
   * it under its own reason.
   */
  uncoveredPaths: string[];
  /** Files whose chunk failed. */
  failedChunkPaths?: string[];
  /**
   * Chunks the dispatch never started (the time budget ran out),
   * with the files they would have covered.
   */
  unreachedChunks?: Array<{ index: number; paths: string[] }>;
  /**
   * Why the failed chunks failed, and the files each one covered.
   * The paths are the blast radius: a chunk that failed left its
   * files unreviewed, exactly like a chunk the budget never
   * reached.
   */
  failedChunks: Array<{ index: number; paths: string[]; error: string }>;
};

/**
 * A run that was not chunked at all: the chunking was on and there
 * was nothing to pack — the file selection did not run — so the
 * runner cannot say the change set was small either. A run that did
 * not chunk must not read like one that did.
 */
export type ChunkSkippedRecord = {
  skipped: {
    /** Why the change set was not chunked. */
    reason: string;
    /**
     * The changed files the run knew about. Null when the size was
     * never measured: zero would read as "the change set was
     * empty", which is a different fact.
     */
    filesInScope: number | null;
  };
};

/** hasChunkCoverage reports whether a summary already carries the block. */
export function hasChunkCoverage(summary: string): boolean {
  return new RegExp(`^\\s*>\\s*${escapeRegExp(CHUNK_COVERAGE_MARKER)}`, "m").test(summary);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * renderChunkCoverage builds the summary's chunk-coverage block.
 * Empty when the review was not chunked — the block is a statement
 * about chunking, and a single-chunk review has nothing to state.
 */
export function renderChunkCoverage(coverage: ChunkCoverage): string {
  if (!coverage) return "";
  if ("skipped" in coverage) {
    return [
      "---",
      "",
      `> ${CHUNK_COVERAGE_MARKER} the change set was not chunked: ${coverage.skipped.reason}.`,
    ].join("\n");
  }
  if (coverage.chunkCount <= 1) return "";
  const failed = coverage.chunksFailed;
  const parts: string[] = [];
  parts.push(
    `the review ran in ${coverage.chunkCount} chunk${coverage.chunkCount === 1 ? "" : "s"}` +
      `; ${coverage.chunksRun} were reviewed` +
      (failed > 0 ? `, ${failed} failed` : "") +
      `.`,
  );
  parts.push(
    `${coverage.filesCovered} of ${coverage.filesInScope} changed file` +
      `${coverage.filesInScope === 1 ? "" : "s"} were covered.`,
  );
  const lines: string[] = ["---", "", `> ${CHUNK_COVERAGE_MARKER} ${parts.join(" ")}`];
  if (coverage.failedChunks.length > 0) {
    lines.push(">");
    for (const f of coverage.failedChunks.slice(0, MAX_CHUNK_FILES_SHOWN)) {
      lines.push(`> - chunk ${f.index + 1} failed: ${f.error}`);
    }
    if (coverage.failedChunks.length > MAX_CHUNK_FILES_SHOWN) {
      lines.push(`> - …and ${coverage.failedChunks.length - MAX_CHUNK_FILES_SHOWN} more.`);
    }
  }
  const unreached = coverage.unreachedChunks ?? [];
  if (unreached.length > 0) {
    lines.push(">");
    lines.push(
      `> - ${unreached.length} chunk${unreached.length === 1 ? "" : "s"} ` +
        "were not reviewed (the per-run time budget ran out).",
    );
    for (const c of unreached.slice(0, MAX_CHUNK_FILES_SHOWN)) {
      lines.push(
        `>   - chunk ${c.index + 1}: ${c.paths.length} file${c.paths.length === 1 ? "" : "s"}`,
      );
    }
    if (unreached.length > MAX_CHUNK_FILES_SHOWN) {
      lines.push(`>   - …and ${unreached.length - MAX_CHUNK_FILES_SHOWN} more.`);
    }
  }
  const failedPaths = coverage.failedChunkPaths ?? [];
  if (failedPaths.length > 0) {
    lines.push(">");
    lines.push(
      `> - ${failedPaths.length} file${failedPaths.length === 1 ? "" : "s"} ` +
        "belonged to a chunk that failed.",
    );
    for (const p of failedPaths.slice(0, MAX_CHUNK_FILES_SHOWN)) {
      lines.push(`>   - \`${p}\``);
    }
    if (failedPaths.length > MAX_CHUNK_FILES_SHOWN) {
      lines.push(`>   - …and ${failedPaths.length - MAX_CHUNK_FILES_SHOWN} more.`);
    }
  }
  if (coverage.uncoveredPaths.length > 0) {
    lines.push(">");
    lines.push(
      `> - ${coverage.uncoveredPaths.length} file${coverage.uncoveredPaths.length === 1 ? "" : "s"} ` +
        "were not reviewed (the per-run chunk budget ran out).",
    );
    for (const p of coverage.uncoveredPaths.slice(0, MAX_CHUNK_FILES_SHOWN)) {
      lines.push(`>   - \`${p}\``);
    }
    if (coverage.uncoveredPaths.length > MAX_CHUNK_FILES_SHOWN) {
      lines.push(`>   - …and ${coverage.uncoveredPaths.length - MAX_CHUNK_FILES_SHOWN} more.`);
    }
  }
  return lines.join("\n");
}

// The local preview's PR file-list reader.
//
// `--preview` resolves the same scope the production run does, but
// the local path holds no Octokit client: it reads the list through
// `gh`. The head-freshness rule belongs to `diff_scope.ts`, so this
// reader and the production one cannot drift. A throwing `gh` is the
// caller's skip, not a refusal — `readPrFileList` catches it.

import { fileListDescribesHead } from "../src/lib/diff_scope.ts";
import type { Ctx, ExecFileLike } from "../src/types.ts";

type PrCoords = Pick<Ctx, "prOwner" | "prRepo" | "prNumber" | "prHeadSha">;

/**
 * readPrFileListViaGh returns the PR's changed-file list, or null
 * when the list cannot be trusted as a description of this clone's
 * head.
 */
export async function readPrFileListViaGh(
  ctx: PrCoords,
  execFile: ExecFileLike,
): Promise<string[] | null> {
  const { stdout: head } = await execFile(
    "gh",
    [
      "api",
      `repos/${ctx.prOwner}/${ctx.prRepo}/pulls/${ctx.prNumber}`,
      "--jq",
      ".head.sha",
    ],
    { maxBuffer: 1 << 20 },
  );
  if (!fileListDescribesHead(ctx, head.trim())) return null;
  const { stdout } = await execFile(
    "gh",
    [
      "api",
      "--paginate",
      `repos/${ctx.prOwner}/${ctx.prRepo}/pulls/${ctx.prNumber}/files`,
      "--jq",
      ".[].filename",
    ],
    { maxBuffer: 8 << 20 },
  );
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

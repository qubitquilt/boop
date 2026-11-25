// Stage the local review's skill catalog.
//
// A source-mode run can copy the catalog from the repository. A
// standalone Bun executable sees the catalog in Bun's virtual asset
// filesystem. `fs.cp` cannot copy from that virtual filesystem, so the
// compiled path reads each embedded blob and writes it into the run's
// normal workdir.

import fs from "node:fs/promises";
import path from "node:path";

export type EmbeddedFile = {
  name: string;
  arrayBuffer: () => Promise<ArrayBuffer>;
};

type BunEmbeddedApi = {
  embeddedFiles?: readonly EmbeddedFile[];
};

function embeddedFilesFromRuntime(): readonly EmbeddedFile[] {
  const bun = (globalThis as unknown as { Bun?: BunEmbeddedApi }).Bun;
  return bun?.embeddedFiles || [];
}

export async function stageSkillCatalog(
  source: string,
  destination: string,
  embeddedFiles: readonly EmbeddedFile[] = embeddedFilesFromRuntime(),
): Promise<number> {
  if (!source.includes("/$bunfs/")) {
    await fs.mkdir(destination, { recursive: true });
    await fs.cp(source, destination, { recursive: true });
    return countFiles(source);
  }

  const files = embeddedFiles.filter((file) => file.name.startsWith("skills/"));
  if (!files.some((file) => file.name === "skills/boop/SKILL.md")) {
    throw new Error("embedded skill catalog is missing skills/boop/SKILL.md");
  }

  await fs.rm(destination, { recursive: true, force: true });
  await fs.mkdir(destination, { recursive: true });
  for (const file of files) {
    const relative = file.name.slice("skills/".length);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`invalid embedded skill path: ${file.name}`);
    }
    const target = path.join(destination, relative);
    const resolvedTarget = path.resolve(target);
    const resolvedDestination = path.resolve(destination);
    if (
      resolvedTarget !== resolvedDestination &&
      !resolvedTarget.startsWith(`${resolvedDestination}${path.sep}`)
    ) {
      throw new Error(`embedded skill path escapes destination: ${file.name}`);
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, Buffer.from(await file.arrayBuffer()));
  }
  return files.length;
}

async function countFiles(root: string): Promise<number> {
  let count = 0;
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) count += await countFiles(path.join(root, entry.name));
    else count += 1;
  }
  return count;
}

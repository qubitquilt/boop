import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { stageSkillCatalog } from "./skill-assets.ts";

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "boop-skill-assets-"));
}

test("source mode copies the skill catalog", async () => {
  const root = await tempDir();
  const source = path.join(root, "source");
  const destination = path.join(root, "destination");
  await fs.mkdir(path.join(source, "boop"), { recursive: true });
  await fs.writeFile(path.join(source, "boop", "SKILL.md"), "# skill\n");

  const count = await stageSkillCatalog(source, destination);

  assert.equal(count, 1);
  assert.equal(
    await fs.readFile(path.join(destination, "boop", "SKILL.md"), "utf8"),
    "# skill\n",
  );
  await fs.rm(root, { recursive: true, force: true });
});

test("compiled mode writes embedded blobs into the workdir", async () => {
  const root = await tempDir();
  const destination = path.join(root, "destination");
  const files = [
    {
      name: "skills/boop/SKILL.md",
      arrayBuffer: async () => new TextEncoder().encode("# embedded\n").buffer,
    },
    {
      name: "skills/boop/agents.yaml",
      arrayBuffer: async () => new TextEncoder().encode("experts: {}\n").buffer,
    },
  ];

  const count = await stageSkillCatalog(
    "/$bunfs/root/skills",
    destination,
    files,
  );

  assert.equal(count, 2);
  assert.equal(
    await fs.readFile(path.join(destination, "boop", "SKILL.md"), "utf8"),
    "# embedded\n",
  );
  assert.equal(
    await fs.readFile(path.join(destination, "boop", "agents.yaml"), "utf8"),
    "experts: {}\n",
  );
  await fs.rm(root, { recursive: true, force: true });
});

test("compiled mode fails when the main skill is absent", async () => {
  const root = await tempDir();
  await assert.rejects(
    stageSkillCatalog("/$bunfs/root/skills", path.join(root, "destination"), []),
    /missing skills\/boop\/SKILL\.md/,
  );
  await fs.rm(root, { recursive: true, force: true });
});

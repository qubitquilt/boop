// Tests for the BOOP-PR-META grounding narrative module.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  readNarrative,
  writeNarrative,
  renderNarrativeBlock,
  NARRATIVE_FILENAME,
} from "./pr_narrative.ts";

async function tmpMeta(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "boop-narrative-"));
}

const SHA_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

test("writeNarrative + readNarrative round-trip (frontmatter + body)", async () => {
  const meta = await tmpMeta();
  await writeNarrative(meta, {
    text: "## Intent\nShip it.",
    authoredAgainstSha: SHA_A,
    classification: { type: "feature", confidence: "high" },
    reviewId: "run-1",
  });
  const stored = await readNarrative(meta);
  assert.ok(stored);
  assert.equal(stored.authoredAgainstSha, SHA_A);
  assert.equal(stored.text, "## Intent\nShip it.");
  assert.equal(stored.classification?.type, "feature");
  assert.equal(stored.reviewId, "run-1");
  await fs.rm(meta, { recursive: true, force: true });
});

test("readNarrative: null on missing dir / missing file / corrupt frontmatter / empty body", async () => {
  assert.equal(await readNarrative(undefined), null);
  assert.equal(await readNarrative("/tmp/boop-narrative-does-not-exist"), null);

  const meta = await tmpMeta();
  assert.equal(await readNarrative(meta), null, "no file yet");

  await fs.writeFile(path.join(meta, NARRATIVE_FILENAME), "no frontmatter at all");
  assert.equal(await readNarrative(meta), null, "frontmatter-less body is treated as absent");

  await fs.writeFile(
    path.join(meta, NARRATIVE_FILENAME),
    "---\nnot-json\n---\nbody",
  );
  assert.equal(await readNarrative(meta), null, "unparseable frontmatter is treated as absent");

  await fs.writeFile(
    path.join(meta, NARRATIVE_FILENAME),
    `---\n${JSON.stringify({ authoredAgainstSha: SHA_A })}\n---\n\n   \n`,
  );
  assert.equal(await readNarrative(meta), null, "empty body is treated as absent");
  await fs.rm(meta, { recursive: true, force: true });
});

test("writeNarrative is atomic: no temp residue after rename", async () => {
  const meta = await tmpMeta();
  await writeNarrative(meta, { text: "x", authoredAgainstSha: SHA_A });
  const entries = await fs.readdir(meta);
  assert.deepEqual(entries, [NARRATIVE_FILENAME]);
  await fs.rm(meta, { recursive: true, force: true });
});

test("writeNarrative overwrites in place (amend path)", async () => {
  const meta = await tmpMeta();
  await writeNarrative(meta, { text: "v1", authoredAgainstSha: SHA_A });
  await writeNarrative(meta, { text: "v2", authoredAgainstSha: SHA_B });
  const stored = await readNarrative(meta);
  assert.equal(stored?.text, "v2");
  assert.equal(stored?.authoredAgainstSha, SHA_B);
  await fs.rm(meta, { recursive: true, force: true });
});

test("renderNarrativeBlock: empty string without a narrative, sha prefix with one", () => {
  assert.equal(renderNarrativeBlock(null), "");
  assert.equal(renderNarrativeBlock(undefined), "");
  const block = renderNarrativeBlock({
    text: "## Intent",
    authoredAgainstSha: SHA_A,
  });
  assert.ok(block.includes(SHA_A.slice(0, 12)));
  assert.ok(block.includes("## Intent"));
});

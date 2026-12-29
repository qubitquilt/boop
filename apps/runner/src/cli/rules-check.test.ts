import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { checkFileRule } from "./rules-check.ts";

test("checkFileRule resolves matching rule file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "boop-rules-"));
  try {
    fs.writeFileSync(
      path.join(dir, "typescript.md"),
      "---\nlanguage: typescript\nglobs: *.ts\n---\n# TS\n",
    );
    const hit = await checkFileRule(dir, "src/app.ts");
    assert.equal(hit.rule, "typescript.md");
    assert.equal(hit.language, "typescript");

    const miss = await checkFileRule(dir, "README.md");
    assert.equal(miss.rule, "(none)");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

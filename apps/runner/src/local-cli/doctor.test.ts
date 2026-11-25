import assert from "node:assert/strict";
import test from "node:test";

import { runDoctor } from "./doctor.ts";

test("doctor reports a missing skill catalog instead of throwing", async () => {
  const checks = await runDoctor({
    skillSource: "/definitely/missing/skills",
    env: {},
    includeExternal: false,
  });
  const skill = checks.find((check) => check.name === "skill mount (SKILL.md)");
  assert.equal(skill?.ok, false);
  assert.match(skill?.detail || "", /missing/);
});

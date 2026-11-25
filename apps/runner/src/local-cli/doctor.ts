// Local CLI environment checks.
//
// `doctor` tells an operator exactly which prerequisite is missing.
// `self-check` is the CI/build smoke: it proves that the skill catalog
// and OpenTUI's native library are present without requiring GitHub
// authentication or an OpenRouter key.

import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { stageSkillCatalog } from "./skill-assets.ts";

const execFile = promisify(execFileCb);

export type DoctorCheck = {
  name: string;
  ok: boolean;
  detail: string;
  required: boolean;
};

async function commandCheck(
  name: string,
  command: string,
  args: string[],
): Promise<DoctorCheck> {
  try {
    const { stdout, stderr } = await execFile(command, args, {
      maxBuffer: 1 << 20,
    });
    const text = `${stdout}${stderr}`.trim().split("\n")[0] || "available";
    return { name, ok: true, detail: text, required: true };
  } catch (err) {
    return {
      name,
      ok: false,
      detail:
        err instanceof Error
          ? err.message.split("\n")[0] || "command failed"
          : String(err),
      required: true,
    };
  }
}

async function fileCheck(
  name: string,
  file: string,
  required: boolean,
): Promise<DoctorCheck> {
  try {
    await fs.access(file);
    return { name, ok: true, detail: file, required };
  } catch {
    return { name, ok: false, detail: `missing: ${file}`, required };
  }
}

export async function runDoctor(options: {
  skillSource: string;
  env: NodeJS.ProcessEnv;
  includeExternal: boolean;
}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [
    await fileCheck(
      "skill mount (SKILL.md)",
      path.join(options.skillSource, "boop", "SKILL.md"),
      true,
    ),
    await fileCheck(
      "agents.yaml",
      path.join(options.skillSource, "boop", "agents.yaml"),
      false,
    ),
  ];

  if (options.skillSource.includes("/$bunfs/")) {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), "boop-review-doctor-"));
    try {
      const count = await stageSkillCatalog(options.skillSource, temp);
      await fs.access(path.join(temp, "boop", "SKILL.md"));
      checks.push({
        name: "embedded skill staging",
        ok: true,
        detail: `${count} files staged`,
        required: true,
      });
    } catch (err) {
      checks.push({
        name: "embedded skill staging",
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
        required: true,
      });
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  }

  try {
    const { resolveRenderLib } = await import("@opentui/core");
    resolveRenderLib();
    checks.push({
      name: "OpenTUI native renderer",
      ok: true,
      detail: "available",
      required: true,
    });
  } catch (err) {
    checks.push({
      name: "OpenTUI native renderer",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      required: true,
    });
  }

  if (options.includeExternal) {
    checks.push(await commandCheck("GitHub CLI auth", "gh", ["auth", "status"]));
    checks.push(await commandCheck("git", "git", ["--version"]));
    checks.push({
      name: "OPENROUTER_API_KEY",
      ok: !!options.env.OPENROUTER_API_KEY,
      detail: options.env.OPENROUTER_API_KEY ? "set" : "not set",
      required: true,
    });
  }

  return checks;
}

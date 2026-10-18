import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applyAdversary,
  defaultAdversaryPass,
  detectAiGenerated,
} from "./adversary.ts";
import type { Ctx, Deps, Finding } from "../types.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

function ctx(over: Partial<Ctx> = {}): Ctx {
  return {
    prOwner: "acme",
    prRepo: "boop",
    prNumber: 7,
    prHeadSha: SHA,
    prBaseRef: "main",
    reviewNumber: 1,
    repoDir: "/work/repo",
    prTitle: "fix the parser",
    ...over,
  } as unknown as Ctx;
}

function finding(over: Partial<Finding> = {}): Finding {
  return {
    id: "B-1",
    expert: "correctness",
    severity: "blocking",
    title: "nil return",
    body: "returns nil on the error path",
    path: "src/a.ts",
    line: 10,
    ...over,
  };
}

function deps(over: {
  answers?: Record<string, unknown>;
  throws?: boolean;
  logOutput?: string;
  env?: Record<string, string>;
} = {}): Deps {
  return {
    log: () => {},
    errlog: () => {},
    env: { OPENROUTER_API_KEY: "sk-test", ...over.env },
    fetch: (async () => {
      throw new Error("network must not be used: the decide seam answers");
    }) as never,
    decide: async () => {
      if (over.throws) throw new Error("503 upstream");
      return {
        answers: over.answers ?? {},
        model: "typesafe/jev-1.13",
        usage: { input_tokens: 10, output_tokens: 2, cost: 0.0001 },
      };
    },
    execFile: async (_cmd: string, args: string[]) => {
      if (args[0] === "log") return { stdout: over.logOutput ?? "human commit\n" };
      throw new Error("exit 1");
    },
    fs: {
      readFile: async () => {
        throw new Error("ENOENT");
      },
      writeFile: async () => {},
      unlink: async () => {},
      rm: async () => {},
      mkdir: async () => {},
    },
    paths: { repoDir: "/work/repo", configSrc: "", netrc: "", gitconfig: "" },
    decideLensTelemetry: [],
  } as unknown as Deps;
}

function dropAnswers(noul = 0.95): Record<string, unknown> {
  return {
    w_0: { type: "noul", noul },
    a_0: { type: "choice", choice: "drop", confidence: 0.9 },
  };
}

test("detectAiGenerated reads co-author trailers and body markers", async () => {
  assert.equal(
    await detectAiGenerated(ctx(), deps({ logOutput: "Co-authored-by: Claude <noreply@anthropic.com>\n" })),
    true,
  );
  assert.equal(await detectAiGenerated(ctx(), deps()), false);
  assert.equal(
    await detectAiGenerated(ctx({ prBody: "🤖 Generated with [Claude Code]" }), deps()),
    true,
  );
});

test("a disabled pass keeps every finding and reports ran=false", async () => {
  const result = await defaultAdversaryPass(
    [finding()],
    ctx(),
    deps({ env: { BOOP_ADVERSARY_ENABLED: "0" }, answers: dropAnswers() }),
  );
  assert.equal(result.ran, false);
  assert.equal(result.verdicts[0]?.action, "keep");
});

test("a failed decision call fails open", async () => {
  const result = await defaultAdversaryPass([finding()], ctx(), deps({ throws: true }));
  assert.equal(result.ran, false);
  assert.equal(result.verdicts[0]?.action, "keep");
});

test("a challenged finding is dropped with a recorded reason", async () => {
  const result = await defaultAdversaryPass([finding()], ctx(), deps({ answers: dropAnswers() }));
  assert.equal(result.ran, true);
  assert.equal(result.verdicts[0]?.action, "drop");
  const applied = applyAdversary([finding()], result);
  assert.equal(applied.kept.length, 0);
  assert.equal(applied.rejected.length, 1);
  assert.equal(applied.rejected[0]?.reject_stage, "adversary.rejected");
  assert.match(applied.rejected[0]?.adversaryReason ?? "", /adversary: drop p\(wrong\)=0\.95/);
});

test("a finding the evidence does not prove wrong is kept", async () => {
  const result = await defaultAdversaryPass(
    [finding()],
    ctx(),
    deps({ answers: dropAnswers(0.4) }),
  );
  assert.equal(result.verdicts[0]?.action, "keep");
  assert.equal(applyAdversary([finding()], result).kept.length, 1);
});

test("an AI-generated PR lowers the drop bar", async () => {
  // 0.6 clears the AI threshold (0.55) but not the normal one (0.7).
  const answers = dropAnswers(0.6);
  const normal = await defaultAdversaryPass([finding()], ctx(), deps({ answers }));
  assert.equal(normal.verdicts[0]?.action, "keep");

  const ai = await defaultAdversaryPass(
    [finding()],
    ctx(),
    deps({ answers, logOutput: "Co-authored-by: Cursor <cursoragent@cursor.com>\n" }),
  );
  assert.equal(ai.aiGenerated, true);
  assert.ok(ai.skepticism < normal.skepticism);
  assert.equal(ai.verdicts[0]?.action, "drop");
});

test("a downgrade drops exactly one severity step and never promotes", async () => {
  const answers = {
    w_0: { type: "noul", noul: 0.95 },
    a_0: { type: "choice", choice: "downgrade" },
    s_0: { type: "choice", choice: "blocking" }, // a promotion attempt is ignored
  };
  const result = await defaultAdversaryPass([finding()], ctx(), deps({ answers }));
  assert.equal(result.verdicts[0]?.action, "downgrade");
  assert.equal(result.verdicts[0]?.severity, "follow-up");
  const applied = applyAdversary([finding()], result);
  assert.equal(applied.downgraded, 1);
  assert.equal(applied.kept[0]?.severity, "follow-up");
  assert.equal(applied.kept[0]?.adversaryVerdict, "downgraded");
  assert.match(applied.kept[0]?.body ?? "", /blocking → follow-up/);
});

test("the pass asks all reasoning questions before any action", async () => {
  let keys: string[] = [];
  const d = deps({ answers: {} });
  const original = d.decide!;
  (d as { decide: unknown }).decide = async (req: { questions: Record<string, unknown> }) => {
    keys = Object.keys(req.questions);
    return original(req as never, { env: {} });
  };
  await defaultAdversaryPass([finding({ id: "A" }), finding({ id: "B" })], ctx(), d);
  assert.deepEqual(keys, ["w_0", "w_1", "a_0", "a_1", "s_0", "s_1"]);
});

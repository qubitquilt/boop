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
      if (args[0] === "grep") throw Object.assign(new Error("exit 1"), { code: 1 });
      throw new Error("exit 1");
    },
    fs: {
      readFile: async () => "const x = 1;\n",
      writeFile: async () => {},
      unlink: async () => {},
      rm: async () => {},
      mkdir: async () => {},
    },
    paths: { repoDir: "/work/repo", configSrc: "", netrc: "", gitconfig: "" },
    decideLensTelemetry: [],
  } as unknown as Deps;
}

// The adversary speaks the validator's verdict vocabulary:
// confirmed = keep, rejected = drop, revised = downgrade.
function answers(
  wrong = 0.95,
  verdict: "confirmed" | "rejected" | "revised" = "rejected",
  index = 0,
): Record<string, unknown> {
  return {
    [`wrong_${index}`]: { type: "noul", noul: wrong },
    [`verdict_${index}`]: { type: "choice", choice: verdict, confidence: 0.9 },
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
  for (const value of ["0", "false"]) {
    const result = await defaultAdversaryPass(
      [finding()],
      ctx(),
      deps({ env: { BOOP_ADVERSARY_ENABLED: value }, answers: answers() }),
    );
    assert.equal(result.ran, false, `BOOP_ADVERSARY_ENABLED=${value}`);
    assert.equal(result.verdicts[0]?.action, "keep");
    assert.equal(result.dropThreshold, 0.7);
  }
});

test("a failed decision call fails open", async () => {
  const result = await defaultAdversaryPass([finding()], ctx(), deps({ throws: true }));
  assert.equal(result.ran, false);
  assert.equal(result.verdicts[0]?.action, "keep");
});

test("a response with no usable challenge answers is not reported as a completed pass", async () => {
  const result = await defaultAdversaryPass([finding()], ctx(), deps({ answers: {} }));
  assert.equal(result.ran, false);
  assert.equal(result.verdicts[0]?.action, "keep");
});

test("a challenged finding is dropped with a recorded reason", async () => {
  const result = await defaultAdversaryPass([finding()], ctx(), deps({ answers: answers() }));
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
    deps({ answers: answers(0.4, "rejected") }),
  );
  assert.equal(result.verdicts[0]?.action, "keep");
  assert.equal(applyAdversary([finding()], result).kept.length, 1);
});

test("a finding with no evidence pack is never acted on", async () => {
  // No path means no ground truth. The `wrong_` answer alone cannot
  // delete a finding: B1's guard requires the pack.
  const result = await defaultAdversaryPass(
    [finding({ path: undefined, line: undefined })],
    ctx(),
    deps({ answers: answers(0.99, "rejected") }),
  );
  assert.equal(result.verdicts[0]?.action, "keep");
  assert.match(result.verdicts[0]?.reason ?? "", /no ground truth/);
});

test("an AI-generated PR lowers the drop floor", async () => {
  // 0.6 clears the AI floor (0.55) but not the normal one (0.7).
  const payload = answers(0.6, "rejected");
  const normal = await defaultAdversaryPass([finding()], ctx(), deps({ answers: payload }));
  assert.equal(normal.verdicts[0]?.action, "keep");

  const ai = await defaultAdversaryPass(
    [finding()],
    ctx(),
    deps({ answers: payload, logOutput: "Co-authored-by: Cursor <cursoragent@cursor.com>\n" }),
  );
  assert.equal(ai.aiGenerated, true);
  assert.ok(ai.dropThreshold < normal.dropThreshold);
  assert.equal(ai.verdicts[0]?.action, "drop");
});

test("a revised verdict downgrades exactly one severity step", async () => {
  const result = await defaultAdversaryPass(
    [finding()],
    ctx(),
    deps({ answers: answers(0.95, "revised") }),
  );
  assert.equal(result.verdicts[0]?.action, "downgrade");
  assert.equal(result.verdicts[0]?.severity, "follow-up");
  const applied = applyAdversary([finding()], result);
  assert.equal(applied.downgraded, 1);
  assert.equal(applied.kept[0]?.severity, "follow-up");
  assert.equal(applied.kept[0]?.adversaryVerdict, "downgraded");
  assert.match(applied.kept[0]?.body ?? "", /blocking → follow-up/);
});

test("a confirmed verdict keeps the finding", async () => {
  const result = await defaultAdversaryPass(
    [finding()],
    ctx(),
    deps({ answers: answers(0.99, "confirmed") }),
  );
  assert.equal(result.verdicts[0]?.action, "keep");
});

test("the pass asks all reasoning questions before any verdict", async () => {
  let keys: string[] = [];
  const d = deps({ answers: {} });
  const original = d.decide!;
  (d as { decide: unknown }).decide = async (req: { questions: Record<string, unknown> }) => {
    keys = Object.keys(req.questions);
    return (original as (...args: never[]) => Promise<unknown>)(req as never);
  };
  await defaultAdversaryPass([finding({ id: "A" }), finding({ id: "B" })], ctx(), d);
  assert.deepEqual(keys, ["wrong_0", "wrong_1", "verdict_0", "verdict_1"]);
});

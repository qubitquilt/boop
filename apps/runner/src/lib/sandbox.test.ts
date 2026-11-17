// BOOP-568: the sandbox's blind spot.
//
// The runner has to say what it cannot do. Under gVisor a nested
// container does not work, so a tenant's docker-based test cannot
// run, and a silent failure there reads as a defect in the change.

import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  detectSandboxRuntime,
  readProcVersion,
  sandboxTestPathWarning,
  testStepsNeedingContainerRuntime,
} from "./sandbox.ts";
import { EMPTY_MANIFEST, type SetupManifest } from "./setup.ts";

function manifestWithTests(runs: string[]): SetupManifest {
  return {
    ...EMPTY_MANIFEST,
    test: runs.map((run, index) => ({ name: `test-${index + 1}`, run })),
  };
}

describe("detectSandboxRuntime", () => {
  it("reads gvisor out of the kernel version", () => {
    const runtime = detectSandboxRuntime(() => "Linux version 6.1.0 (gvisor) #1 SMP");
    assert.equal(runtime, "gvisor");
  });

  it("reads runsc as gvisor", () => {
    const runtime = detectSandboxRuntime(() => "Linux version 5.15.0 (runsc) #1");
    assert.equal(runtime, "gvisor");
  });

  it("reads a plain kernel as other", () => {
    const runtime = detectSandboxRuntime(() => "Linux version 6.16.3 (fedora) #1");
    assert.equal(runtime, "other");
  });

  it("does not guess when the file is unreadable", () => {
    const runtime = detectSandboxRuntime(() => undefined);
    assert.equal(runtime, "other");
  });
});

describe("readProcVersion", () => {
  it("reads the file it is given", () => {
    const path = join(tmpdir(), `boop-sandbox-${process.pid}.txt`);
    writeFileSync(path, "Linux version 6.1.0 (gvisor) #1 SMP");
    try {
      assert.equal(readProcVersion(path), "Linux version 6.1.0 (gvisor) #1 SMP");
    } finally {
      unlinkSync(path);
    }
  });

  it("does not throw when the path cannot be read", () => {
    assert.equal(readProcVersion("/boop/no/such/file"), undefined);
  });
});

describe("testStepsNeedingContainerRuntime", () => {
  it("names the steps that need a container runtime", () => {
    const steps = testStepsNeedingContainerRuntime(
      manifestWithTests(["pnpm test", "docker run --rm alpine echo hi"]),
    );
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.name, "test-2");
  });

  it("leaves an ordinary test list alone", () => {
    const steps = testStepsNeedingContainerRuntime(manifestWithTests(["pnpm test", "go test ./..."]));
    assert.equal(steps.length, 0);
  });
});

describe("sandboxTestPathWarning", () => {
  it("says nothing outside gvisor", () => {
    const warning = sandboxTestPathWarning("other", manifestWithTests(["docker run alpine"]));
    assert.equal(warning, "");
  });

  it("says nothing when no test needs a container runtime", () => {
    const warning = sandboxTestPathWarning("gvisor", manifestWithTests(["pnpm test"]));
    assert.equal(warning, "");
  });

  it("names the step that cannot run under gvisor", () => {
    const warning = sandboxTestPathWarning("gvisor", manifestWithTests(["pnpm test", "podman run alpine"]));
    assert.match(warning, /gVisor/);
    assert.match(warning, /test-2/);
    assert.match(warning, /environment limitation/);
  });

  it("says nothing without a manifest", () => {
    assert.equal(sandboxTestPathWarning("gvisor", undefined), "");
  });
});

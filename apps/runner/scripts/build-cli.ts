// Build the unified standalone `boop` CLI binary.
//
// Entrypoint: apps/runner/src/cli/index.ts
// Output:     apps/runner/bin/boop (override via --outfile <path>)
// Optional:   --target <bun-target> (e.g. bun-linux-x64, bun-darwin-arm64)
//
// Bundles Bun runtime, OpenTUI's native library, the OpenCode PTY binary,
// and the skill catalog so `boop` runs standalone outside this checkout.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const [bunMajor = 0, bunMinor = 0] = Bun.version.split(".").map((part) => Number.parseInt(part, 10));
if (bunMajor < 1 || (bunMajor === 1 && bunMinor < 4)) {
  throw new Error(`building boop CLI requires Bun 1.4 or newer; found ${Bun.version}`);
}

const args = process.argv.slice(2);
let outfileArg: string | null = null;
let targetArg: string | null = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--outfile" && args[i + 1]) {
    outfileArg = args[++i]!;
  } else if (args[i] === "--target" && args[i + 1]) {
    targetArg = args[++i]!;
  }
}

const root = path.resolve(here, "..");
const outfile = outfileArg ? path.resolve(outfileArg) : path.join(root, "bin", "boop");
const skills = path.resolve(root, "../k8s/base/runner-config/skills");
const claudeStub = path.join(here, "claude-agent-sdk-local-stub.ts");
const effectWsStub = path.join(here, "effect-node-ws-local-stub.ts");

function ptyPackage(): {
  name: string;
  dir: string;
  binary: string;
  version: string;
} {
  const arch = process.arch === "arm64" || process.arch === "x64" ? process.arch : "";
  const libc =
    process.platform === "linux"
      ? process.report.getReport().header.glibcVersionRuntime
        ? "gnu"
        : "musl"
      : "";
  const suffix = [process.platform, arch, libc].filter(Boolean).join("-");
  const name = `@opencode/pty-${suffix}`;
  const dir = path.join(root, "node_modules", name);
  const version = String(
    JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")).version,
  );
  return {
    name,
    dir,
    binary: process.platform === "win32" ? "opencode-pty.exe" : "opencode-pty",
    version,
  };
}

const pty = ptyPackage();
const boopVersion = process.env.BOOP_VERSION;

const result = await Bun.build({
  ...(boopVersion
    ? { define: { "process.env.BOOP_VERSION": JSON.stringify(boopVersion) } }
    : {}),
  entrypoints: [path.join(root, "src", "cli", "index.ts")],
  compile: {
    outfile,
    ...(targetArg ? { target: targetArg as Bun.Build.CompileTarget } : {}),
    assets: [skills, pty.dir],
  },
  plugins: [
    {
      name: "boop-cli-stubs",
      setup(build) {
        build.onResolve(
          { filter: /^@anthropic-ai\/claude-agent-sdk$/ },
          () => ({ path: claudeStub }),
        );
        build.onResolve(
          { filter: /^@effect\/platform-node-shared\/NodeWS$/ },
          () => ({ path: effectWsStub }),
        );
        build.onResolve({ filter: /^\.\/NodeWS\.js$/ }, (a) => {
          if (a.importer.includes("platform-node-shared")) {
            return { path: effectWsStub };
          }
          return undefined;
        });
        build.onLoad(
          { filter: /@opencode[\\/]pty[\\/]index\.js$/ },
          () => ({
            loader: "js",
            contents: `
              import fs from "node:fs";
              import os from "node:os";
              import path from "node:path";
              const assetName = ${JSON.stringify(path.basename(pty.name))};
              const binaryName = ${JSON.stringify(pty.binary)};
              const candidates = [
                path.join(import.meta.dir, assetName, "bin", binaryName),
                path.join(import.meta.dir, "@opencode", assetName, "bin", binaryName),
                path.join(import.meta.dir, "node_modules", "@opencode", assetName, "bin", binaryName),
              ];
              const source = candidates.find((candidate) => fs.existsSync(candidate));
              if (!source) throw new Error("embedded OpenCode PTY binary not found");
              const uid = typeof process.getuid === "function" ? process.getuid() : "user";
              const targetDir = path.join(os.tmpdir(), "boop-review-" + uid);
              const target = path.join(targetDir, binaryName + "-" + ${JSON.stringify(pty.version)});
              fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
              const targetStat = fs.statSync(targetDir);
              if (typeof process.getuid === "function" && targetStat.uid !== process.getuid()) {
                throw new Error("refusing to use an OpenTUI PTY directory owned by another user");
              }
              fs.chmodSync(targetDir, 0o700);
              if (!fs.existsSync(target)) {
                fs.writeFileSync(target, fs.readFileSync(source));
                if (process.platform !== "win32") fs.chmodSync(target, 0o755);
              }
              export const binaryPath = target;
            `,
          }),
        );
      },
    },
  ],
});

if (!result.success || result.outputs.length === 0) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

console.log(`built ${outfile}`);

import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// #372 F1: the receiver address is read in two module systems.
//
//	apps/web-admin/next.config.mjs  → the browser's /api/* rewrites
//	apps/web-admin/src/lib/admin-api.ts → server-component fetches
//
// Server components cannot ride the rewrites, so the two cannot
// share a constant at runtime: next.config.mjs is plain JS read by
// the Next CLI, admin-api.ts is TS in the app bundle. A comment held
// them together and it did not hold — next.config.mjs defaulted to
// http://boop-receiver:8080 while admin-api.ts defaulted to
// http://localhost:8080, the Deployment set neither, and every
// server-rendered admin page died with `fetch failed`.
//
// So pin the literals. A test that reads both files is the honest
// guard: it fails the moment someone edits one default without the
// other, which is the exact failure mode this PR fixes.
//
// It reads source as text rather than importing admin-api.ts
// because that module imports next/headers, which does not resolve
// outside a Next build.

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(here, rel), "utf8");

/** Pull `process.env.<KEY> ?? "<default>"` out of a source file. */
function readFallback(src: string): { key: string; fallback: string } {
  const m = src.match(/process\.env\.(BOOP_[A-Z_]+)\s*\?\?\s*["'`]([^"'`]+)["'`]/);
  if (!m?.[1] || !m[2]) {
    throw new Error(
      "no `process.env.BOOP_* ?? \"...\"` receiver fallback found — " +
        "if the expression was restructured, update this test deliberately",
    );
  }
  return { key: m[1], fallback: m[2] };
}

test("next.config.mjs and admin-api.ts agree on the receiver env key", () => {
  expect(readFallback(read("../../next.config.mjs")).key).toBe(
    readFallback(read("./admin-api.ts")).key,
  );
});

test("next.config.mjs and admin-api.ts agree on the receiver default", () => {
  expect(readFallback(read("../../next.config.mjs")).fallback).toBe(
    readFallback(read("./admin-api.ts")).fallback,
  );
});
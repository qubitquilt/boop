// #1121: direct unit tests for the DI slots in slots.ts.
//
// The load-bearing invariants were previously pinned only through
// the index.test.ts run() path (makeDeps seeds the slots, the
// handshake populates the Octokit slot, ensureStatusComment
// caches the created comment id in the StatusCommentSlot). These
// tests pin the same contract at the unit level so a slots
// regression fails here first:
//
// - OctokitSlot starts empty and not ready; set() populates it
//   (the handshake stage's mint) and set(null) clears it.
// - StatusCommentSlot is seeded from ctx.statusCommentId at
//   construction; the constructor's `initialValue || null` folds
//   a 0 initial to null. That is a pin against a `||` -> `??`
//   mutation: via loadConfig a 0 cannot reach the slot, because
//   config's parsePositiveInt returns null for values < 1. The
//   plain setters store what they are given, and applyTo treats
//   any falsy value as empty.
// - Production reads StatusCommentSlot through the `value` view
//   (index.ts makeDeps double-casts the slot to `{ value }` for
//   ensureStatusComment, which mutates `value` directly) plus
//   applyTo. get()/set() have no production caller today; they
//   are a bridge view of the same backing field. The dual-view
//   sync tests below pin that current surface as-is — if the
//   bridge is retired, its assertions retire with it — while
//   the value -> applyTo path production depends on stays
//   pinned either way.
// - applyTo(ctx) returns ctx itself (same reference) while the
//   slot is empty, and a copy carrying the live id once it is
//   populated — without mutating the caller's ctx.
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { test } from "node:test";
import assert from "node:assert/strict";

import type { Ctx, OctokitLike } from "../types.ts";
import { OctokitSlot, StatusCommentSlot } from "./slots.ts";

function stubOctokitLike(marker: string): OctokitLike {
  return { marker } as unknown as OctokitLike;
}

function makeCtx(overrides: Partial<Ctx> = {}): Ctx {
  return { statusCommentId: null, prTitle: "demo", ...overrides } as unknown as Ctx;
}

// --- OctokitSlot ---------------------------------------------------------

test("OctokitSlot starts empty and not ready", () => {
  const slot = new OctokitSlot();
  assert.equal(slot.get(), null);
  assert.equal(slot.isReady(), false);
});

test("OctokitSlot set() populates the slot and marks it ready", () => {
  const slot = new OctokitSlot();
  const octokit = stubOctokitLike("minted");
  slot.set(octokit);
  assert.equal(slot.get(), octokit);
  assert.equal(slot.isReady(), true);
});

test("OctokitSlot set(null) clears the slot back to not ready", () => {
  const slot = new OctokitSlot();
  slot.set(stubOctokitLike("minted"));
  slot.set(null);
  assert.equal(slot.get(), null);
  assert.equal(slot.isReady(), false);
});

test("OctokitSlot set() overwrites a previous value", () => {
  const slot = new OctokitSlot();
  const first = stubOctokitLike("first");
  const second = stubOctokitLike("second");
  slot.set(first);
  slot.set(second);
  assert.equal(slot.get(), second);
  assert.equal(slot.isReady(), true);
});

// --- StatusCommentSlot: construction and stored value --------------------

test("StatusCommentSlot defaults to a null id", () => {
  const slot = new StatusCommentSlot();
  assert.equal(slot.value, null);
  assert.equal(slot.get(), null);
});

test("StatusCommentSlot seeds from the constructor initial value", () => {
  // index.ts makeDeps seeds the slot from ctx.statusCommentId.
  const slot = new StatusCommentSlot(555);
  assert.equal(slot.value, 555);
  assert.equal(slot.get(), 555);
});

test("StatusCommentSlot constructor coerces 0 to null", () => {
  // A pin against a `||` -> `??` mutation of the constructor's
  // `initialValue || null`: `??` would store the 0 verbatim. Via
  // loadConfig a 0 cannot reach the constructor — config's
  // parsePositiveInt returns null for values < 1, so
  // ctx.statusCommentId is already null before makeDeps seeds
  // the slot. The assertion guards the constructor itself.
  const slot = new StatusCommentSlot(0);
  assert.equal(slot.value, null);
  assert.equal(slot.get(), null);
});

test("StatusCommentSlot value accessor and get()/set() stay in sync (bridge surface)", () => {
  // Production never calls StatusCommentSlot.get()/set(): it
  // reads through `value` (the makeDeps double-cast view that
  // ensureStatusComment mutates) and applyTo. get()/set() are a
  // bridge view of the same backing field, pinned here as the
  // current surface; the value -> applyTo assertions are the
  // production-dependent half and must survive any bridge
  // retirement.
  const slot = new StatusCommentSlot();
  slot.value = 7;
  assert.equal(slot.get(), 7);
  assert.equal(slot.applyTo(makeCtx()).statusCommentId, 7);
  slot.set(9);
  assert.equal(slot.value, 9);
  slot.value = null;
  assert.equal(slot.get(), null);
  slot.set(11);
  assert.equal(slot.value, 11);
  slot.set(null);
  assert.equal(slot.value, null);
});

// --- StatusCommentSlot: applyTo ------------------------------------------

test("applyTo returns ctx unchanged while the slot is empty", () => {
  const slot = new StatusCommentSlot();
  const ctx = makeCtx();
  assert.equal(slot.applyTo(ctx), ctx);
});

test("applyTo returns a copy carrying the live id once populated", () => {
  const slot = new StatusCommentSlot(42);
  const ctx = makeCtx();
  const applied = slot.applyTo(ctx);
  assert.notEqual(applied, ctx);
  assert.equal(applied.statusCommentId, 42);
  // Other fields ride along, and the caller's ctx is not mutated.
  assert.equal(applied.prTitle, "demo");
  assert.equal(ctx.statusCommentId, null);
});

test("applyTo overrides a stale ctx id with the live slot value", () => {
  const slot = new StatusCommentSlot(100);
  const ctx = makeCtx({ statusCommentId: 7 });
  assert.equal(slot.applyTo(ctx).statusCommentId, 100);
  assert.equal(ctx.statusCommentId, 7);
});

test("applyTo sees an id cached in the slot after construction", () => {
  // Pins the cache-then-read shape only: a slot seeded from a
  // ctx with no comment reads empty, a caller caches an id into
  // it (production's ensureStatusComment assigns `value`
  // directly; this test does not exercise postStatus or
  // ensureStatusComment), and later applyTo(ctx) calls carry
  // that cached id instead of the ctx's null.
  const slot = new StatusCommentSlot(makeCtx().statusCommentId);
  const ctx = makeCtx();
  assert.equal(slot.applyTo(ctx), ctx);
  slot.value = 123;
  const applied = slot.applyTo(ctx);
  assert.notEqual(applied, ctx);
  assert.equal(applied.statusCommentId, 123);
});

test("applyTo tracks later updates and clearing", () => {
  const slot = new StatusCommentSlot(1);
  const ctx = makeCtx();
  assert.equal(slot.applyTo(ctx).statusCommentId, 1);
  slot.set(2);
  assert.equal(slot.applyTo(ctx).statusCommentId, 2);
  slot.set(null);
  assert.equal(slot.applyTo(ctx), ctx);
});

test("applyTo treats a stored 0 as empty", () => {
  // The plain setters do not coerce (only the constructor does),
  // but applyTo's truthiness check folds a stored 0 back to the
  // unchanged-ctx path.
  const slot = new StatusCommentSlot(5);
  slot.set(0);
  assert.equal(slot.value, 0);
  const ctx = makeCtx();
  assert.equal(slot.applyTo(ctx), ctx);
});

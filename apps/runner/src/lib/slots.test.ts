// #1121: direct unit tests for the DI slots in slots.ts.
//
// The load-bearing invariants were previously pinned only through
// the index.test.ts run() path (makeDeps seeds the slots, the
// handshake populates the Octokit slot, the first postStatus
// lazy-creates the status comment and caches its id). These tests
// pin the same contract at the unit level so a slots regression
// fails here first:
//
// - OctokitSlot starts empty and not ready; set() populates it
//   (the handshake stage's mint) and set(null) clears it.
// - StatusCommentSlot is seeded from ctx.statusCommentId at
//   construction; 0 coerces to null there (the receiver's
//   no-comment-yet shape), while the plain setters store what
//   they are given and applyTo treats any falsy value as empty.
// - The value accessor and get()/set() are two views of one
//   backing field, so helpers mutating `value` directly stay
//   in sync with readers calling get().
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

function fakeOctokit(marker: string): OctokitLike {
  return { marker } as unknown as OctokitLike;
}

function makeCtx(statusCommentId: number | null): Ctx {
  return { statusCommentId, prTitle: "demo" } as unknown as Ctx;
}

// --- OctokitSlot ---------------------------------------------------------

test("OctokitSlot starts empty and not ready", () => {
  const slot = new OctokitSlot();
  assert.equal(slot.get(), null);
  assert.equal(slot.isReady(), false);
});

test("OctokitSlot set() populates the slot and marks it ready", () => {
  const slot = new OctokitSlot();
  const octokit = fakeOctokit("minted");
  slot.set(octokit);
  assert.equal(slot.get(), octokit);
  assert.equal(slot.isReady(), true);
});

test("OctokitSlot set(null) clears the slot back to not ready", () => {
  const slot = new OctokitSlot();
  slot.set(fakeOctokit("minted"));
  slot.set(null);
  assert.equal(slot.get(), null);
  assert.equal(slot.isReady(), false);
});

test("OctokitSlot set() overwrites a previous value", () => {
  const slot = new OctokitSlot();
  const first = fakeOctokit("first");
  const second = fakeOctokit("second");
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
  // The receiver passes 0 for "no comment yet"; the constructor's
  // `initialValue || null` folds it to the empty shape.
  const slot = new StatusCommentSlot(0);
  assert.equal(slot.value, null);
  assert.equal(slot.get(), null);
});

test("StatusCommentSlot value accessor and get()/set() stay in sync", () => {
  const slot = new StatusCommentSlot();
  slot.value = 7;
  assert.equal(slot.get(), 7);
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
  const ctx = makeCtx(null);
  assert.equal(slot.applyTo(ctx), ctx);
});

test("applyTo returns a copy carrying the live id once populated", () => {
  const slot = new StatusCommentSlot(42);
  const ctx = makeCtx(null);
  const applied = slot.applyTo(ctx);
  assert.notEqual(applied, ctx);
  assert.equal(applied.statusCommentId, 42);
  // Other fields ride along, and the caller's ctx is not mutated.
  assert.equal(applied.prTitle, "demo");
  assert.equal(ctx.statusCommentId, null);
});

test("applyTo overrides a stale ctx id with the live slot value", () => {
  const slot = new StatusCommentSlot(100);
  const ctx = makeCtx(7);
  assert.equal(slot.applyTo(ctx).statusCommentId, 100);
  assert.equal(ctx.statusCommentId, 7);
});

test("applyTo sees the id cached by the first postStatus (lazy create)", () => {
  // The invariant index.ts relies on: ctx starts with no comment,
  // the first postStatus creates it and caches the id in the slot,
  // and every later applyTo(ctx) targets that same comment.
  const slot = new StatusCommentSlot(makeCtx(null).statusCommentId);
  const ctx = makeCtx(null);
  assert.equal(slot.applyTo(ctx), ctx);
  slot.set(123);
  const applied = slot.applyTo(ctx);
  assert.notEqual(applied, ctx);
  assert.equal(applied.statusCommentId, 123);
});

test("applyTo tracks later updates and clearing", () => {
  const slot = new StatusCommentSlot(1);
  const ctx = makeCtx(null);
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
  const ctx = makeCtx(null);
  assert.equal(slot.applyTo(ctx), ctx);
});

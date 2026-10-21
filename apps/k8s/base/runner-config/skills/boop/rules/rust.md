---
language: rust
globs: "*.rs"
---

# Rust Rules

Defect classes specific to Rust. The language-agnostic skills already
cover naming, complexity, and error handling; these are the ones the
borrow checker accepts and a reader has to catch.

## Checklist

- **An `unwrap` on a value the caller can influence.** `unwrap` on a
  `Result` or `Option` turns a recoverable failure into a panic; a
  panic in a request handler takes the task down.
- **`expect` with a message that names the wrong invariant.** The
  message is what a reader trusts; a stale one hides the real cause.
- **A `lock().unwrap()` held across an `.await`.** The guard is not
  `Send`, so the future does not compile; a `std::sync::Mutex` held
  across an await also blocks the executor thread.
- **A `&mut` reference that outlives the borrow it depends on.** The
  code compiles only because the borrow checker could not see the
  escape; the value is read after the owner moved.
- **A `clone()` that hides a borrow conflict.** The clone keeps the
  code compiling and copies a value the author meant to share.
- **A `Box<dyn Trait>` that is never used as a trait object.** The
  indirection costs an allocation and buys nothing.
- **An `unsafe` block with no stated invariant.** The comment does
  not say what makes the access sound, so a future edit cannot tell
  whether it still is.
- **A `Send`/`Sync` bound asserted by hand.** The manual `unsafe
  impl` is a claim the compiler stopped checking.
- **A `Result` discarded with `let _ =`.** The error is dropped at
  the call site.

## Non-issues

- "The `unwrap` is on a value the function just constructed and
  checked. Not flagging."
- "The lock guard is dropped before the await. Not flagging."
- "The `unsafe` block documents the invariant it relies on. Not
  flagging."

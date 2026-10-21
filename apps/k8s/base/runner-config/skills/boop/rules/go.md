---
language: go
globs: "*.go"
---

# Go Rules

Defect classes specific to Go. The language-agnostic skills already
cover naming, complexity, and error handling; these are the ones the
compiler accepts and a reader has to catch.

## Checklist

- **A deferred call in a loop.** The defer runs at function exit, not
  at the end of the iteration, so every iteration holds its resource
  until the function returns.
- **`err` checked, then overwritten.** A second assignment to `err`
  before the first is read — the first failure is lost.
- **A `nil` interface holding a typed nil pointer.** The interface is
  not `nil`, so `if err != nil` fires on a success path.
- **A goroutine with no lifecycle.** Started with `go`, never joined,
  and writing to a variable the function then returns.
- **A channel that is closed twice, or closed by the receiver.**
  Closing a channel twice panics; a send on a closed channel panics.
- **A `context` that is never cancelled.** The function takes a
  `ctx` and returns without `defer cancel()`, so the caller's
  deadline and the resources it holds outlive the call.
- **A slice appended to while another goroutine reads it.** The
  backing array is reallocated mid-read.
- **A `map` written concurrently.** Concurrent map access is a fatal
  runtime error, not a recoverable panic.
- **`err` returned from a function whose signature has no error
  result.** The failure is dropped at the boundary.

## Non-issues

- "The defer is outside the loop, so it runs once per function. Not
  flagging."
- "The goroutine is joined before the function returns. Not flagging."
- "The context is cancelled by the caller who created it. Not
  flagging."

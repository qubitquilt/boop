---
language: javascript
globs: "*.js,*.jsx,*.mjs,*.cjs"
---

# JavaScript Rules

Defect classes specific to plain JavaScript. The language-agnostic
skills already cover naming, complexity, and error handling; these are
the ones a JavaScript reader sees and a type-checker would not.

## Checklist

- **A value read before it is set.** `let` bindings and object
  properties read on one path and assigned on another — the read
  returns `undefined` on the path that skipped the assignment.
- **A property that is sometimes a function and sometimes not.** The
  call site does `obj.handler()` on a path where `obj.handler` was set
  to a plain value.
- **Falsy checks that swallow a valid value.** `if (!count)` treats
  `0` and `""` as absent; the branch that meant "no value" also
  swallows a legitimate zero.
- **`==` where `===` was meant.** `==` coerces across types, so
  `"" == 0` is true.
- **Mutation of an array while iterating it.** `forEach` with a
  `splice` inside, or a `for...of` over an array the loop body
  removes from — the iteration skips the next element.
- **`this` in a callback.** An arrow function passed where a method
  was expected, or a method detached from its object.
- **A default parameter that shadows an outer binding.** The default
  expression reads a variable the function was about to shadow.
- **A `delete` on a property other code iterates.** The iteration
  order shifts mid-loop.

## Non-issues

- "The falsy check is on a string the caller already validated as
  non-empty. Not flagging."
- "The array is not mutated inside its own iteration. Not flagging."
- "The callback is an arrow that does not need `this`. Not flagging."

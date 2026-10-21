---
language: python
globs: "*.py"
---

# Python Rules

Defect classes specific to Python. The language-agnostic skills
already cover naming, complexity, and error handling; these are the
ones Python's dynamic typing lets through.

## Checklist

- **A mutable default argument.** `def f(items=[])` keeps one list
  across every call, so the second call sees the first call's
  leftovers.
- **A late-bound closure in a loop.** A function defined in a loop
  body captures the loop variable by reference, so every closure sees
  the final value.
- **A bare `except`.** `except:` swallows `KeyboardInterrupt` and
  `SystemExit` along with the error it meant to catch.
- **A shadowed import.** A local variable named like a module the
  function also uses.
- **`is` on a literal.** `x is "value"` compares identity, not
  equality; two equal strings may be different objects.
- **A class attribute mutated through an instance.** Assigning to
  `self.items` when `items` is defined on the class shadows the class
  attribute for that instance only, and the two lists diverge.
- **A generator consumed twice.** The second iteration is empty, not
  an error.
- **An exception raised inside an `except` block.** The new
  exception chains the first one, and the handler for the first
  never runs.
- **A file opened without a context manager.** The handle closes on
  garbage collection, not at the end of the block.

## Non-issues

- "The default argument is an immutable value. Not flagging."
- "The closure captures a parameter, not the loop variable. Not
  flagging."
- "The `except` names the specific exception it handles. Not
  flagging."

---
name: factory-closure-capture
description: Audits factories, builders, and closures for captured values silently shadowing forwarded arguments.
effort: 2
bucket: pattern
question_kind: interface
version: "1.0"
---

# Factory & Closure Capture

Factories and closures capture state in silence. When a caller passes
a value the factory already has, the passed value is dropped and the
caller never knows. Both halves "look right" on their own — the bug
only shows when you trace both sides at once.

## Checklist

Audit every factory, builder, or closure in the diff:

- **Forwarded kwarg vs captured closure.** The factory accepts the
  value but a captured outer variable wins in silence
  (`kwargs.get("max_depth", outer_max_depth)`). Blocking when the
  forward is load-bearing; Follow-up for defaultable knobs.
- **Parameter shadowed by closure.** A method lists a parameter; the
  body reads a same-named closure variable instead. Trace each
  parameter through the body — is it consulted on every path?
- **Builder that ignores a field.** A builder/dataclass accepts a
  field, stores it, never propagates it to the built object. The
  caller's value reaches the constructor and dies there.
- **Capture across rebind.** A nested function captures `x` by
  reference; the outer code rebinds `x` afterwards. The closure sees
  the new value; the docstring reflects the old.

Tiering: captured-constant default the caller cannot meaningfully
override → Optional with a note. Caller expects the forwarded value to
take effect → Follow-up. Forwarded value contradicts the captured
default silently → Blocking.

## Non-issues

- "Traced each parameter through `<factory>` — no shadowing. Not
  flagging."

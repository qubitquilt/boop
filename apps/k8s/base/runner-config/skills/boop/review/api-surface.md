---
name: api-surface
description: Reviews the naming, shape, and surface-area choices of new or changed APIs from the consumer's point of view.
effort: 2
bucket: pattern
question_kind: interface
version: "1.0"
---

# API Surface

Review the API surface the diff exposes — exports, endpoints, function
signatures, config keys — from the consumer's point of view.

## Checklist

- **Naming.** Does the name tell the caller what it does and returns
  without reading the implementation?
- **Shape.** Parameter order, options objects vs positional args,
  return shapes — would a consumer trip on any of them? Are boolean
  flags self-explanatory at the call site?
- **Surface area.** Is anything exported that could stay internal?
  Wider surface is harder to change later.
- **Consistency.** Does the new API match the conventions of the
  surrounding module (naming, error style, sync/async)?
- **Evolvability.** Adding the next obvious capability — is that a
  small change to this surface, or a breaking one?

## Non-issues

- "The new export mirrors the adjacent module's conventions. Not
  flagging."

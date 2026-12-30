---
name: scenario-walk
description: Walks one realistic end-to-end scenario through the changed code — inputs, trace, output, failure modes — to find the bug the narrow checks collectively miss.
effort: 3
bucket: correctness
risk_tags: security
question_kind: behavior
version: "1.0"
---

# Scenario Walk

Walk the changed code the way a curious engineer debugging a ticket
would. Other skills apply one filter each; this one applies none. The
goal is the one break in the chain that per-concern checks miss.

## Checklist

1. **Identify the output.** Before reading code, answer: what does this
   change produce? A rendered artifact → walk the visual output. A
   persisted record or API response → walk the data shape. A state
   change → walk the user flow. A pipeline → trace one realistic input
   end to end. If you cannot identify the output, say so and fall back
   to a careful data-flow trace.
2. **Trace one realistic scenario.** Pick the scenario the ticket
   describes (or the most likely production one). Inputs: realistic
   values, ticket-mentioned edge cases, domain size limits. Follow each
   input through each function in order. At each step, what does the
   code produce, and does it match what the user will see?
3. **Check failure modes at each step.** What does each step look like
   when its preconditions are violated? Are those preconditions checked?
4. **For bug-fix PRs: run the bug-report scenario.** Does the changed
   code actually exercise the reported path, or only the new code
   shape?

Report findings as behavior: "when input is X, the output Y happens
because Z." Surface the trace, not the rule it violates.

## Non-issues

- "Walked end-to-end input `<realistic case>`. Output matches the
  spec. Not flagging."
- "Traced the cache key on `<lookup>`. Derived field is in the key. No
  silent staleness. Not flagging."

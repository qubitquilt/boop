# Replay sample (#1004)

A fixed recording of a narrate call and a tool invocation, in the #1003
ledger/artifact shape, plus the posted output the recording produced.
The sample exists so a pure-stage change can be replayed and compared
without provider traffic: the recording is the input, the posted digest
is the evidence.

## What is here

```
pure-stage-sample/
  model-calls.jsonl       one #1003 model-call ledger row
  tool-calls.jsonl        one #1003 tool-call ledger row
  artifacts/
    narrate-1-prompt.json    the recorded request
    narrate-1-response.json  the recorded response
    tool-1.json              the recorded run_command output
  expected.json           the request, the posted shape, and their digests
```

`expected.json`'s `posted` block is the narrate parser's own output —
`summary`, `confidence`, and `inline_comments` — derived from the
recorded response. `posted_sha256` is
`sha256(canonicalJson(posted))`. The ledger digests are the SHA-256 of
the artifact bytes; the tool row's `args_sha256` is the SHA-256 of
`canonicalJson(args)`, the same rule #1003's runner writes.

## Verification

```sh
cd apps/runner
bun run replay:verify
```

The command loads the recording, replays the model request, re-parses
the response through the real narrate parser, and compares the posted
shape. A match prints `byte-identical posted output`; a difference names
the first differing field and exits non-zero. The test
`apps/runner/scripts/replay-verify.test.ts` runs both halves: the sample
matches, and a changed posted field is reported.

Recorded evidence at #1004:

```
[replay] model text:    09baf73af8a5fb0656e1675cc4329512d794508a27d31ea99544131bbde4c241
[replay] posted output: 611db6defa94958dde2666427988707c9aca3ee8efa70728d45b3ac18f979741
[replay] expected:      611db6defa94958dde2666427988707c9aca3ee8efa70728d45b3ac18f979741
[replay] unused rows:   0
[replay] byte-identical posted output
```

## What it does and does not prove

It proves the replay contract: a recorded request hash resolves to the
recorded response, the recorded response parses to the same posted
shape, and the recorded tool input resolves to the same output. It also
proves the comparison is sensitive: changing one posted field makes the
verifier report a difference. Unused recorded rows are reported but are
not a mismatch: this verifier checks the sample's scoped calls, and a
full-attempt recording may legitimately contain other stages' rows.

It is **not** a captured BOOP-384 corpus byte stream. This repository
holds no recording of a real corpus review, so the sample is a fixed,
synthetic recording with the same ledger and artifact shapes. A real
comparison is made by exporting a run's ledgers and artifacts into the
layout above (one directory per findings key) and running
`bun run bench --replay <root>` against the corpus checkout. The
recording must be complete: a miss fails the pull request rather than
falling back to a model or a shell.

## Failure behaviour

Replay fails closed. The replay runtime throws `ReplayMissError` when:

- no recorded model request matches the canonical request hash;
- a ledger row carries `request_missing` or `response_missing`;
- a tool row carries `missing_bytes`;
- an artifact body is absent; or
- an artifact body does not match the ledger digest.

The bench replay adapter refuses to write the findings file when the
report shows any miss. The Decisions API is not recorded by #1003; an
enabled decision call is a replay miss and fails closed. Preserve
`BOOP_DECISIONS_ENABLED=0` when the original attempt had decisions
disabled.

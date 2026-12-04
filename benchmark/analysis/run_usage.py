#!/usr/bin/env python3
"""Derive the run's own cost from its log, per pull request.

The bench adapter writes a cost accounting file per pull request
(`<pr-key>.usage.json` beside the findings directory): the model calls
and the tokens the run's own telemetry rows carry. That accounting is
the runner's own record, and it is the artifact the comparison quotes.

It is not the whole run. The accounting sums the lens rows, the decision
rows and five named orchestrator stage rows; two stages that make model
calls of their own — the adversary-traps pass and the STE polisher —
carry no row in that sum, so a review's recorded call count is lower
than the number of model calls the run actually made.

This script closes that gap from the run log, which records every model
call the run made: one `completion` line per call, carrying the step
count (the agent-loop steps of that call), the tokens and the cost. The
per-pull-request totals are the sum of those lines, and every line is
kept in the artifact, so the sum can be checked by hand.

It does NOT replace the runner's accounting: the two are reported side
by side, each named for what it is. A comparison that quotes one of
them alone hides the gap.

Usage:
  python3 benchmark/analysis/run_usage.py --run-log <log> \
      [--findings-dir <the run's findings>] \
      [--out run-usage.json] [--markdown run-usage.md]
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

FINDINGS_KEY_SUFFIX = ".json"


def parse_log(path: Path) -> dict[str, list[dict]]:
    """The model calls the run made, per pull request.

    The log's `completion` line is the run's own record of one model
    call: `stepCount` is the number of agent-loop steps that call made
    (the runner's definition of a model call), and the token counts are
    what the provider reported."""
    by_pr: dict[str, list[dict]] = {}
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if entry.get("msg") != "completion":
            continue
        pr = entry.get("pr")
        if not pr:
            continue
        by_pr.setdefault(pr, []).append(
            {
                "model": entry.get("model"),
                "step_count": entry.get("stepCount"),
                "input_tokens": entry.get("inputTokens"),
                "output_tokens": entry.get("outputTokens"),
                "duration_ms": entry.get("durationMs"),
                "cost_usd": entry.get("costUsd"),
            }
        )
    return by_pr


def pull_request_key(pr: str) -> tuple[str, str]:
    """The owner/repository and the pull request number of a log's pull
    request field (`owner/repo#17`)."""
    nwo, _, number = pr.rpartition("#")
    return nwo, number


def key_to_pr_key(findings_dir: Path | None) -> dict[tuple[str, str], str]:
    """The findings key of every pull request, from the findings
    directory's file names.

    The key is `<owner>_<repo>_<pr>-<head8>`; the owner and the
    repository are joined by an underscore, and the log's pull request
    field joins them by a slash."""
    mapping: dict[tuple[str, str], str] = {}
    if findings_dir is None or not findings_dir.is_dir():
        return mapping
    for path in sorted(findings_dir.glob("*.json")):
        stem = path.stem
        nwo, _, number = stem.rpartition("_")
        number = number.split("-", 1)[0]
        mapping[(nwo, number)] = stem
    return mapping


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-log", required=True, help="the run's log")
    parser.add_argument(
        "--findings-dir",
        default=None,
        help="the run's findings directory, so each pull request names its file",
    )
    parser.add_argument("--out", default=None, help="the run-usage JSON to write")
    parser.add_argument("--markdown", default=None, help="the run-usage markdown to write")
    args = parser.parse_args()

    calls = parse_log(Path(args.run_log))
    findings_dir = Path(args.findings_dir) if args.findings_dir else None
    keys = key_to_pr_key(findings_dir)

    rows: list[dict] = []
    for pr in sorted(calls):
        completions = calls[pr]
        nwo, number = pull_request_key(pr)
        pr_key = keys.get((nwo.replace("/", "_"), number), f"{pr}")
        model_calls = sum(
            entry["step_count"] for entry in completions
            if isinstance(entry["step_count"], int)
        )
        prompt_tokens = sum(
            entry["input_tokens"] for entry in completions
            if isinstance(entry["input_tokens"], int)
        )
        completion_tokens = sum(
            entry["output_tokens"] for entry in completions
            if isinstance(entry["output_tokens"], int)
        )
        cost_usd = sum(
            entry["cost_usd"] for entry in completions
            if isinstance(entry["cost_usd"], (int, float))
        )
        rows.append(
            {
                "pr": pr,
                "pr_key": pr_key,
                "model_calls": model_calls,
                "model_call_count": len(completions),
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": prompt_tokens + completion_tokens,
                "cost_usd": cost_usd,
                "completions": completions,
            }
        )

    payload = {
        "source": "the run log's completion records — one line per model call",
        "pull_requests": rows,
        "totals": {
            "pull_request_count": len(rows),
            "model_calls": sum(row["model_calls"] for row in rows),
            "prompt_tokens": sum(row["prompt_tokens"] for row in rows),
            "completion_tokens": sum(row["completion_tokens"] for row in rows),
            "total_tokens": sum(row["total_tokens"] for row in rows),
            "cost_usd": sum(row["cost_usd"] for row in rows),
        },
    }

    document = render(payload)
    print(document)
    if args.markdown:
        out_path = Path(args.markdown)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(document)
        print(f"wrote {out_path}")
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(payload, indent=2) + "\n")
        print(f"wrote {out_path}")
    return 0


def render(payload: dict) -> str:
    """The run's own cost, per pull request."""
    out: list[str] = []
    out.append("## The run's own cost, per pull request\n")
    out.append(
        "Read from the run log's `completion` records: one line per model "
        "call, with the step count (the agent-loop steps of that call) and "
        "the tokens the provider reported. The runner's own cost "
        "accounting file quotes a lower number, because it sums the lens, "
        "decision and named-stage telemetry rows and two stages that make "
        "model calls of their own carry no row in that sum.\n"
    )
    out.append("| Pull request | Model calls | Calls | Prompt tokens | Completion tokens | Total tokens |")
    out.append("| --- | ---: | ---: | ---: | ---: | ---: |")
    for row in payload["pull_requests"]:
        out.append(
            f"| {row['pr']} | {row['model_calls']} | {row['model_call_count']} | "
            f"{row['prompt_tokens']:,} | {row['completion_tokens']:,} | "
            f"{row['total_tokens']:,} |"
        )
    totals = payload["totals"]
    out.append(
        f"| **total** | **{totals['model_calls']}** | | "
        f"**{totals['prompt_tokens']:,}** | **{totals['completion_tokens']:,}** | "
        f"**{totals['total_tokens']:,}** |"
    )
    out.append("")
    count = totals["pull_request_count"]
    if count:
        out.append(
            f"Mean over the {count} pull request(s): "
            f"{totals['model_calls'] / count:.1f} model calls and "
            f"{totals['total_tokens'] / count:,.0f} tokens per review.\n"
        )
    return "\n".join(out)


if __name__ == "__main__":
    raise SystemExit(main())

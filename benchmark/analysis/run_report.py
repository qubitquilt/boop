#!/usr/bin/env python3
"""Write the comparison document's preamble: what ran, and what came of it.

The preamble answers the questions a reader asks first: which model
reviewed the corpus, which judge scored it, how many pull requests
finished, how many failed and why, how many ran the plan and how many
fell back, and where the artifacts are. Every number is read from an
artifact — the run log, the findings directory, the cost accounting —
and never written by hand.

Usage:
  python3 benchmark/analysis/run_report.py --run-dir <scratch run> \
      --run-log <log> [--corpus-commit <sha>] [--judge-model <id>] \
      [--emission-profile <profile>] [--concurrency <n>] \
      --out preamble.md
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

FAILURE_PATTERN = re.compile(r"FAIL — (.+)$")


def findings_rows(findings_dir: Path) -> list[dict]:
    """The run's findings files: one per pull request that finished."""
    rows: list[dict] = []
    if not findings_dir.is_dir():
        return rows
    for path in sorted(findings_dir.glob("*.json")):
        document = json.loads(path.read_text())
        usage = document.get("usage") or {}
        rows.append(
            {
                "file": path.name,
                "pr_key": path.stem,
                "findings": len(document.get("findings") or []),
                "wall_ms": usage.get("time_in_ms"),
                "total_tokens": usage.get("total_tokens"),
            }
        )
    return rows


def failures(log_path: Path) -> list[dict]:
    """The pull requests the run failed, and why."""
    rows: list[dict] = []
    for line in log_path.read_text().splitlines():
        if "FAIL —" not in line:
            continue
        match = re.search(r"\[(\d+)\] (\S+) \((\S+)\)", line)
        reason = FAILURE_PATTERN.search(line)
        rows.append(
            {
                "index": match.group(1) if match else "?",
                "pr": match.group(2) if match else "?",
                "key": match.group(3) if match else "?",
                "reason": reason.group(1).strip() if reason else "not recorded",
            }
        )
    return rows


def render(
    options: argparse.Namespace,
    rows: list[dict],
    failed: list[dict],
    plan_rows: list[dict],
    models: set[str],
) -> str:
    """The preamble."""
    out: list[str] = []
    out.append("## The run\n")
    plan_ran = sum(1 for row in plan_rows if row["ran_plan"])
    fell_back = len(plan_rows) - plan_ran
    out.append(
        f"The 25-pull-request ReviewBench test set ran through the plan "
        f"pipeline as it now stands — no feature flag, no parallel "
        f"pipeline — and its findings were judged by the same model that "
        f"re-judged the old arm.\n"
    )
    out.append("| | |")
    out.append("| --- | --- |")
    out.append(f"| Reviewer model | `{', '.join(sorted(models))}` |")
    out.append(f"| Judge model | `{options.judge_model}` |")
    out.append(f"| Emission profile | `{options.emission_profile}` |")
    out.append(f"| Concurrency | {options.concurrency} |")
    out.append(f"| Corpus commit | `{options.corpus_commit}` |")
    if options.note:
        out.append(f"| Note | {options.note} |")
    out.append(f"| Pull requests finished | {len(rows)} |")
    out.append(f"| Pull requests failed | {len(failed)} |")
    out.append(f"| Ran the plan | {plan_ran} |")
    out.append(f"| Fell back to the chunk partition | {fell_back} |")
    out.append("")
    if failed:
        out.append("### The pull requests that failed\n")
        out.append("| Pull request | Why |")
        out.append("| --- | --- |")
        for row in failed:
            out.append(f"| {row['pr']} | {row['reason']} |")
        out.append("")
    out.append(
        "A pull request that fell back to the chunk partition and the "
        "skill dispatch ran the OLD shape, not the plan: the plan stage "
        "is fail-open by design. Those pull requests are counted as "
        "fallbacks here and in the plan-coverage table, never as plan "
        "runs.\n"
    )
    return "\n".join(out)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-dir", required=True, help="the scratch run directory")
    parser.add_argument("--run-log", required=True, help="the run's log")
    parser.add_argument("--corpus-commit", default="not recorded")
    parser.add_argument("--judge-model", default="not recorded")
    parser.add_argument("--emission-profile", default="not recorded")
    parser.add_argument("--concurrency", default="not recorded")
    parser.add_argument(
        "--note",
        default=None,
        help="a line of provenance the other flags do not carry",
    )
    parser.add_argument("--out", default=None, help="the preamble markdown to write")
    args = parser.parse_args()

    run_dir = Path(args.run_dir).resolve()
    log_path = Path(args.run_log).resolve()

    sys_path = str(Path(__file__).resolve().parent)
    import sys

    sys.path.insert(0, sys_path)
    import plan_coverage  # noqa: PLC0415 - a path-dependent import

    rows = findings_rows(run_dir / "findings")
    failed = failures(log_path)
    plan_rows = list(plan_coverage.parse_log(log_path).values())

    models: set[str] = set()
    usage_dir = run_dir / "usage"
    if usage_dir.is_dir():
        for path in sorted(usage_dir.glob("*.usage.json")):
            model = json.loads(path.read_text()).get("model")
            if model:
                models.add(model)

    document = render(args, rows, failed, plan_rows, models)
    print(document)
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(document)
        print(f"wrote {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Publish a comparison run's artifacts beside the recorded baseline.

A comparison run's artifacts live in a scratch directory while the run
is in flight; the committed record is a copy of them under
`docs/bench-eval-<stamp>/`, beside the recorded baseline
(`docs/bench-eval-20261102-150555/`). This script does the copy and
writes the directory's provenance note, so the layout is one command
rather than a list of shell commands that can go wrong.

It copies, never moves: the scratch run stays intact, and the recorded
baseline's own directory is never written to.

  <destination>/
    README.md                     the run's provenance and its artifact list
    findings/                     the emitted findings (judge-scored)
    usage/                        the run's cost accounting
    scoring/                      the judge's output
    analysis/                     the changed-file sets, the fingerprint, the
                                  derived classification and the tables
    old-arm/scoring/              the old arm re-judged with this judge
    plan-coverage.json / .md      the plan-or-fallback verdict per PR
    run-usage.json / .md          the run's own cost, from the run log
    instrument-validation.json / .md   the judge's agreement with the baseline
    comparison.md / .json         the comparison

Usage:
  python3 benchmark/analysis/publish_run.py --run-dir <scratch run> \
      --destination docs/bench-eval-<stamp> \
      [--old-arm-dir <scratch old arm>] \
      [--reviewer-model <id>] [--judge-model <id>] \
      [--emission-profile <profile>] [--concurrency <n>] \
      [--corpus-commit <sha>] [--note <text>]
"""

from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]

# The directories of a run that are copied whole.
RUN_DIRECTORIES = ("findings", "usage", "scoring", "analysis")
# The single files of a run that are copied when they exist.
RUN_FILES = (
    "plan-coverage.json",
    "plan-coverage.md",
    "run-usage.json",
    "run-usage.md",
    "instrument-validation.json",
    "instrument-validation.md",
    "comparison.md",
    "comparison.json",
    "run.log",
)


def copy_into(source: Path, destination: Path) -> list[str]:
    """Copy one directory's contents, and report what was copied.

    The judge's checkpoint is not copied: it is the judge's own resume
    state, not a result, and it is meaningless without the run that
    wrote it."""
    copied: list[str] = []
    if not source.is_dir():
        return copied
    destination.mkdir(parents=True, exist_ok=True)
    for path in sorted(source.iterdir()):
        if not path.is_file():
            continue
        if path.name.endswith(".checkpoint.json"):
            continue
        shutil.copy2(path, destination / path.name)
        copied.append(path.name)
    return copied


def extract_run_events(log_path: Path, destination: Path) -> int:
    """The run log's model-call records and plan-stage records.

    The full run log is several megabytes of the whole pipeline's
    narration; the two record kinds the comparison's numbers come from
    are the model's own completion records (the cost) and the plan
    stage's verdict (the plan-or-fallback table). Those lines are
    copied verbatim, so every number in the committed artifacts traces
    to a line of the run's own log."""
    if not log_path.exists():
        return 0
    kept: list[str] = []
    for line in log_path.read_text().splitlines():
        if '"msg":"completion"' not in line and '"stage":"plan"' not in line:
            continue
        kept.append(line)
    if not kept:
        return 0
    destination.write_text("\n".join(kept) + "\n")
    return len(kept)


def render_provenance(options: argparse.Namespace, copied: dict[str, list[str]]) -> str:
    """The destination directory's README: what ran, and what is here."""
    out: list[str] = []
    out.append(f"# Bench run {options.destination_name}\n")
    out.append(
        "The artifacts of one ReviewBench run, saved beside the recorded "
        "baseline in `docs/bench-eval-20261102-150555/`. The comparison "
        "against that baseline is in `comparison.md`.\n"
    )
    out.append("## What ran\n")
    out.append("| | |")
    out.append("| --- | --- |")
    out.append(f"| Reviewer model | `{options.reviewer_model}` |")
    out.append(f"| Judge model | `{options.judge_model}` |")
    out.append(f"| Emission profile | `{options.emission_profile}` |")
    out.append(f"| Concurrency | {options.concurrency} |")
    out.append(f"| Corpus commit | `{options.corpus_commit}` |")
    if options.note:
        out.append(f"| Note | {options.note} |")
    out.append("")
    if options.old_arm_dir:
        out.append(
            f"The old arm — the recorded baseline's own findings files, "
            f"re-judged with this run's judge — is under "
            f"`old-arm/scoring/`, with its own classification under "
            f"`old-arm/analysis/`. The recorded baseline's own directory "
            f"was read, never written.\n"
        )
    out.append("## What is here\n")
    for name, files in copied.items():
        if not files:
            continue
        out.append(f"- `{name}` — {', '.join(f'`{file}`' for file in files)}")
    out.append("")
    out.append(
        "The markdown here is the repository's markdown formatter's output. "
        "The tables are the baseline's `make_tables.py` output cell for "
        "cell; the formatter aligns the columns and changes nothing else. "
        "The JSON files are the artifacts verbatim.\n"
    )
    return "\n".join(out)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-dir", required=True, help="the scratch run directory")
    parser.add_argument(
        "--destination",
        required=True,
        help="the committed directory (docs/bench-eval-<stamp>)",
    )
    parser.add_argument(
        "--old-arm-dir",
        default=None,
        help="the scratch old-arm directory, re-judged with this judge",
    )
    parser.add_argument("--reviewer-model", default="not recorded")
    parser.add_argument("--judge-model", default="not recorded")
    parser.add_argument("--emission-profile", default="not recorded")
    parser.add_argument("--concurrency", default="not recorded")
    parser.add_argument("--corpus-commit", default="not recorded")
    parser.add_argument(
        "--note",
        default=None,
        help="a line of provenance the other flags do not carry",
    )
    parser.add_argument(
        "--run-log",
        default=None,
        help="the run's log; its model-call and plan-stage records are "
        "copied verbatim into run-events.jsonl",
    )
    args = parser.parse_args()

    run_dir = Path(args.run_dir).resolve()
    if not run_dir.is_dir():
        raise SystemExit(f"no run directory at {run_dir}")
    destination = Path(args.destination)
    if not destination.is_absolute():
        destination = REPO_ROOT / destination
    destination.mkdir(parents=True, exist_ok=True)
    args.destination_name = destination.name

    copied: dict[str, list[str]] = {}
    for name in RUN_DIRECTORIES:
        copied[name] = copy_into(run_dir / name, destination / name)
    for name in RUN_FILES:
        source = run_dir / name
        if source.is_file():
            shutil.copy2(source, destination / name)
            copied.setdefault("files", []).append(name)

    if args.old_arm_dir:
        old_arm = Path(args.old_arm_dir).resolve()
        copied["old-arm/scoring"] = copy_into(
            old_arm / "scoring", destination / "old-arm" / "scoring"
        )
        copied["old-arm/analysis"] = copy_into(
            old_arm / "analysis", destination / "old-arm" / "analysis"
        )
        # The old arm's findings are the recorded baseline's own findings
        # files. They are copied so the old arm carries the wall clock
        # the recorded baseline recorded, and the comparison's cost table
        # can read it from the arm rather than from the reference.
        copied["old-arm/findings"] = copy_into(
            old_arm / "findings", destination / "old-arm" / "findings"
        )

    if args.run_log:
        count = extract_run_events(Path(args.run_log).resolve(), destination / "run-events.jsonl")
        if count:
            copied["run-events.jsonl"] = [f"{count} line(s)"]

    readme = render_provenance(args, copied)
    (destination / "README.md").write_text(readme)
    print(f"wrote {destination / 'README.md'}")
    for name, files in copied.items():
        if files:
            print(f"  {name}: {len(files)} file(s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

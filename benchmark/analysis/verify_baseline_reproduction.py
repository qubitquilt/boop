#!/usr/bin/env python3
"""Prove the recorded baseline's own analysis still reproduces.

The comparison in this ticket reuses the baseline's analysis scripts
rather than reimplementing them. Reuse is only safe if the baseline's
committed evidence still falls out of the scripts: a change to
classify.py or make_tables.py that silently altered the baseline's own
numbers would make every comparison a comparison of something else.

This script proves the reproduction:

  1. classify.py, run against the baseline's own artifacts into a
     TEMPORARY directory, writes miss-classification.json and
     coverage-map.json BYTE FOR BYTE identical to the committed ones
     (sha256, not a field-by-field comparison).
  2. make_tables.py, run the same way, renders tables whose content is
     identical to the tables committed in GOLDEN-MISS-ANALYSIS.md — the
     markdown is prettier-formatted, so the comparison is by table: the
     same header, the same body rows, in the same order, cell for cell.

Nothing is written into the baseline's directory: the reproduction runs
in a temporary directory, and the baseline's files are read only.

Usage:
  python3 benchmark/analysis/verify_baseline_reproduction.py \
      [--golden-dir <ReviewBench>/golden] [--baseline-dir <dir>]
"""

from __future__ import annotations

import argparse
import hashlib
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_BASELINE_DIR = REPO_ROOT / "docs" / "bench-eval-20261102-150555"


def sha256_of(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def normalize_row(row: str) -> tuple[str, ...]:
    """A table row's cells, whitespace-normalized.

    Prettier pads the cells of a committed markdown table; the content
    is what must match, so the padding is dropped on both sides."""
    stripped = row.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    return tuple(cell.strip() for cell in stripped.split("|"))


def is_separator_row(row: str) -> bool:
    return bool(re.fullmatch(r"\|[\s:\-|]+\|", row.strip()))


def parse_tables(text: str) -> list[list[tuple[str, ...]]]:
    """The markdown tables in a document, in order.

    A table is a header row, a separator row, and the body rows that
    follow. The separator row is dropped: it is formatting, not
    content."""
    tables: list[list[tuple[str, ...]]] = []
    lines = text.splitlines()
    index = 0
    while index < len(lines) - 1:
        line = lines[index]
        next_line = lines[index + 1]
        if line.strip().startswith("|") and is_separator_row(next_line):
            table = [normalize_row(line)]
            index += 2
            while index < len(lines) and lines[index].strip().startswith("|"):
                if not is_separator_row(lines[index]):
                    table.append(normalize_row(lines[index]))
                index += 1
            tables.append(table)
            continue
        index += 1
    return tables


def compare_tables(generated: str, committed: str) -> list[str]:
    """The differences between the generated tables and the committed
    ones. Empty means the reproduction holds."""
    generated_tables = parse_tables(generated)
    committed_tables = parse_tables(committed)
    failures: list[str] = []

    committed_by_header: dict[tuple[str, ...], list[list[tuple[str, ...]]]] = {}
    for table in committed_tables:
        committed_by_header.setdefault(table[0], []).append(table)

    used: dict[tuple[str, ...], int] = {}
    for table in generated_tables:
        header = table[0]
        candidates = committed_by_header.get(header, [])
        position = used.get(header, 0)
        if position >= len(candidates):
            failures.append(
                f"the generated table {header} has no counterpart in the "
                "committed markdown"
            )
            continue
        used[header] = position + 1
        counterpart = candidates[position]
        if counterpart != table:
            failures.append(
                f"the generated table {header} differs from the committed "
                f"one (generated {len(table)} row(s), committed "
                f"{len(counterpart)} row(s)); first difference: "
                f"{first_difference(table, counterpart)}"
            )
    return failures


def first_difference(
    generated: list[tuple[str, ...]], committed: list[tuple[str, ...]]
) -> str:
    for index, row in enumerate(generated):
        if index >= len(committed):
            return f"row {index} is missing from the committed table"
        if row != committed[index]:
            return f"row {index}: {row} != {committed[index]}"
    return f"the committed table has {len(committed) - len(generated)} extra row(s)"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--golden-dir",
        default=None,
        help="ReviewBench golden/ directory; the classification needs it",
    )
    parser.add_argument(
        "--baseline-dir",
        default=str(DEFAULT_BASELINE_DIR),
        help="the recorded baseline's directory",
    )
    args = parser.parse_args()

    baseline_dir = Path(args.baseline_dir).resolve()
    analysis_dir = baseline_dir / "analysis"
    committed_analysis = {
        name: analysis_dir / name
        for name in ("miss-classification.json", "coverage-map.json")
    }
    for name, path in committed_analysis.items():
        if not path.exists():
            raise SystemExit(f"no {path} — the baseline's derived evidence is missing")

    failures: list[str] = []

    with tempfile.TemporaryDirectory(prefix="baseline-reproduction-") as tmp:
        work = Path(tmp)
        shutil.copy(analysis_dir / "changed_files.json", work / "changed_files.json")

        classify = subprocess.run(
            [
                sys.executable,
                str(analysis_dir / "classify.py"),
                "--run-dir", str(baseline_dir),
                "--golden-dir", str(Path(args.golden_dir).resolve()),
                "--analysis-dir", str(work),
                "--fingerprint-file", str(analysis_dir / "run-fingerprint.json"),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if classify.returncode != 0:
            sys.stderr.write(classify.stdout)
            sys.stderr.write(classify.stderr)
            raise SystemExit(
                "classify.py refused the baseline's own artifacts — the "
                "committed evidence no longer reproduces"
            )

        for name, committed_path in committed_analysis.items():
            regenerated = work / name
            if not regenerated.exists():
                failures.append(f"classify.py did not write {name}")
                continue
            committed_hash = sha256_of(committed_path)
            regenerated_hash = sha256_of(regenerated)
            if committed_hash != regenerated_hash:
                failures.append(
                    f"{name} does not reproduce byte for byte: committed "
                    f"{committed_hash}, regenerated {regenerated_hash}"
                )
            else:
                print(f"OK  {name} reproduces byte for byte ({committed_hash[:16]}…)")

        tables = subprocess.run(
            [
                sys.executable,
                str(analysis_dir / "make_tables.py"),
                "--results-json", str(baseline_dir / "scoring" / "results.json"),
                "--analysis-dir", str(work),
                "--fingerprint-file", str(analysis_dir / "run-fingerprint.json"),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if tables.returncode != 0:
            sys.stderr.write(tables.stdout)
            sys.stderr.write(tables.stderr)
            raise SystemExit(
                "make_tables.py refused the baseline's own artifacts — the "
                "committed tables no longer reproduce"
            )
        committed_doc = (baseline_dir / "GOLDEN-MISS-ANALYSIS.md").read_text()
        table_failures = compare_tables(tables.stdout, committed_doc)
        if table_failures:
            failures.extend(table_failures)
        else:
            print(
                "OK  the tables reproduce: "
                f"{len(parse_tables(tables.stdout))} table(s) match the "
                "committed GOLDEN-MISS-ANALYSIS.md cell for cell"
            )

        # The totals line the renderer prints after the last table is a
        # paragraph, not a table row: it must be in the committed
        # document too.
        totals = [
            line.strip()
            for line in tables.stdout.splitlines()
            if line.strip().startswith("Total missed:")
        ]
        for line in totals:
            if line not in committed_doc:
                failures.append(
                    f"the rendered totals line {line!r} is not in the "
                    "committed document"
                )

    if failures:
        for failure in failures:
            print(f"FAIL {failure}", file=sys.stderr)
        print(f"{len(failures)} reproduction check(s) failed", file=sys.stderr)
        return 1
    print("the recorded baseline's analysis reproduces")
    return 0


if __name__ == "__main__":
    sys.exit(main())

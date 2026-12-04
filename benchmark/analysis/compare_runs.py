#!/usr/bin/env python3
"""Compare a bench run against the recorded baseline, and against the old
arm re-judged under the same judge.

The measurement this ticket owes is a comparison, not a number: the
coverage-miss class, the matching-miss class, the grounded recall, the
model calls per review and the tokens per review, each against the
recorded baseline in docs/bench-eval-20261102-150555.

WHAT THIS SCRIPT DOES, AND WHAT IT DOES NOT REIMPLEMENT

The classification and the tables are the baseline's own: this script
RUNS docs/bench-eval-20261102-150555/analysis/classify.py and
make_tables.py against the run under comparison, with that run's own
fingerprint, and reads the JSON they write. It does not reimplement the
classification, the a/b/c/d rules, the coverage map or the integrity
guard — those stay in one place, the baseline's analysis/ directory.

The arms compared here:

  recorded baseline   docs/bench-eval-20261102-150555 — the run that was
                      judged with openrouter/anthropic/claude-sonnet-5
                      and whose classification is the committed
                      GOLDEN-MISS-ANALYSIS.md
  old arm, re-judged  the SAME findings files as the recorded baseline,
                      judged again with the judge this comparison uses.
                      This is the A/B: two arms, one judge. Its numbers
                      are NOT the recorded baseline's numbers.
  new arm             the run under comparison (the plan pipeline)

A judge is the measuring instrument: two arms judged by different
models are not a comparison. The recorded baseline's numbers are
reported next to the A/B and labelled, never mixed into it.

EVERY NUMBER IS TRACED. The output names the artifact each number came
from, and a number that was NOT recorded says so and says why — the
baseline's run recorded wall time only, so its token and model-call
columns read "not recorded", with the artifact and the key that proves
it.

Usage:
  python3 benchmark/analysis/compare_runs.py --run-dir <new run> \
      --golden-dir <ReviewBench>/golden [--corpus-dir <ReviewBench>/corpus] \
      [--scratch <dir outside this repo>] \
      [--baseline-rerun-dir <old arm re-judged>] \
      [--baseline-dir docs/bench-eval-20261102-150555] \
      [--out <comparison.md>] [--json-out <comparison.json>]

The run directory layout the script expects:

  <run-dir>/scoring/results.json          the judge's output
  <run-dir>/scoring/results.details.json  the judge's per-finding detail
  <run-dir>/findings/*.json                the emitted findings
  <run-dir>/usage/*.usage.json             the run's cost accounting
  <run-dir>/analysis/                      changed_files.json, the
                                           fingerprint, the derived JSON

With --scratch and --corpus-dir, the script fetches the changed-file
sets itself (through the baseline's fetch_changed_files.py) when the
analysis directory has none.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_BASELINE_DIR = REPO_ROOT / "docs" / "bench-eval-20261102-150555"

# The class columns of a coverage-map row, in the order the baseline's
# table uses them. The names come from the baseline's
# derived_evidence.CLASS_TO_COVERAGE_COLUMN; this script reads the
# derived JSON, so it only needs the column names to read.
CLASS_COLUMNS = {
    "a": "miss_a_scope",
    "b": "miss_b_coverage",
    "c": "miss_c_matching",
    "d": "miss_d_on_file_other_issue",
}


def run_script(script: Path, args: list[str]) -> subprocess.CompletedProcess:
    """Run one of the baseline's analysis scripts as a process.

    The scripts are the baseline's, unmodified: a second run is analyzed
    by passing that run's own --run-dir, --analysis-dir and
    --fingerprint-file. The return code is the gate: a non-zero exit
    means the integrity checks refused the inputs, and nothing was
    written."""
    result = subprocess.run(
        [sys.executable, str(script), *args],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        sys.stderr.write(result.stdout)
        sys.stderr.write(result.stderr)
        raise SystemExit(
            f"{script.name} exited {result.returncode} — the integrity "
            "checks refused the inputs; nothing was written"
        )
    return result


class Arm:
    """One arm of the comparison: a run's artifacts and the derived
    evidence the baseline's scripts produced for it."""

    def __init__(self, run_dir: Path, analysis_dir: Path):
        self.run_dir = run_dir
        self.analysis_dir = analysis_dir
        self.results: dict = {}
        self.coverage_rows: list[dict] = []
        self.usage_files: list[dict] = []
        self.findings_usage: list[dict] = []

    @property
    def pr_keys(self) -> list[str]:
        return [row["pr_key"] for row in self.coverage_rows]

    def coverage_row(self, pr_key: str) -> dict | None:
        for row in self.coverage_rows:
            if row["pr_key"] == pr_key:
                return row
        return None

    def class_counts(self, pr_keys: set[str] | None = None) -> dict:
        """The a/b/c/d counts and the covered count over the given PRs."""
        rows = [
            row
            for row in self.coverage_rows
            if pr_keys is None or row["pr_key"] in pr_keys
        ]
        counts = {key: sum(row[column] for row in rows) for key, column in CLASS_COLUMNS.items()}
        counts["covered"] = sum(row["covered_golden_tp"] for row in rows)
        counts["golden_tp"] = sum(row["golden_tp"] for row in rows)
        counts["candidates"] = sum(row["candidates"] for row in rows)
        counts["matched_tp"] = sum(row["matched_tp"] for row in rows)
        counts["pr_count"] = len(rows)
        return counts


def load_json(path: Path) -> dict:
    if not path.exists():
        raise SystemExit(f"no {path}")
    return json.loads(path.read_text())


def read_findings_usage(findings_dir: Path) -> list[dict]:
    """The usage block of every findings file: the run's own cost
    numbers as the run recorded them (the baseline's files carry wall
    time only). The file's stem is its pull-request key, so a caller
    can restrict the rows to the pull requests under comparison."""
    rows: list[dict] = []
    if not findings_dir.exists():
        return rows
    for path in sorted(findings_dir.glob("*.json")):
        document = load_json(path)
        usage = document.get("usage") or {}
        rows.append({"file": path.name, "pr_key": path.stem, "usage": usage})
    return rows


def rows_for(rows: list[dict], pr_keys: set[str] | None) -> list[dict]:
    """The rows of the pull requests under comparison. None means every
    row."""
    if pr_keys is None:
        return rows
    return [row for row in rows if row.get("pr_key") in pr_keys]


def read_accounting(usage_dir: Path) -> list[dict]:
    """The run's cost accounting files: the model-call count and the
    tokens, one file per pull request."""
    rows: list[dict] = []
    if not usage_dir.exists():
        return rows
    for path in sorted(usage_dir.glob("*.usage.json")):
        row = load_json(path)
        row.setdefault("pr_key", path.name.removesuffix(".usage.json"))
        rows.append(row)
    return rows


def tokens_per_review(
    rows: list[dict], pr_keys: set[str] | None = None
) -> tuple[float | None, str]:
    """The mean total tokens per review, and where the number came from.

    A run whose files report no tokens reports None — never a zero. The
    baseline's files carry `usage.time_in_ms` only, so the baseline's
    token column is "not recorded", and the artifact that proves it is
    named."""
    rows = rows_for(rows, pr_keys)
    reported = [row["usage"].get("total_tokens") for row in rows]
    values = [value for value in reported if isinstance(value, (int, float))]
    if not values:
        sample = rows[0]["usage"] if rows else {}
        return None, (
            "not recorded — the findings files carry no total_tokens "
            f"(usage keys: {sorted(sample.keys()) or 'none'})"
        )
    return sum(values) / len(values), "the findings files' usage.total_tokens"


def model_calls_per_review(
    rows: list[dict], pr_keys: set[str] | None = None
) -> tuple[float | None, str]:
    """The mean model calls per review, and where the number came from."""
    rows = rows_for(rows, pr_keys)
    if not rows:
        return None, "not recorded — the run wrote no cost accounting"
    values = [
        row["model_calls"] for row in rows if isinstance(row.get("model_calls"), (int, float))
    ]
    if not values:
        return None, "not recorded — the cost accounting carries no model_calls"
    return sum(values) / len(values), "the run's cost accounting (model_calls)"


def wall_ms_per_review(
    rows: list[dict], pr_keys: set[str] | None = None
) -> tuple[float | None, str]:
    """The mean wall clock per review, in seconds, and where the number
    came from.

    The baseline recorded wall time and nothing else, so this is the one
    cost number the recorded baseline and the new run both carry. It is
    a wall clock, not a token count: the two runs did not use the same
    model, so it bounds the cost, it does not equal it."""
    rows = rows_for(rows, pr_keys)
    values = [
        row["usage"].get("time_in_ms")
        for row in rows
        if isinstance(row["usage"].get("time_in_ms"), (int, float))
    ]
    if not values:
        return None, "not recorded — the findings files carry no time_in_ms"
    return sum(values) / len(values) / 1000, "the findings files' usage.time_in_ms (in seconds)"


def micro_recall(results: dict) -> float | None:
    value = results.get("micro", {}).get("overall", {}).get("grounded_recall")
    return value if isinstance(value, (int, float)) else None


def recall_over(arm: "Arm", pr_keys: set[str] | None) -> float | None:
    """The grounded recall over the pull requests under comparison.

    It is derived from the coverage map (the covered golden TP entries
    over the golden TP entries), not from the run's own results.json:
    results.json's micro recall covers the WHOLE run, so it is only
    comparable when the arms cover the same pull requests. For the
    baseline's own run the two agree exactly (51/352).
    """
    counts = arm.class_counts(pr_keys)
    if not counts["golden_tp"]:
        return None
    return counts["covered"] / counts["golden_tp"]


def analyse_arm(
    arm: Arm,
    baseline_analysis: Path,
    golden_dir: Path,
    corpus_dir: Path | None,
    scratch: Path | None,
    run_id: str,
) -> Arm:
    """Run the baseline's own analysis against one arm.

    The order is the baseline's: the changed-file sets first (they decide
    every scope classification), then the fingerprint (it pins those
    sets), then the classification, then the tables."""
    analysis_dir = arm.analysis_dir
    analysis_dir.mkdir(parents=True, exist_ok=True)

    changed_path = analysis_dir / "changed_files.json"
    if not changed_path.exists():
        if corpus_dir is None or scratch is None:
            raise SystemExit(
                f"no {changed_path}\n"
                "  pass --corpus-dir and --scratch so the script can fetch "
                "the changed-file sets itself, or run the baseline's "
                "fetch_changed_files.py into the analysis directory first"
            )
        run_script(
            baseline_analysis / "fetch_changed_files.py",
            [
                "--corpus-dir", str(corpus_dir),
                "--scratch", str(scratch),
                "--run-dir", str(arm.run_dir),
                "--analysis-dir", str(analysis_dir),
            ],
        )

    fingerprint_path = analysis_dir / "run-fingerprint.json"
    build_script = REPO_ROOT / "benchmark" / "analysis" / "build_fingerprint.py"
    run_script(
        build_script,
        [
            "--run-dir", str(arm.run_dir),
            "--analysis-dir", str(analysis_dir),
            "--run-id", run_id,
            "--baseline-dir", str(baseline_analysis.parent),
        ],
    )

    run_script(
        baseline_analysis / "classify.py",
        [
            "--run-dir", str(arm.run_dir),
            "--golden-dir", str(golden_dir),
            "--analysis-dir", str(analysis_dir),
            "--fingerprint-file", str(fingerprint_path),
        ],
    )

    # The corpus-wide tables only: the per-PR tables need a human
    # same-issue call per class-c row, which is a judgment about a
    # specific run's rows, not a mechanical rendering.
    tables = run_script(
        baseline_analysis / "make_tables.py",
        [
            "--results-json", str(arm.run_dir / "scoring" / "results.json"),
            "--analysis-dir", str(analysis_dir),
            "--fingerprint-file", str(fingerprint_path),
            "--scope", "corpus",
        ],
    )
    (analysis_dir / "tables.md").write_text(tables.stdout)

    arm.results = load_json(arm.run_dir / "scoring" / "results.json")
    arm.coverage_rows = load_json(analysis_dir / "coverage-map.json")
    arm.findings_usage = read_findings_usage(arm.run_dir / "findings")
    arm.usage_files = read_accounting(arm.run_dir / "usage")
    return arm


def baseline_arm(baseline_dir: Path) -> Arm:
    """The recorded baseline: its committed classification, its committed
    scoring results, its committed findings files. Nothing here is
    re-derived — the numbers are the ones the baseline recorded."""
    arm = Arm(baseline_dir, baseline_dir / "analysis")
    arm.results = load_json(baseline_dir / "scoring" / "results.json")
    arm.coverage_rows = load_json(baseline_dir / "analysis" / "coverage-map.json")
    arm.findings_usage = read_findings_usage(baseline_dir / "findings")
    arm.usage_files = read_accounting(baseline_dir / "usage")
    return arm


def judge_name(results: dict) -> str:
    config = results.get("eval_config") or {}
    matcher = config.get("matcher_model")
    classifier = config.get("classifier_model")
    if matcher and classifier and matcher != classifier:
        return f"{matcher} (matcher) / {classifier} (classifier)"
    return matcher or classifier or "not recorded"


def comparison_rows(arms: dict[str, Arm], shared_prs: set[str] | None) -> list[dict]:
    """The metric rows: one row per metric, one column per arm."""
    metrics = [
        ("PRs", lambda arm, prs: arm.class_counts(prs)["pr_count"]),
        ("Golden TP entries", lambda arm, prs: arm.class_counts(prs)["golden_tp"]),
        ("Candidates emitted", lambda arm, prs: arm.class_counts(prs)["candidates"]),
        ("Grounded recall (micro, the compared PRs)", lambda arm, prs: recall_over(arm, prs)),
        ("Coverage misses (class b)", lambda arm, prs: arm.class_counts(prs)["b"]),
        ("Matching misses (class c)", lambda arm, prs: arm.class_counts(prs)["c"]),
        ("Scope misses (class a)", lambda arm, prs: arm.class_counts(prs)["a"]),
        ("On-file, other issue (class d)", lambda arm, prs: arm.class_counts(prs)["d"]),
    ]
    rows = []
    for label, getter in metrics:
        row: dict = {"metric": label}
        for name, arm in arms.items():
            row[name] = getter(arm, shared_prs)
        rows.append(row)
    return rows


def delta(new: float | int | None, old: float | int | None, digits: int = 3) -> str:
    """The difference between the new arm and the old arm under one
    judge. A number that was not recorded has no delta."""
    if new is None or old is None:
        return "n/a"
    difference = new - old
    if isinstance(new, float) or isinstance(old, float):
        return f"{difference:+,.{digits}f}"
    return f"{difference:+d}"


def render(arms: dict[str, Arm], rows: list[dict], shared_prs: set[str] | None,
           usage_rows: list[dict], sources: dict[str, dict],
           old_arm_name: str | None, new_arm_name: str) -> str:
    """The comparison document. Every cell names the artifact it came
    from, and an unrecorded number says so."""
    out: list[str] = []
    names = list(arms)
    columns = list(names)
    if old_arm_name and old_arm_name in arms:
        columns.append("delta (new arm − old arm, one judge)")

    out.append("# Coverage claim: the plan pipeline against the recorded baseline\n")
    out.append(
        "Every number below is read from an artifact and the artifact is "
        "named. A number that was not recorded reads \"not recorded\", "
        "never a zero and never an estimate.\n"
    )

    out.append("## The arms\n")
    out.append("| Arm | Judge | PRs | Artifacts |")
    out.append("| --- | --- | ---: | --- |")
    for name in names:
        arm = arms[name]
        out.append(
            f"| {name} | {judge_name(arm.results)} | {len(arm.coverage_rows)} | "
            f"`{arm.run_dir}` |"
        )
    out.append("")

    if shared_prs is not None:
        out.append(
            f"**The arms do not cover the same pull requests.** The metric "
            f"table below is over the {len(shared_prs)} pull request(s) "
            "they share; a corpus-wide total over different pull request "
            "sets is not a comparison, so none is printed.\n"
        )
    else:
        out.append(
            "The arms cover the same pull requests, so the corpus-wide "
            "totals are comparable.\n"
        )

    out.append("## The metrics\n")
    out.append("| Metric | " + " | ".join(columns) + " |")
    out.append("| --- | " + " | ".join("---:" for _ in columns) + " |")
    for row in rows:
        cells = []
        for name in names:
            value = row.get(name)
            if isinstance(value, float):
                cells.append(f"{value:.3f}")
            elif value is None:
                cells.append("n/a")
            else:
                cells.append(str(value))
        if old_arm_name and old_arm_name in arms:
            cells.append(delta(row.get(new_arm_name), row.get(old_arm_name)))
        out.append(f"| {row['metric']} | " + " | ".join(cells) + " |")
    out.append("")

    out.append("## The cost metrics\n")
    out.append("| Metric | " + " | ".join(columns) + " |")
    out.append("| --- | " + " | ".join("---:" for _ in columns) + " |")
    for metric, values, _sources_for_metric in usage_rows:
        cells = []
        for name in names:
            value = values.get(name)
            if value is None:
                cells.append("not recorded")
            else:
                cells.append(f"{value:,.1f}" if isinstance(value, float) else str(value))
        if old_arm_name and old_arm_name in arms:
            cells.append(delta(values.get(new_arm_name), values.get(old_arm_name), digits=1))
        out.append(f"| {metric} | " + " | ".join(cells) + " |")
    out.append("")
    for metric, _values, sources_for_metric in usage_rows:
        out.append(f"- **{metric}** — " + "; ".join(
            f"{name}: {sources_for_metric[name]}" for name in names
        ))
    out.append("")

    out.append("## Where each number came from\n")
    for name in names:
        arm = arms[name]
        out.append(f"- **{name}** — `{arm.run_dir}`")
        for key, value in sorted(sources.get(name, {}).items()):
            out.append(f"  - {key}: {value}")
    out.append("")
    return "\n".join(out)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-dir", required=True, help="the new run's artifacts")
    parser.add_argument("--golden-dir", required=True, help="ReviewBench golden/ directory")
    parser.add_argument(
        "--corpus-dir", default=None, help="ReviewBench corpus/ directory (for the changed-file sets)"
    )
    parser.add_argument(
        "--scratch", default=None, help="directory for the bare clone cache (outside this repo)"
    )
    parser.add_argument(
        "--baseline-rerun-dir",
        default=None,
        help="the OLD arm re-judged with the same judge as the new arm "
        "(the A/B); omit to compare against the recorded baseline only",
    )
    parser.add_argument(
        "--baseline-dir",
        default=str(DEFAULT_BASELINE_DIR),
        help="the recorded baseline's directory",
    )
    parser.add_argument("--out", default=None, help="the comparison markdown to write")
    parser.add_argument("--json-out", default=None, help="the comparison JSON to write")
    args = parser.parse_args()

    baseline_dir = Path(args.baseline_dir).resolve()
    baseline_analysis = baseline_dir / "analysis"
    golden_dir = Path(args.golden_dir).resolve()
    corpus_dir = Path(args.corpus_dir).resolve() if args.corpus_dir else None
    scratch = Path(args.scratch).resolve() if args.scratch else None

    new_run_dir = Path(args.run_dir).resolve()
    arms: dict[str, Arm] = {}

    baseline = baseline_arm(baseline_dir)
    arms["recorded baseline (judge: claude-sonnet-5)"] = baseline

    if args.baseline_rerun_dir:
        rerun_dir = Path(args.baseline_rerun_dir).resolve()
        rerun = analyse_arm(
            Arm(rerun_dir, rerun_dir / "analysis"),
            baseline_analysis,
            golden_dir,
            corpus_dir,
            scratch,
            run_id=rerun_dir.name,
        )
        arms["old arm, re-judged (same judge)"] = rerun

    new_arm = analyse_arm(
        Arm(new_run_dir, new_run_dir / "analysis"),
        baseline_analysis,
        golden_dir,
        corpus_dir,
        scratch,
        run_id=new_run_dir.name,
    )
    arms["new arm, plan pipeline (same judge)"] = new_arm

    # The PR sets decide whether a corpus-wide total is a comparison.
    pr_sets = {name: set(arm.pr_keys) for name, arm in arms.items()}
    shared: set[str] | None = set.intersection(*pr_sets.values())
    if shared is not None and shared != set.union(*pr_sets.values()):
        shared = shared
    else:
        shared = None

    rows = comparison_rows(arms, shared)
    usage_rows = []
    for metric, getter in (
        (
            "Model calls per review",
            lambda arm: model_calls_per_review(arm.usage_files, shared),
        ),
        (
            "Tokens per review (total)",
            lambda arm: tokens_per_review(arm.findings_usage, shared),
        ),
        (
            "Wall clock per review (s)",
            lambda arm: wall_ms_per_review(arm.findings_usage, shared),
        ),
    ):
        values = {}
        sources_for_metric = {}
        for name, arm in arms.items():
            value, source = getter(arm)
            values[name] = value
            sources_for_metric[name] = source
        usage_rows.append((metric, values, sources_for_metric))

    sources = {
        name: {
            "class counts": f"`{arm.analysis_dir}/coverage-map.json` (the baseline's classify.py output)",
            "grounded recall": (
                f"`{arm.analysis_dir}/coverage-map.json` — the covered golden "
                "TP entries over the golden TP entries, over the compared "
                "pull requests"
            ),
            "recorded micro recall (the whole run)": (
                f"`{arm.run_dir}/scoring/results.json` → "
                f"micro.overall.grounded_recall = {micro_recall(arm.results)}"
            ),
            "tables": f"`{arm.analysis_dir}/tables.md` (the baseline's make_tables.py output)",
        }
        for name, arm in arms.items()
    }

    old_arm_name = "old arm, re-judged (same judge)" if args.baseline_rerun_dir else None
    new_arm_name = "new arm, plan pipeline (same judge)"
    document = render(
        arms, rows, shared, usage_rows, sources, old_arm_name, new_arm_name
    )
    print(document)
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(document)
        print(f"wrote {out_path}")
    if args.json_out:
        payload = {
            "arms": {
                name: {
                    "run_dir": str(arm.run_dir),
                    "judge": judge_name(arm.results),
                    "pr_keys": arm.pr_keys,
                    "micro_grounded_recall": micro_recall(arm.results),
                    "grounded_recall_over_compared_prs": recall_over(arm, shared),
                    "class_counts": arm.class_counts(shared),
                    "class_counts_whole_run": arm.class_counts(),
                    "model_calls_per_review": model_calls_per_review(
                        arm.usage_files, shared
                    )[0],
                    "tokens_per_review": tokens_per_review(
                        arm.findings_usage, shared
                    )[0],
                    "wall_ms_per_review": wall_ms_per_review(
                        arm.findings_usage, shared
                    )[0],
                }
                for name, arm in arms.items()
            },
            "shared_pr_keys": sorted(shared) if shared is not None else None,
        }
        json_path = Path(args.json_out)
        json_path.parent.mkdir(parents=True, exist_ok=True)
        json_path.write_text(json.dumps(payload, indent=2) + "\n")
        print(f"wrote {json_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

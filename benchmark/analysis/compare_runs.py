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
        # The per-golden-finding classification records: the class of
        # every golden finding per pull request. They carry the file and
        # the line, so a difference between two arms can be NAMED.
        self.miss_records: dict[str, list[dict]] = {}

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
    arm.miss_records = load_json(analysis_dir / "miss-classification.json")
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
    arm.miss_records = load_json(baseline_dir / "analysis" / "miss-classification.json")
    return arm


def render_plan_coverage(payload: dict) -> str:
    """The plan-or-fallback table, rendered from the plan-coverage artifact.

    The rendering lives in plan_coverage.py, which wrote the artifact;
    this reuses it rather than keeping a second copy of the table."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import plan_coverage  # noqa: PLC0415 - a path-dependent import

    return plan_coverage.render(payload)


def log_derived_usage(run_usage: dict | None, pr_keys: set[str] | None) -> tuple[float | None, str]:
    """The mean model calls and tokens per review, from the run log's own
    completion records.

    The runner's cost accounting sums the lens rows, the decision rows
    and five named orchestrator stage rows; two stages that make model
    calls of their own carry no row in that sum, so the accounting's
    count is lower than the run's own. The run log records every model
    call, so it is the complete number, and the two are reported side by
    side."""
    if not run_usage:
        return None, "not recorded — no run-usage artifact was passed"
    rows = run_usage.get("pull_requests") or []
    if pr_keys is not None:
        rows = [row for row in rows if row.get("pr_key") in pr_keys]
    if not rows:
        return None, "not recorded — the run-usage artifact holds no rows"
    calls = sum(row.get("model_calls", 0) for row in rows) / len(rows)
    return (
        calls,
        "the run log's completion records (one line per model call, with its step count)",
    )


def log_derived_tokens(run_usage: dict | None, pr_keys: set[str] | None) -> tuple[float | None, str]:
    """The mean total tokens per review, from the run log."""
    if not run_usage:
        return None, "not recorded — no run-usage artifact was passed"
    rows = run_usage.get("pull_requests") or []
    if pr_keys is not None:
        rows = [row for row in rows if row.get("pr_key") in pr_keys]
    if not rows:
        return None, "not recorded — the run-usage artifact holds no rows"
    tokens = sum(row.get("total_tokens", 0) for row in rows) / len(rows)
    return tokens, "the run log's completion records (the provider's own token counts)"


def display_path(path: Path) -> str:
    """The artifact path as a reader can open it.

    A path inside this repository is shown relative to its root, so the
    document reads the same for everyone; a path outside it is absolute,
    because there is nothing relative to point at."""
    try:
        return str(path.relative_to(REPO_ROOT))
    except ValueError:
        return str(path)


def render_shape_cost(
    run_usage: dict | None, plan_coverage: dict | None
) -> str:
    """The cost of the two shapes, on one model, in one run.

    The plan group and the fallback group ran in the SAME run, on the
    SAME model, at the same concurrency. The fallback group ran the old
    shape — the chunk partition and the skill dispatch — so the two
    rows are the new shape's cost against the old shape's cost with
    the reviewer model held constant. That is the only cost comparison
    in this document that holds the model still.

    Two units, because the epic's claim is in one of them: a MODEL
    INVOCATION is one agent-loop call (the unit the epic's "about
    nineteen model calls" is in, and the unit the pipeline's stages
    count), and a MODEL STEP is one request inside such a call. The
    tokens ride the steps."""
    if not run_usage or not plan_coverage:
        return ""
    rows = run_usage.get("pull_requests") or []
    plan_keys = {
        row["pr_key"] for row in plan_coverage.get("pull_requests", [])
        if row.get("ran_plan") and row.get("pr_key")
    }
    fallback_keys = {
        row["pr_key"] for row in plan_coverage.get("pull_requests", [])
        if not row.get("ran_plan") and row.get("pr_key")
    }
    groups = (
        ("Ran the plan (the new shape)", plan_keys),
        ("Fell back (the old shape)", fallback_keys),
    )
    if not plan_keys or not fallback_keys:
        return ""

    out: list[str] = []
    out.append("### The two shapes, on one model\n")
    out.append(
        "The plan pull requests and the fallback pull requests ran in the "
        "SAME run, on the SAME model. The fallback group ran the old "
        "shape — the chunk partition and the skill dispatch — so the two "
        "rows are the new shape's cost against the old shape's cost with "
        "the reviewer model held constant. It is the only cost comparison "
        "here that holds the model still.\n"
    )
    out.append(
        "| Group | Pull requests | Model invocations per review | "
        "Model steps per review | Tokens per review |"
    )
    out.append("| --- | ---: | ---: | ---: | ---: |")
    for label, keys in groups:
        subset = [row for row in rows if row.get("pr_key") in keys]
        if not subset:
            continue
        invocations = sum(row.get("model_call_count", 0) for row in subset) / len(subset)
        steps = sum(row.get("model_calls", 0) for row in subset) / len(subset)
        tokens = sum(row.get("total_tokens", 0) for row in subset) / len(subset)
        out.append(
            f"| {label} | {len(subset)} | {invocations:.1f} | {steps:.1f} | "
            f"{tokens:,.0f} |"
        )
    out.append("")
    out.append(
        "A **model invocation** is one agent-loop call — the unit the "
        "epic's \"about nineteen model calls\" is in, and the unit the "
        "pipeline's stages count. A **model step** is one request inside "
        "such a call; the tokens ride the steps, and a model that loops "
        "longer spends more. The old shape's invocation count here is "
        "the measured counterpart of the epic's code-derived \"about "
        "nineteen\", and the new shape's is the measured counterpart of "
        "its \"six plus the packet count\".\n"
    )
    return "\n".join(out)


def judge_name(results: dict) -> str:
    config = results.get("eval_config") or {}
    matcher = config.get("matcher_model")
    classifier = config.get("classifier_model")
    if matcher and classifier and matcher != classifier:
        return f"{matcher} (matcher) / {classifier} (classifier)"
    return matcher or classifier or "not recorded"


def covered_entries(arm: "Arm", pr_key: str) -> dict[int, dict]:
    """The golden entries this arm covered, keyed by the golden index.

    A covered entry is one a candidate was judged to cover: the
    baseline's classification calls it `matched`. The record carries the
    file and the line, so a difference between two arms can be named
    rather than counted.
    """
    covered: dict[int, dict] = {}
    for record in arm.miss_records.get(pr_key, []):
        if record.get("class") != "matched":
            continue
        if record.get("tp_fp") != "tp":
            continue
        covered[record["golden_index"]] = record
    return covered


def coverage_delta(reference: "Arm", new: "Arm") -> list[dict]:
    """What moved between two arms, per pull request.

    For every pull request the two arms share: the golden entries the
    reference covered and the new arm did not (dropped), and the ones
    the new arm covered and the reference did not (gained). The entry
    names the file, the line and the category, so the regression says
    what was lost and where.
    """
    rows: list[dict] = []
    for pr_key in sorted(set(reference.pr_keys) & set(new.pr_keys)):
        reference_covered = covered_entries(reference, pr_key)
        new_covered = covered_entries(new, pr_key)
        dropped = [
            {
                "golden_index": index,
                "file": record.get("file"),
                "start_line": record.get("start_line"),
                "category": record.get("category"),
                "message": record.get("message"),
            }
            for index, record in sorted(reference_covered.items())
            if index not in new_covered
        ]
        gained = [
            {
                "golden_index": index,
                "file": record.get("file"),
                "start_line": record.get("start_line"),
                "category": record.get("category"),
                "message": record.get("message"),
            }
            for index, record in sorted(new_covered.items())
            if index not in reference_covered
        ]
        if dropped or gained:
            rows.append(
                {
                    "pr_key": pr_key,
                    "dropped": dropped,
                    "gained": gained,
                }
            )
    return rows


def render_arm_split(
    arms: dict[str, "Arm"],
    shared_prs: set[str] | None,
    old_arm_name: str | None,
    new_arm_name: str,
    plan_coverage: dict | None,
) -> str:
    """Where the regression comes from: the plan group and the fallback
    group, side by side.

    The new arm's findings come from a different reviewer model than
    the old arm's, so a coverage-miss class that grew could be the
    model rather than the shape. The fallback pull requests settle it:
    they ran the OLD shape — the chunk partition and the skill dispatch
    — on the NEW arm's model. If the coverage-miss class grew on the
    fallback pull requests too, the growth is the reviewer's model. If
    it grew only on the plan pull requests, the growth is the plan.

    The two groups are different pull requests, so this is a
    decomposition, not a controlled experiment: the numbers are the
    coverage-miss class over each group's own pull requests, in each
    arm, under one judge."""
    out: list[str] = []
    reference_name = old_arm_name if old_arm_name else "recorded baseline (judge: claude-sonnet-5)"
    reference = arms.get(reference_name)
    new = arms.get(new_arm_name)
    if reference is None or new is None or not plan_coverage:
        return ""
    plan_keys = {
        row["pr_key"] for row in plan_coverage.get("pull_requests", [])
        if row.get("ran_plan") and row.get("pr_key")
    }
    fallback_keys = {
        row["pr_key"] for row in plan_coverage.get("pull_requests", [])
        if not row.get("ran_plan") and row.get("pr_key")
    }
    if not plan_keys or not fallback_keys:
        return ""

    out.append("## Where the regression comes from\n")
    out.append(
        "The new arm's findings come from a different reviewer model than "
        "the old arm's, so a coverage-miss class that grew could be the "
        "model rather than the shape. The fallback pull requests settle "
        "it: they ran the OLD shape — the chunk partition and the skill "
        "dispatch — on the NEW arm's model. The numbers below are the "
        "coverage-miss class over each group's own pull requests, in each "
        "arm, under the one judge. The two groups are different pull "
        "requests, so this is a decomposition, not a controlled "
        "experiment.\n"
    )
    out.append("| Group | Pull requests | Golden TP | Old arm | New arm | Delta | Old rate | New rate |")
    out.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
    rates: dict[str, tuple[int, int, float, float]] = {}
    for label, keys in (
        ("Ran the plan (the new shape)", plan_keys),
        ("Fell back (the old shape, the new model)", fallback_keys),
    ):
        reference_counts = reference.class_counts(keys)
        new_counts = new.class_counts(keys)
        reference_b = reference_counts["b"]
        new_b = new_counts["b"]
        golden = new_counts["golden_tp"] or reference_counts["golden_tp"]
        old_rate = reference_b / golden if golden else 0.0
        new_rate = new_b / golden if golden else 0.0
        rates[label] = (reference_b, new_b, old_rate, new_rate)
        out.append(
            f"| {label} | {len(keys)} | {golden} | {reference_b} | {new_b} | "
            f"{new_b - reference_b:+d} | {old_rate:.3f} | {new_rate:.3f} |"
        )
    out.append("")
    out.append(
        "The rate is the coverage-miss class over the golden TP entries: "
        "the share of the corpus's changed-file golden findings the review "
        "did not cover.\n"
    )
    plan_label = "Ran the plan (the new shape)"
    fallback_label = "Fell back (the old shape, the new model)"
    _, _, plan_old_rate, plan_new_rate = rates[plan_label]
    _, _, fallback_old_rate, fallback_new_rate = rates[fallback_label]
    plan_delta = rates[plan_label][1] - rates[plan_label][0]
    fallback_delta = rates[fallback_label][1] - rates[fallback_label][0]
    if fallback_delta > 0 and plan_delta > 0:
        out.append(
            f"**The coverage-miss class grew on BOTH groups, and the plan "
            f"group grew much the faster.** The fallback pull requests — "
            f"the old shape on the new arm's model — grew by "
            f"{fallback_delta:+d} entries and their rate moved from "
            f"{fallback_old_rate:.3f} to {fallback_new_rate:.3f}. The plan "
            f"pull requests grew by {plan_delta:+d} entries and their rate "
            f"moved from {plan_old_rate:.3f} to {plan_new_rate:.3f}. So "
            "the reviewer's model accounts for part of the growth and the "
            "plan for the rest, and the plan's share is the larger one — "
            "but the two groups are different pull requests, so this is a "
            "decomposition, not a controlled experiment, and the split "
            "between the model and the shape is not exact.\n"
        )
    elif fallback_delta <= 0 and plan_delta > 0:
        out.append(
            f"**The coverage-miss class grew only on the plan pull "
            f"requests.** The fallback pull requests — the old shape on "
            f"the new arm's model — did not grow ({fallback_delta:+d}), so "
            "the reviewer model does not account for the growth; the plan "
            f"pull requests grew by {plan_delta:+d}. That is the signal "
            "the epic asks for: the plan is dropping something the panel "
            "caught.\n"
        )
    else:
        out.append(
            f"The coverage-miss class moved {fallback_delta:+d} on the "
            f"fallback pull requests and {plan_delta:+d} on the plan pull "
            "requests. Read the two together: the fallback group carries "
            "the reviewer's model, the plan group carries the shape.\n"
        )
    return "\n".join(out)


def render_coverage_verdict(
    arms: dict[str, "Arm"],
    shared_prs: set[str] | None,
    old_arm_name: str | None,
    new_arm_name: str,
    delta_rows: list[dict],
) -> str:
    """The coverage verdict: did the coverage-miss class grow, and if it
    did, what did the plan drop."""
    out: list[str] = []
    out.append("## The coverage verdict\n")

    reference_name = old_arm_name if old_arm_name else "recorded baseline (judge: claude-sonnet-5)"
    reference = arms.get(reference_name)
    new = arms.get(new_arm_name)
    if reference is None or new is None:
        out.append("No reference arm to compare against.\n")
        return "\n".join(out)

    reference_b = reference.class_counts(shared_prs)["b"]
    new_b = new.class_counts(shared_prs)["b"]
    reference_c = reference.class_counts(shared_prs)["c"]
    new_c = new.class_counts(shared_prs)["c"]
    reference_misses = reference_b + reference_c
    new_misses = new_b + new_c

    verdict = "did NOT grow" if new_b <= reference_b else "GREW"
    out.append(
        f"**The coverage-miss class (b) {verdict}:** "
        f"{reference_b} under the reference arm, {new_b} under the new arm "
        f"({new_b - reference_b:+d}). The matching-miss class (c) went "
        f"{reference_c} to {new_c} ({new_c - reference_c:+d}); the two "
        f"together — every changed-file golden entry the review did not "
        f"cover — went {reference_misses} to {new_misses} "
        f"({new_misses - reference_misses:+d}).\n"
    )
    out.append(
        f"The reference arm is the **{reference_name}**; the new arm is the "
        f"**{new_arm_name}**.\n"
    )

    dropped_total = sum(len(row["dropped"]) for row in delta_rows)
    gained_total = sum(len(row["gained"]) for row in delta_rows)
    out.append(
        f"Across the compared pull requests, {dropped_total} golden "
        f"entr(ies) the reference arm covered and the new arm did not, and "
        f"{gained_total} the new arm covered and the reference arm did not.\n"
    )

    if not delta_rows:
        out.append(
            "No golden entry moved between the two arms' covered sets.\n"
        )
        return "\n".join(out)

    out.append("### What the plan dropped, and what it gained\n")
    out.append(
        "A golden entry is named by its pull request, its file and its "
        "line. A dropped entry is one the reference arm's candidate "
        "covered and the new arm's did not.\n"
    )
    for row in delta_rows:
        out.append(f"**{row['pr_key']}**\n")
        if row["dropped"]:
            out.append("| Dropped | File | Line | Category |")
            out.append("| --- | --- | ---: | --- |")
            for entry in row["dropped"]:
                out.append(
                    f"| golden #{entry['golden_index']} | `{entry['file']}` | "
                    f"{entry['start_line']} | {entry['category'] or '—'} |"
                )
            out.append("")
        if row["gained"]:
            out.append("| Gained | File | Line | Category |")
            out.append("| --- | --- | ---: | --- |")
            for entry in row["gained"]:
                out.append(
                    f"| golden #{entry['golden_index']} | `{entry['file']}` | "
                    f"{entry['start_line']} | {entry['category'] or '—'} |"
                )
            out.append("")
    return "\n".join(out)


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
           old_arm_name: str | None, new_arm_name: str,
           validation: dict | None = None,
           plan_coverage: dict | None = None,
           delta_rows: list[dict] | None = None,
           cost_notes: list[str] | None = None,
           preamble: str | None = None,
           run_usage: dict | None = None) -> str:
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

    if preamble:
        out.append(preamble)
        out.append("")

    out.append("## The arms\n")
    out.append("| Arm | Judge | PRs | Artifacts |")
    out.append("| --- | --- | ---: | --- |")
    for name in names:
        arm = arms[name]
        out.append(
            f"| {name} | {judge_name(arm.results)} | {len(arm.coverage_rows)} | "
            f"`{display_path(arm.run_dir)}` |"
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

    if plan_coverage:
        out.append(
            f"{plan_coverage['plan_ran']} of "
            f"{plan_coverage['pull_request_count']} pull request(s) in the "
            f"new run ran the plan; {plan_coverage['fell_back']} fell back "
            "to the chunk partition and the skill dispatch, which is the "
            "old shape, not the plan. The plan-coverage table names each "
            "one.\n"
        )
        out.append(render_plan_coverage(plan_coverage))

    if validation:
        out.append("## Is the judge a valid instrument?\n")
        out.append(validation["verdict_paragraph"])
        out.append("")
        out.append(
            "The old arm's own findings files, re-judged with this "
            f"comparison's judge (`{validation['judge']}`), are compared "
            "against the recorded baseline's committed classification, per "
            "pull request.\n"
        )
        out.append("| Metric | Agreement | Disagreeing pull requests |")
        out.append("| --- | ---: | ---: |")
        for metric in validation["metrics"]:
            out.append(
                f"| {metric['label']} | {metric['agree']}/{metric['total']} "
                f"({metric['rate']:.1%}) | {metric['disagree_count']} |"
            )
        out.append("")
        for metric in validation["metrics"]:
            if not metric["rows"]:
                continue
            out.append(f"**{metric['label']}** — the pull requests that disagree:\n")
            out.append("| Pull request | Recorded baseline | Old arm, re-judged |")
            out.append("| --- | ---: | ---: |")
            for row in metric["rows"]:
                out.append(
                    f"| {row['pr_key']} | {row['recorded_baseline']} | "
                    f"{row['old_arm_rejudged']} |"
                )
            out.append("")
        split = validation.get("split") or {}
        labels = (split.get("classifier_labels") or {}) if split else {}
        outside = {
            label: count
            for label, count in labels.items()
            if label not in ("tp", "fp")
        }
        if labels and outside:
            out.append(
                "The judge's classifier answered the unmatched candidates "
                + ", ".join(
                    f"`{label}` ({count})"
                    for label, count in sorted(labels.items())
                )
                + ". The prompt asks for `\"tp\" | \"fp\"`; the judge answers "
                "with a label outside that vocabulary, and its own "
                "post-processing maps every unmatched candidate to "
                "`novel_fp`. The a/b/c/d classes and the grounded recall do "
                "not read that label, so they are sound under this judge; "
                "the novel_tp / novel_fp split is not, and everything "
                "derived from it (`unmatched_fp_count`, "
                "`augmented_precision`, `novel_tp_yield`) is excluded from "
                "the headline.\n"
            )
        elif labels:
            out.append(
                "The judge's classifier answered the unmatched candidates "
                + ", ".join(
                    f"`{label}` ({count})"
                    for label, count in sorted(labels.items())
                )
                + " — the prompt's own vocabulary, with no label outside "
                "it, so the novel_tp / novel_fp split is sound under this "
                "judge and is reported with the other metrics.\n"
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

    if delta_rows is not None:
        out.append(
            render_coverage_verdict(
                arms, shared_prs, old_arm_name, new_arm_name, delta_rows
            )
        )
        out.append("")
        split = render_arm_split(
            arms, shared_prs, old_arm_name, new_arm_name, plan_coverage
        )
        if split:
            out.append(split)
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
    if run_usage:
        out.append(
            "The two cost rows above are the runner's own cost accounting "
            "(the artifact the adapter writes). The run log's completion "
            "records hold every model call the run made, and they are "
            "higher: the accounting sums the lens rows, the decision rows "
            "and five named orchestrator stage rows, and two stages that "
            "make model calls of their own — the adversary-traps pass and "
            "the STE polisher — carry no row in that sum. The run log's "
            "numbers are the complete ones, and the accounting's are the "
            "runner's own.\n"
        )
        out.append("| Metric | New arm, from the run log |")
        out.append("| --- | ---: |")
        for label, (value, source) in (
            ("Model calls per review (the run log's completion records)",
             log_derived_usage(run_usage, shared_prs)),
            ("Tokens per review (the run log's completion records)",
             log_derived_tokens(run_usage, shared_prs)),
        ):
            cell = f"{value:,.1f}" if value is not None else "not recorded"
            out.append(f"| {label} | {cell} |")
            out.append(f"| &nbsp;&nbsp;source | {source} |")
        out.append("")
        shape = render_shape_cost(run_usage, plan_coverage)
        if shape:
            out.append(shape)
    for note in cost_notes or []:
        out.append(f"- {note}")
    out.append("")

    out.append("## Where each number came from\n")
    for name in names:
        arm = arms[name]
        out.append(f"- **{name}** — `{display_path(arm.run_dir)}`")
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
    parser.add_argument(
        "--validation",
        default=None,
        help="the instrument validation JSON (benchmark/analysis/"
        "validate_judge.py --json-out); the comparison quotes it",
    )
    parser.add_argument(
        "--plan-coverage",
        default=None,
        help="the plan-coverage JSON (benchmark/analysis/"
        "plan_coverage.py --out); it says which pull requests ran the "
        "plan and which fell back",
    )
    parser.add_argument(
        "--preamble",
        default=None,
        help="a markdown file whose content is inserted after the title: "
        "what ran, and the run's own facts",
    )
    parser.add_argument(
        "--run-usage",
        default=None,
        help="the run-usage JSON (benchmark/analysis/run_usage.py --out): "
        "the run's own cost, from the run log's completion records",
    )
    parser.add_argument(
        "--reviewer-model",
        default="the free model",
        help="the model the run's reviews were produced with, named in the "
        "cost caveats (default: the free model)",
    )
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
            "class counts": f"`{display_path(arm.analysis_dir)}/coverage-map.json` (the baseline's classify.py output)",
            "grounded recall": (
                f"`{display_path(arm.analysis_dir)}/coverage-map.json` — the covered golden "
                "TP entries over the golden TP entries, over the compared "
                "pull requests"
            ),
            "recorded micro recall (the whole run)": (
                f"`{display_path(arm.run_dir)}/scoring/results.json` → "
                f"micro.overall.grounded_recall = {micro_recall(arm.results)}"
            ),
            "tables": f"`{display_path(arm.analysis_dir)}/tables.md` (the baseline's make_tables.py output)",
        }
        for name, arm in arms.items()
    }

    old_arm_name = "old arm, re-judged (same judge)" if args.baseline_rerun_dir else None
    new_arm_name = "new arm, plan pipeline (same judge)"

    # The recorded baseline carries its tables inside its committed note,
    # not as a tables.md beside its analysis: name where each arm's
    # tables actually are.
    baseline_name = "recorded baseline (judge: claude-sonnet-5)"
    if baseline_name in sources:
        sources[baseline_name]["tables"] = (
            f"`{display_path(baseline_dir)}/GOLDEN-MISS-ANALYSIS.md` — the "
            "recorded baseline's own tables, inside its committed note"
        )

    # What moved between the arms: the golden entries one arm covered
    # and the other did not, per pull request.
    reference_arm = arms.get(old_arm_name) if old_arm_name else None
    if reference_arm is None:
        reference_arm = arms["recorded baseline (judge: claude-sonnet-5)"]
    delta_rows = coverage_delta(reference_arm, arms[new_arm_name])

    validation = None
    if args.validation:
        validation = load_json(Path(args.validation))
    plan_coverage = None
    if args.plan_coverage:
        plan_coverage = load_json(Path(args.plan_coverage))
    preamble = None
    if args.preamble:
        preamble = Path(args.preamble).read_text()
    run_usage = None
    if args.run_usage:
        run_usage = load_json(Path(args.run_usage))

    cost_notes = [
        "**The wall-clock column is model-confounded.** The recorded "
        f"baseline ran on `openrouter/auto` and this run ran on "
        f"`{args.reviewer_model}`; the wall clock compares two different "
        "models, so it bounds the cost, it does not equal it.",
        "**The old arm's tokens and model calls are not recoverable.** The "
        "recorded baseline carried wall time only — `RETRO.md` §4.1-4.2 "
        "says \"Only wall time is recorded; tokens and cost are null\" and "
        "the 25 findings files carry `usage.time_in_ms` alone — and the "
        "panel that produced it is gone from the code, so it cannot be "
        "re-run. A run that recorded nothing is not a run that spent "
        "nothing.",
        "**The \"about nineteen model calls\" figure is code-derived, not "
        "recorded.** It comes from the epic body (#1368) and "
        "`docs/plans/2026-12-03-contract-centered-review.md`, which point "
        "at `apps/runner/src/lib/experts.ts` and "
        "`apps/runner/src/lib/tools.ts`: a panel of up to ten skill-experts, "
        "each bound to the whole diff range. No run recorded it.",
    ]

    document = render(
        arms, rows, shared, usage_rows, sources, old_arm_name, new_arm_name,
        validation=validation, plan_coverage=plan_coverage,
        delta_rows=delta_rows, cost_notes=cost_notes, preamble=preamble,
        run_usage=run_usage,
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
            "shared_pr_keys": (
                sorted(shared) if shared is not None else sorted(pr_sets[next(iter(pr_sets))])
            ),
            "pr_sets_identical": shared is None,
            "coverage_delta": delta_rows,
            "plan_coverage": plan_coverage,
            "instrument_validation": validation,
            "run_usage": {
                "model_calls_per_review_from_log": log_derived_usage(run_usage, shared)[0],
                "tokens_per_review_from_log": log_derived_tokens(run_usage, shared)[0],
            }
            if run_usage
            else None,
        }
        json_path = Path(args.json_out)
        json_path.parent.mkdir(parents=True, exist_ok=True)
        json_path.write_text(json.dumps(payload, indent=2) + "\n")
        print(f"wrote {json_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
